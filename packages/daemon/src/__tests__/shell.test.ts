import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../storage/session-store.ts";
import { effectiveYieldMs, MAX_INLINE_TOOL_OUTPUT, OutputBuffer, ShellManager, shellLimitsFromEnv, startsWithSleep } from "../tools/shell.ts";
import { BASH_TOOL_DESCRIPTION, BASH_TOOL_INPUT_SCHEMA, parseYieldArg } from "../tools/bash-tool-schema.ts";
import { buildToolDefinitions } from "../context/prompt-builder.ts";
import { KEPT_OUTPUT_CHARS, KEPT_OUTPUT_LINES, keptOutput } from "../tools/kept-output.ts";
import { toolOutputLimits } from "../context/tool-output.ts";

describe("ShellManager", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-shell-"));
    store = new SessionStore({
      chatRoot: join(root, "chat"),
      tmpRoot: join(root, "tmp"),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("shows up to 30k chars inline, else head and tail with the cut marked, and writes the full log to ~/.tmp/<id>/", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);

    const short = await manager.runShell({
      sessionId: meta.id,
      command: "printf 'A%.0s' {1..3000}",
      yieldSeconds: 10,
      title: "Medium output",
      cwd: root,
    });
    expect(short.outputForAgent).toBe(`[exit 0]\n${"A".repeat(3000)}`);

    const res = await manager.runShell({
      sessionId: meta.id,
      command: "printf 'H%.0s' {1..10000}; printf 'M%.0s' {1..20000}; printf 'T%.0s' {1..20000}",
      yieldSeconds: 10,
      title: "Generate long output",
      cwd: root,
    });

    expect(res.backgrounded).toBe(false);
    expect(res.outputForAgent).toContain("middle cut");
    expect(res.outputForAgent).toContain(`~/.tmp/${meta.id}/`);
    expect(res.outputForAgent).toContain(`[exit 0]\n${"H".repeat(10_000)}\n...[20000 chars cut]...\n${"T".repeat(20_000)}\n`);
    expect(res.outputForAgent).not.toContain("M");
    expect(res.outputForAgent.length).toBeLessThan(MAX_INLINE_TOOL_OUTPUT + 400);

    const rawLog = await readFile(join(root, "tmp", meta.id, `${res.tool.id}.log`), "utf8");
    expect(rawLog.length).toBe(50_000);
    manager.killAll();
  });

  test("a model's window sets the inline limits: lines as well as chars, repeats folded (c17193b2)", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);
    const limits = toolOutputLimits(32_768);
    // A runaway loop printing `0` (CRLF, as Windows python did) 20k times.
    const zeros = await manager.runShell({
      sessionId: meta.id,
      command: "for i in $(seq 1 20000); do printf '0\\r\\n'; done",
      yieldSeconds: 20,
      title: "Runaway",
      cwd: root,
      outputLimits: limits,
    });
    expect(zeros.outputForAgent.split("\n").length).toBeLessThan(10);
    expect(zeros.outputForAgent).toContain("...[the line above repeats 19999 more times]...");
    expect(zeros.outputForAgent).toContain(`~/.tmp/${meta.id}/`);

    // Distinct short lines: head and tail within 256 lines.
    const lines = await manager.runShell({
      sessionId: meta.id,
      command: "seq 1 5000",
      yieldSeconds: 20,
      title: "Many lines",
      cwd: root,
      outputLimits: limits,
    });
    const out = lines.outputForAgent.split("\n");
    expect(out.length).toBeLessThan(limits.maxLines + 8);
    expect(out[1]).toBe("1");
    expect(lines.outputForAgent).toContain("\n85\n...[4745 lines cut]...\n4831\n");
    expect(lines.outputForAgent).toContain("\n5000\n");
    manager.killAll();
  });

  test("a shell keeps only the start and a rolling tail of its output in memory; the log keeps it all", async () => {
    const buf = new OutputBuffer(10, 100);
    for (let i = 0; i < 100; i++) buf.append(`${String(i).padStart(4, "0")}\n`);
    const text = buf.toString();
    expect(text.startsWith("0000\n0001\n")).toBe(true);
    expect(text.endsWith("0099\n")).toBe(true);
    expect(text).toContain("chars not kept in memory");
    expect(buf.droppedChars).toBeGreaterThan(0);
    expect(text.length).toBeLessThan(10 + 125 + 80);

    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store, {}, { outputHeadChars: 100, outputTailChars: 1_000 });
    const res = await manager.runShell({
      sessionId: meta.id,
      command: "for i in $(seq 1 2000); do echo line-$i; done",
      yieldSeconds: 10,
      title: "Chatty",
      cwd: root,
    });
    expect(res.outputForAgent).toContain("line-1\n");
    expect(res.outputForAgent).toContain("line-2000");
    expect(res.outputForAgent).toContain("chars not kept in memory");
    expect(res.outputForAgent).not.toContain("line-1000\n");
    const rawLog = await readFile(join(root, "tmp", meta.id, `${res.tool.id}.log`), "utf8");
    expect(rawLog).toContain("line-1000\n");
    manager.killAll();
  });

  test("an agent's shell has no stdin: a command that reads it ends instead of waiting forever", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store, {}, { yieldFloorSeconds: 2, defaultYieldSeconds: 2 });
    const started = Date.now();
    const res = await manager.runShell({
      sessionId: meta.id,
      command: 'cat; read -r line; echo "read:[$line]"',
      title: "Reads stdin",
      cwd: root,
    });
    expect(res.backgrounded).toBe(false);
    expect(res.outputForAgent).toContain("read:[]");
    expect(Date.now() - started).toBeLessThan(1_800);
    manager.killAll();
  });

  test("a finished run keeps the end of its output, so a reload still shows it", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);
    const res = await manager.runShell({
      sessionId: meta.id,
      command: "printf '\\033[32mgreen\\033[0m\\n'; for i in $(seq 1 120); do echo line-$i; done",
      yieldSeconds: 10,
      title: "Count",
      cwd: root,
    });
    expect(res.tool.output).toBeDefined();
    const detail = (await store.getSessionDetail(meta.id))!;
    const tool = detail.tools.find((t) => t.id === res.tool.id)!;
    expect(tool.output).toBe(res.tool.output);
    const lines = tool.output!.split("\n");
    expect(lines[0]).toBe("…");
    expect(lines.at(-1)).toBe("line-120");
    expect(lines.length).toBe(KEPT_OUTPUT_LINES + 1);
    expect(tool.output).not.toContain("\x1b[");
    manager.killAll();
  });

  test("keptOutput strips ANSI and keeps a bounded tail", () => {
    expect(keptOutput("")).toBeUndefined();
    expect(keptOutput("  \n")).toBeUndefined();
    expect(keptOutput("\x1b[1;31mred\x1b[0m\r\nok\n")).toBe("red\nok");
    const long = keptOutput(`${"x".repeat(KEPT_OUTPUT_CHARS)}\nlast`)!;
    expect(long).toBe("…\nlast");
  });

  test("older runs without kept output fall back to their tool result", async () => {
    const meta = await store.createSession({ cwd: root });
    const tool = {
      id: "sh-old",
      sessionId: meta.id,
      tool: "bash",
      title: "Old run",
      status: "completed" as const,
      command: "echo hi",
      logPath: "~/.tmp/x/sh-old.log",
      exitCode: 0,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
    await store.appendLog(meta.id, { type: "tool_state", tool });
    await store.appendLog(meta.id, {
      type: "tool_result",
      toolCallId: "c1",
      toolName: "bash",
      content: "[exit 0]\nhi there",
      logPath: tool.logPath,
    });
    const detail = (await store.getSessionDetail(meta.id))!;
    expect(detail.tools.find((t) => t.id === "sh-old")?.output).toBe("hi there");
  });

  test("backgrounds immediately only when asked, and notifies on completion", async () => {
    const meta = await store.createSession({ cwd: root });
    let completedBg = false;
    let resolveBg!: () => void;
    const bgDone = new Promise<void>((r) => {
      resolveBg = r;
    });

    const manager = new ShellManager(
      store,
      {
        onFinished: (_sid, _tool, _preview, _log, wasBackgrounded) => {
          completedBg = wasBackgrounded;
          resolveBg();
        },
      },
      { backgroundPeekMs: 50 },
    );

    const res = await manager.runShell({
      sessionId: meta.id,
      command: "sleep 0.5; echo bg-ok",
      yieldSeconds: 0,
      background: true,
      title: "Background echo",
      cwd: root,
    });

    expect(res.backgrounded).toBe(true);
    expect(res.outputForAgent).toContain("You'll be notified when this is done.");
    expect(res.outputForAgent).toContain(`tc wait ${res.tool.id}`);
    await bgDone;
    expect(completedBg).toBe(true);
    manager.killAll();
  });

  describe("yield", () => {
    /** What the daemon does when a blocking `tc` request arrives from a running shell. */
    async function holdOnceRunning(manager: ShellManager, id: string): Promise<() => void> {
      for (;;) {
        const release = manager.holdForeground(id);
        if (release) return release;
        await Bun.sleep(5);
      }
    }

    test("a small yield is raised to the floor: a command slower than the model guessed still finishes in the foreground", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 3 });
      const res = await manager.runShell({
        sessionId: meta.id,
        command: "sleep 1.5; echo slow-ok",
        yieldSeconds: 0.2,
        title: "Slower than guessed",
        cwd: root,
      });
      expect(res.backgrounded).toBe(false);
      expect(res.outputForAgent).toBe("[exit 0]\nslow-ok");
      manager.killAll();
    });

    test("a missing yield gets the default, not the floor", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.2, defaultYieldSeconds: 1.2 });
      const started = Date.now();
      const res = await manager.runShell({ sessionId: meta.id, command: "echo go; sleep 5", title: "No yield", cwd: root });
      const waited = Date.now() - started;
      expect(res.backgrounded).toBe(true);
      expect(waited).toBeGreaterThanOrEqual(1_150);
      expect(waited).toBeLessThan(4_000);
      manager.killAll();
    });

    test("yield 0 waits up to the max, then moves it to the background", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.1, defaultYieldSeconds: 0.1, maxYieldSeconds: 1.5 });
      const quick = await manager.runShell({
        sessionId: meta.id,
        command: "echo start; sleep 0.8; echo fg-ok",
        yieldSeconds: 0,
        title: "Foreground",
        cwd: root,
      });
      expect(quick.backgrounded).toBe(false);
      expect(quick.outputForAgent).toContain("fg-ok");

      const started = Date.now();
      const slow = await manager.runShell({ sessionId: meta.id, command: "echo start; sleep 20", yieldSeconds: 0, title: "Too slow", cwd: root });
      expect(slow.backgrounded).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
      expect(slow.outputForAgent).toContain(`moved to the background as \`${slow.tool.id}\``);
      // The note names `tc stop` for a stuck or runaway shell, next to `tc wait`.
      expect(slow.outputForAgent).toContain(`\`tc wait ${slow.tool.id}\``);
      expect(slow.outputForAgent).toContain(`If it is stuck or runaway, \`tc stop ${slow.tool.id}\` stops it.`);
      manager.killAll();
    });

    test("a huge yield (milliseconds by mistake) waits only the max", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.1, maxYieldSeconds: 1 });
      const started = Date.now();
      const res = await manager.runShell({ sessionId: meta.id, command: "echo start; sleep 20", yieldSeconds: 120_000, title: "ms", cwd: root });
      expect(res.backgrounded).toBe(true);
      expect(Date.now() - started).toBeLessThan(4_000);
      manager.killAll();
    });

    test("a command that starts with sleep is stopped, not moved to the background, when its wait runs out", async () => {
      expect(startsWithSleep("sleep 60; cat log")).toBe(true);
      expect(startsWithSleep("  sleep 5")).toBe(true);
      expect(startsWithSleep("sleepy")).toBe(false);
      expect(startsWithSleep("make && sleep 5")).toBe(false);
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.1, defaultYieldSeconds: 0.8 });
      const res = await manager.runShell({ sessionId: meta.id, command: "sleep 20; echo never", title: "Wait a bit", cwd: root });
      expect(res.backgrounded).toBe(false);
      expect(res.tool.status).toBe("failed");
      expect(res.outputForAgent).toContain("a command that starts with `sleep` is stopped");
      expect(res.outputForAgent).toContain("tc wait <sh-id>");
      expect(manager.listShells(meta.id)).toEqual([]);
      // One that ends in time is just a command.
      const ok = await manager.runShell({ sessionId: meta.id, command: "sleep 0.2; echo woke", title: "Short", cwd: root });
      expect(ok.outputForAgent).toBe("[exit 0]\nwoke");
      manager.killAll();
    });

    test("background: true returns its first output, and fast", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 30 });
      const started = Date.now();
      const res = await manager.runShell({
        sessionId: meta.id,
        command: "echo listening on 5173; sleep 5",
        background: true,
        title: "Server",
        cwd: root,
      });
      expect(res.backgrounded).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(res.outputForAgent).toContain(`Started background shell \`${res.tool.id}\` (Server).`);
      expect(res.outputForAgent).toContain("Output so far:\nlistening on 5173");
      expect(res.outputForAgent).toContain(`tc wait ${res.tool.id}`);
      expect(res.outputForAgent).toContain("Do not start another copy");
      manager.killAll();
    });

    test("background: true with no output returns after the peek", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { backgroundPeekMs: 600 });
      const started = Date.now();
      const res = await manager.runShell({ sessionId: meta.id, command: "sleep 5", background: true, title: "Quiet", cwd: root });
      const waited = Date.now() - started;
      expect(res.backgrounded).toBe(true);
      expect(waited).toBeGreaterThanOrEqual(550);
      expect(waited).toBeLessThan(2_500);
      expect(res.outputForAgent).not.toContain("Output so far");
      manager.killAll();
    });

    test("background: true that dies at once reports it right away, with no note later", async () => {
      const meta = await store.createSession({ cwd: root });
      const notes: boolean[] = [];
      const manager = new ShellManager(store, { onFinished: (_s, _t, _p, _l, notify) => notes.push(notify) });
      const res = await manager.runShell({
        sessionId: meta.id,
        command: "echo 'Error: port 5173 is in use' >&2; exit 3",
        background: true,
        title: "Server",
        cwd: root,
      });
      expect(res.backgrounded).toBe(false);
      expect(res.tool.status).toBe("failed");
      expect(res.outputForAgent).toBe("[exit 3]\nError: port 5173 is in use");
      expect(notes).toEqual([false]);
      manager.killAll();
    });

    test("the same command can't start again while it runs, for the same agent", async () => {
      const meta = await store.createSession({ cwd: root });
      await store.createSubagentDir(meta.id, "sub1");
      const manager = new ShellManager(store, {}, { backgroundPeekMs: 50 });
      const first = await manager.runShell({ sessionId: meta.id, command: "echo up; sleep 5", background: true, title: "Server", cwd: root });
      const again = await manager.runShell({ sessionId: meta.id, command: "  echo up; sleep 5\n", yieldSeconds: 1, title: "Server again", cwd: root });
      expect(again.tool.status).toBe("failed");
      expect(again.backgrounded).toBe(false);
      expect(again.outputForAgent).toContain(`Not started: the same command is already running as \`${first.tool.id}\` (Server, started`);
      expect(again.outputForAgent).toContain(`tc wait ${first.tool.id}`);
      expect(again.outputForAgent).toContain(`tc stop ${first.tool.id}`);
      expect(manager.listShells(meta.id).map((s) => s.id)).toEqual([first.tool.id]);
      // The log has it as failed, not running.
      const detail = (await store.getSessionDetail(meta.id))!;
      expect(detail.tools.find((t) => t.id === again.tool.id)?.status).toBe("failed");
      // Another agent of the session, or another command, still runs.
      const sub = await manager.runShell({ sessionId: meta.id, subagentId: "sub1", command: "echo up; sleep 5", background: true, title: "Sub", cwd: root });
      expect(sub.backgrounded).toBe(true);
      // Once it has ended, it can run again.
      manager.killProcess(first.tool.id);
      const later = await manager.runShell({ sessionId: meta.id, command: "echo up; sleep 5", background: true, title: "Server", cwd: root });
      expect(later.backgrounded).toBe(true);
      manager.killAll();
    });

    test("the background note lists the agent's other running shells", async () => {
      const meta = await store.createSession({ cwd: root });
      await store.createSubagentDir(meta.id, "sub1");
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.3, defaultYieldSeconds: 0.3, backgroundPeekMs: 50 });
      const server = await manager.runShell({ sessionId: meta.id, command: "echo dev; sleep 10", background: true, title: "Dev server", cwd: root });
      await manager.runShell({ sessionId: meta.id, subagentId: "sub1", command: "echo other; sleep 10", background: true, title: "Not mine", cwd: root });
      const res = await manager.runShell({ sessionId: meta.id, command: "echo build; sleep 10", title: "Build", cwd: root });
      expect(res.backgrounded).toBe(true);
      expect(res.outputForAgent).toContain("Do not start another copy of it while it runs.");
      expect(res.outputForAgent).toContain("end your turn: you'll be notified and resumed when it finishes");
      expect(res.outputForAgent).toMatch(new RegExp(`Your other running shells: \`${server.tool.id}\` \\(Dev server, \\d+s\\)\\.`));
      expect(res.outputForAgent).not.toContain("Not mine");
      manager.killAll();
    });

    test("at the soft cap, commands wait in the foreground; an explicit background still starts, with a warning", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, {
        yieldFloorSeconds: 0.2,
        defaultYieldSeconds: 0.2,
        maxYieldSeconds: 10,
        backgroundSoftCap: 1,
        backgroundPeekMs: 50,
      });
      const first = await manager.runShell({ sessionId: meta.id, command: "echo a; sleep 10", background: true, title: "A", cwd: root });
      expect(first.outputForAgent).not.toContain("over the limit");
      // At the cap: waits past its yield, to the end.
      const started = Date.now();
      const waited = await manager.runShell({ sessionId: meta.id, command: "echo b; sleep 1.5; echo b-done", title: "B", cwd: root });
      expect(waited.backgrounded).toBe(false);
      expect(waited.outputForAgent).toContain("b-done");
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
      // Over the cap on purpose: it starts, and says so.
      const second = await manager.runShell({ sessionId: meta.id, command: "echo c; sleep 10", background: true, title: "C", cwd: root });
      expect(second.backgrounded).toBe(true);
      expect(second.outputForAgent).toContain("This session now has 2 shells in the background, over the limit of 1.");
      expect(second.outputForAgent).toContain("`tc stop <sh-id>`");
      // Below the cap again: the yield moves commands to the background as usual.
      manager.killProcess(first.tool.id);
      manager.killProcess(second.tool.id);
      const moved = await manager.runShell({ sessionId: meta.id, command: "echo d; sleep 10", title: "D", cwd: root });
      expect(moved.backgrounded).toBe(true);
      manager.killAll();
    });

    test("listShells, shellOwner and cancelCall", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { backgroundPeekMs: 50 });
      // Cancelled before it started: it never starts.
      expect(manager.cancelCall(meta.id, "call-1")).toBeNull();
      const never = await manager.runShell({ sessionId: meta.id, command: "echo x; sleep 5", background: true, title: "Never", cwd: root, callId: "call-1" });
      expect(never.tool.status).toBe("failed");
      expect(never.outputForAgent).toContain("cancelled");
      expect(manager.listShells(meta.id)).toEqual([]);
      // Cancelled while running: the caller is told which shell to stop.
      const bg = await manager.runShell({ sessionId: meta.id, command: "echo y; sleep 5", background: true, title: "Y", cwd: root, callId: "call-2" });
      expect(manager.cancelCall(meta.id, "call-2")).toBe(bg.tool.id);
      expect(manager.shellOwner(bg.tool.id)).toEqual({ sessionId: meta.id, subagentId: undefined });
      const [listed] = manager.listShells(meta.id);
      expect(listed).toMatchObject({ id: bg.tool.id, title: "Y", command: "echo y; sleep 5", status: "backgrounded" });
      expect(manager.listShells(meta.id, { subagentId: "sub1" })).toEqual([]);
      expect(manager.listShells(meta.id, { exclude: bg.tool.id })).toEqual([]);
      manager.killAll();
    });

    test("a long command moves to the background after the floor, saying how to wait for it", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 1 });
      const started = Date.now();
      const res = await manager.runShell({
        sessionId: meta.id,
        command: "echo early; sleep 20",
        yieldSeconds: 0.2,
        title: "Watcher",
        cwd: root,
      });
      const waited = Date.now() - started;
      expect(res.backgrounded).toBe(true);
      expect(waited).toBeGreaterThanOrEqual(1_000);
      expect(waited).toBeLessThan(8_000);
      expect(res.outputForAgent).toContain("early");
      expect(res.outputForAgent).toContain(`moved to the background as \`${res.tool.id}\``);
      expect(res.outputForAgent).toContain(`run \`tc wait ${res.tool.id}\``);
      expect(res.outputForAgent).toContain(res.logDisplayPath);
      expect(manager.isRunning(res.tool.id)).toBe(true);
      manager.killAll();
    });

    test("shell startup doesn't count: the clock starts when the command runs", async () => {
      // BASH_ENV runs before the script: a slow shell start, longer than the floor.
      const slowStart = join(root, "slow-start.sh");
      await writeFile(slowStart, "sleep 2\n");
      const prev = process.env.BASH_ENV;
      process.env.BASH_ENV = slowStart.replace(/\\/g, "/");
      try {
        const meta = await store.createSession({ cwd: root });
        const manager = new ShellManager(store, {}, { yieldFloorSeconds: 1 });
        const started = Date.now();
        const res = await manager.runShell({
          sessionId: meta.id,
          command: "sleep 0.5; echo ran",
          yieldSeconds: 0.1,
          title: "After a slow start",
          cwd: root,
        });
        expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
        expect(res.backgrounded).toBe(false);
        // The start marker never reaches the output.
        expect(res.outputForAgent).toBe("[exit 0]\nran");
        expect(await readFile(join(root, "tmp", meta.id, `${res.tool.id}.log`), "utf8")).toBe("ran\n");
        manager.killAll();
      } finally {
        if (prev === undefined) delete process.env.BASH_ENV;
        else process.env.BASH_ENV = prev;
      }
    });

    test("a held shell (a blocking tc command inside) never moves to the background on its own", async () => {
      const meta = await store.createSession({ cwd: root });
      let release: (() => void) | null = null;
      const manager: ShellManager = new ShellManager(
        store,
        { onStarted: (_sid, tool) => void holdOnceRunning(manager, tool.id).then((r) => (release = r)) },
        { yieldFloorSeconds: 0.5 },
      );
      const res = await manager.runShell({
        sessionId: meta.id,
        command: "sleep 2; echo answered",
        yieldSeconds: 0.1,
        title: "Ask",
        cwd: root,
      });
      expect(release).not.toBeNull();
      expect(res.backgrounded).toBe(false);
      expect(res.outputForAgent).toContain("answered");
      manager.killAll();
    });

    test("once its hold ends, a held shell gets a fresh window before it moves", async () => {
      const meta = await store.createSession({ cwd: root });
      let release: (() => void) | null = null;
      const manager: ShellManager = new ShellManager(
        store,
        { onStarted: (_sid, tool) => void holdOnceRunning(manager, tool.id).then((r) => (release = r)) },
        { yieldFloorSeconds: 0.5 },
      );
      setTimeout(() => release?.(), 1_500);
      const started = Date.now();
      const res = await manager.runShell({ sessionId: meta.id, command: "echo serving; sleep 20", yieldSeconds: 0.1, title: "Ask then serve", cwd: root });
      expect(res.backgrounded).toBe(true);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
      manager.killAll();
    });

    test("the user can still move a held or yield-0 shell to the background", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager: ShellManager = new ShellManager(
        store,
        { onStarted: (_sid, tool) => void holdOnceRunning(manager, tool.id) },
        { yieldFloorSeconds: 0.2 },
      );
      setTimeout(() => manager.moveToBackground(meta.id), 800);
      const res = await manager.runShell({ sessionId: meta.id, command: "sleep 20", yieldSeconds: 0, title: "Ask", cwd: root });
      expect(res.backgrounded).toBe(true);
      expect(res.outputForAgent).toContain("The user moved this to the background");
      manager.killAll();
    });

    test("tool.background moves just that shell (held or not): its call returns at once, the others keep waiting", async () => {
      const meta = await store.createSession({ cwd: root });
      const finished: Array<{ id: string; notify: boolean }> = [];
      const started: string[] = [];
      const manager: ShellManager = new ShellManager(
        store,
        {
          onStarted: (_sid, tool) => {
            started.push(tool.id);
            // The first one is held, as a `tc delegate` inside it would hold it.
            if (started.length === 1) void holdOnceRunning(manager, tool.id);
          },
          onFinished: (_s, tool, _p, _l, notify) => finished.push({ id: tool.id, notify }),
        },
        { yieldFloorSeconds: 0.2 },
      );
      const a = manager.runShell({ sessionId: meta.id, command: "sleep 1; echo a-done", yieldSeconds: 30, title: "A", cwd: root });
      for (let i = 0; i < 100 && started.length === 0; i++) await Bun.sleep(10);
      const b = manager.runShell({ sessionId: meta.id, command: "sleep 2; echo b-done", yieldSeconds: 30, title: "B", cwd: root });
      for (let i = 0; i < 100 && started.length < 2; i++) await Bun.sleep(10);
      const [aId, bId] = started as [string, string];
      // Not this session's, or not one an agent waits on: nothing moves.
      expect(manager.moveShellToBackground("other-session", aId)).toBe(false);
      expect(manager.moveShellToBackground(meta.id, "sh-missing")).toBe(false);

      const movedAt = Date.now();
      expect(manager.moveShellToBackground(meta.id, aId)).toBe(true);
      const resA = await a;
      expect(Date.now() - movedAt).toBeLessThan(500);
      expect(resA.backgrounded).toBe(true);
      expect(resA.tool.canBackground).toBe(true);
      expect(resA.outputForAgent).toContain("The user moved this to the background. It is still running");
      expect(resA.outputForAgent).not.toContain("to send you a message");
      // Already in the background: a second move does nothing.
      expect(manager.moveShellToBackground(meta.id, aId)).toBe(false);

      // B was never moved: it ran to its end in the foreground.
      const resB = await b;
      expect(resB.backgrounded).toBe(false);
      expect(resB.outputForAgent).toContain("b-done");
      // A's end is reported to its agent (a note), B's was its result.
      expect(finished).toEqual([
        { id: aId, notify: true },
        { id: bId, notify: false },
      ]);
      manager.killAll();
    });

    test("a shell started in the background, or by the user, offers no move", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { backgroundPeekMs: 50 });
      const bg = await manager.runShell({ sessionId: meta.id, command: "sleep 0.3", background: true, title: "bg", cwd: root });
      expect(bg.tool.canBackground).toBeUndefined();
      const own = await manager.runShell({ sessionId: meta.id, command: "echo hi", title: "script", cwd: root, ungated: true });
      expect(own.tool.canBackground).toBeUndefined();
      manager.killAll();
    });

    test("waitForShell hands over a background shell's result, and its finish needs no note", async () => {
      const meta = await store.createSession({ cwd: root });
      const finished: boolean[] = [];
      const manager = new ShellManager(
        store,
        { onFinished: (_sid, _tool, _preview, _log, notify) => finished.push(notify) },
        { yieldFloorSeconds: 0.3, defaultYieldSeconds: 0.3 },
      );
      const bg = await manager.runShell({ sessionId: meta.id, command: "echo building; sleep 1.5; echo bg-done; exit 3", title: "Build", cwd: root });
      expect(bg.backgrounded).toBe(true);
      expect(await manager.waitForShell("other-session", bg.tool.id, 100)).toEqual({ state: "unknown" });
      const early = await manager.waitForShell(meta.id, bg.tool.id, 100);
      expect(early.state).toBe("running");
      const done = await manager.waitForShell(meta.id, bg.tool.id, 10_000);
      expect(done).toEqual({ state: "done", exitCode: 3, text: "[exit 3]\nbuilding\nbg-done" });
      expect(finished).toEqual([false]);
      // Asking again later still answers.
      expect((await manager.waitForShell(meta.id, bg.tool.id, 0)).state).toBe("done");
      manager.killAll();
    });

    test("endWaits ends only the waiting agent's own wait; the shell runs on, and its last output and silence are told", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.3, defaultYieldSeconds: 0.3 });
      const bg = await manager.runShell({ sessionId: meta.id, command: "echo failed to connect; sleep 20", title: "Hung", cwd: root });
      const mine = manager.waitForShell(meta.id, bg.tool.id, 10_000);
      const subagents = manager.waitForShell(meta.id, bg.tool.id, 700, "sub-1");
      await Bun.sleep(200);
      const started = Date.now();
      manager.endWaits(meta.id);
      const ended = await mine;
      expect(Date.now() - started).toBeLessThan(500);
      expect(ended).toMatchObject({ state: "running", message: true, tail: "failed to connect" });
      if (ended.state === "running") expect(ended.quietMs).toBeGreaterThanOrEqual(150);
      // The subagent's wait ran its full time.
      const other = await subagents;
      expect(other.state).toBe("running");
      expect(other).not.toHaveProperty("message");
      expect(manager.listShells(meta.id).map((s) => s.id)).toEqual([bg.tool.id]);
      manager.killAll();
    });

    test("a background shell nobody waits for still gets its finished note", async () => {
      const meta = await store.createSession({ cwd: root });
      const finished: boolean[] = [];
      const manager = new ShellManager(store, { onFinished: (_s, _t, _p, _l, notify) => finished.push(notify) }, { backgroundPeekMs: 50 });
      await manager.runShell({ sessionId: meta.id, command: "sleep 0.3", background: true, title: "bg", cwd: root });
      for (let i = 0; i < 100 && finished.length === 0; i++) await Bun.sleep(50);
      expect(finished).toEqual([true]);
      manager.killAll();
    });
  });

  test("effectiveYieldMs", () => {
    const limits = { yieldFloorSeconds: 30, defaultYieldSeconds: 120, maxYieldSeconds: 1800 };
    expect(effectiveYieldMs(undefined, limits)).toBe(120_000);
    expect(effectiveYieldMs(Number.NaN, limits)).toBe(120_000);
    expect(effectiveYieldMs(0, limits)).toBe(1_800_000);
    expect(effectiveYieldMs(-1, limits)).toBe(1_800_000);
    expect(effectiveYieldMs(3, limits)).toBe(30_000);
    expect(effectiveYieldMs(45, limits)).toBe(45_000);
    expect(effectiveYieldMs(1800, limits)).toBe(1_800_000);
    expect(effectiveYieldMs(120_000, limits)).toBe(1_800_000);
    // A default under the floor is raised to it.
    expect(effectiveYieldMs(undefined, { ...limits, defaultYieldSeconds: 10 })).toBe(30_000);
  });

  test("the limits: 30s floor, 120s default, 30 min max, a cap of 8, each configurable by env", () => {
    const keys = ["TEACODE_SHELL_YIELD_FLOOR", "TEACODE_SHELL_YIELD_DEFAULT", "TEACODE_SHELL_YIELD_MAX", "TEACODE_SHELL_BACKGROUND_CAP"];
    const saved = keys.map((k) => process.env[k]);
    try {
      for (const k of keys) delete process.env[k];
      expect(shellLimitsFromEnv()).toMatchObject({ yieldFloorSeconds: 30, defaultYieldSeconds: 120, maxYieldSeconds: 1800, backgroundSoftCap: 8 });
      process.env.TEACODE_SHELL_YIELD_FLOOR = "5";
      process.env.TEACODE_SHELL_YIELD_DEFAULT = "60";
      process.env.TEACODE_SHELL_YIELD_MAX = "600";
      process.env.TEACODE_SHELL_BACKGROUND_CAP = "3";
      expect(shellLimitsFromEnv()).toMatchObject({ yieldFloorSeconds: 5, defaultYieldSeconds: 60, maxYieldSeconds: 600, backgroundSoftCap: 3 });
      process.env.TEACODE_SHELL_YIELD_MAX = "nope";
      expect(shellLimitsFromEnv().maxYieldSeconds).toBe(1800);
    } finally {
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  });

  test("the bash tool's schema: yield is optional and explained once, the same for every agent", () => {
    const [bash] = buildToolDefinitions();
    expect(bash!.parameters).toBe(BASH_TOOL_INPUT_SCHEMA);
    expect(BASH_TOOL_INPUT_SCHEMA.required).toEqual(["command", "title"]);
    expect(JSON.stringify(BASH_TOOL_INPUT_SCHEMA)).toMatchSnapshot();
    // The real numbers, stated once and never changing within a daemon's life.
    expect(BASH_TOOL_DESCRIPTION).toMatchSnapshot();
    expect(BASH_TOOL_DESCRIPTION).toContain("Waits up to 120s by default");
    expect(BASH_TOOL_DESCRIPTION).toContain("stdin is empty, so use non-interactive flags");
    const yieldDoc = (BASH_TOOL_INPUT_SCHEMA.properties as Record<string, { description: string }>).yield!.description;
    expect(yieldDoc).toContain("Default 120, at least 30, at most 1800 (0 also means 1800)");
    expect(parseYieldArg(undefined)).toBeUndefined();
    expect(parseYieldArg("x")).toBeUndefined();
    expect(parseYieldArg(0)).toBe(0);
    expect(parseYieldArg("5")).toBe(5);
  });

  test("runCodeBlockInTerminal reuses idle terminal, opens new terminal if busy, and stops cleanly", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);

    // 1. Run a quick command -> exits cleanly
    let firstOut = "";
    let resolveFirst!: (code: number | null) => void;
    const firstDone = new Promise<number | null>((r) => {
      resolveFirst = r;
    });
    const r1 = manager.runCodeBlockInTerminal({
      sessionId: meta.id,
      code: "echo hello-inline",
      shell: "bash",
      cwd: root,
      onData: (_tid, chunk) => {
        firstOut += chunk;
      },
      onExit: (_tid, code) => resolveFirst(code),
    });
    expect(r1.reused).toBe(false);
    expect(await firstDone).toBe(0);
    expect(firstOut).toContain("hello-inline");

    // 2. Previous terminal is now idle -> requesting it reuses the same terminalId
    let resolveSecond!: (code: number | null) => void;
    const secondDone = new Promise<number | null>((r) => {
      resolveSecond = r;
    });
    const r2 = manager.runCodeBlockInTerminal({
      sessionId: meta.id,
      code: "sleep 15",
      shell: "bash",
      terminalId: r1.terminalId,
      cwd: root,
      onData: () => {},
      onExit: (_tid, code) => resolveSecond(code),
    });
    expect(r2.reused).toBe(true);
    expect(r2.terminalId).toBe(r1.terminalId);

    // 3. While r2 is busy, requesting r1.terminalId opens a NEW terminal instead
    let thirdOut = "";
    let resolveThird!: (code: number | null) => void;
    const thirdDone = new Promise<number | null>((r) => {
      resolveThird = r;
    });
    const r3 = manager.runCodeBlockInTerminal({
      sessionId: meta.id,
      code: "Write-Output 'ps-inline-ok'",
      shell: "powershell",
      terminalId: r1.terminalId,
      cwd: root,
      onData: (_tid, chunk) => {
        thirdOut += chunk;
      },
      onExit: (_tid, code) => resolveThird(code),
    });
    expect(r3.reused).toBe(false);
    expect(r3.terminalId).not.toBe(r1.terminalId);
    expect(await thirdDone).toBe(0);
    expect(thirdOut).toContain("ps-inline-ok");

    // 4. Stop the busy r2 terminal cleanly
    expect(manager.killProcess(r2.terminalId)).toBe(true);
    await secondDone;
    expect(manager.isRunning(r2.terminalId)).toBe(false);
    manager.killAll();
  });

  // Regression: on Windows, `bash -c <script>` cut multi-line scripts at ~8 KB (MSYS runtime)
  // and failed past ~32 KB (ENAMETOOLONG), so large heredoc writes silently lost their tail.
  for (const kb of [18, 48]) {
    test(`a ${kb} KB heredoc reaches the file intact`, async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store);
      const line = `${"x".repeat(70)} $HOME \`not run\` \\n\n`;
      const body = line.repeat(Math.ceil((kb * 1024) / line.length));

      const res = await manager.runShell({
        sessionId: meta.id,
        command: `cat > big.txt <<'EOF'\n${body}EOF\nwc -c < big.txt`,
        yieldSeconds: 30,
        title: "Write a large heredoc",
        cwd: root,
      });

      expect(res.tool.status).toBe("completed");
      expect(await readFile(join(root, "big.txt"), "utf8")).toBe(body);
      manager.killAll();
    });
  }

  test("a script that ends inside an unclosed heredoc is reported as failed", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);

    const res = await manager.runShell({
      sessionId: meta.id,
      command: "cat > partial.txt <<'EOF'\nfirst line\nsecond line",
      yieldSeconds: 10,
      title: "Unclosed heredoc",
      cwd: root,
    });

    expect(res.tool.status).toBe("failed");
    expect(res.outputForAgent).toContain("before a heredoc or quote was closed");
    manager.killAll();
  });

  test("leaves no script files behind", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);
    const res = await manager.runShell({ sessionId: meta.id, command: "echo hi", yieldSeconds: 10, title: "echo", cwd: root });
    expect(res.tool.status).toBe("completed");
    const { readdir } = await import("node:fs/promises");
    const files = await readdir(join(root, "tmp", meta.id));
    expect(files.filter((f) => f.endsWith(".sh"))).toEqual([]);
    manager.killAll();
  });
});
