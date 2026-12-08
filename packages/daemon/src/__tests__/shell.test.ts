import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../storage/session-store.ts";
import { effectiveYieldMs, ShellManager } from "../tools/shell.ts";
import { BASH_TOOL_INPUT_SCHEMA, parseYieldArg } from "../tools/bash-tool-schema.ts";
import { buildToolDefinitions } from "../context/prompt-builder.ts";
import { KEPT_OUTPUT_CHARS, KEPT_OUTPUT_LINES, keptOutput } from "../tools/kept-output.ts";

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

  test("truncates output >2048 chars and writes full log to ~/.tmp/<id>/", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);

    const res = await manager.runShell({
      sessionId: meta.id,
      command: "printf 'A%.0s' {1..3000}",
      yieldSeconds: 10,
      title: "Generate long output",
      cwd: root,
    });

    expect(res.backgrounded).toBe(false);
    expect(res.outputForAgent.toLowerCase()).toContain("tool result >2048 chars");
    expect(res.outputForAgent).toContain(`~/.tmp/${meta.id}/`);

    const rawLog = await readFile(join(root, "tmp", meta.id, `${res.tool.id}.log`), "utf8");
    expect(rawLog.length).toBeGreaterThanOrEqual(3000);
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

    const manager = new ShellManager(store, {
      onFinished: (_sid, _tool, _preview, _log, wasBackgrounded) => {
        completedBg = wasBackgrounded;
        resolveBg();
      },
    });

    const res = await manager.runShell({
      sessionId: meta.id,
      command: "echo bg-ok",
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

    test("a missing yield gets the floor", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.5 });
      const started = Date.now();
      const res = await manager.runShell({ sessionId: meta.id, command: "sleep 5", title: "No yield", cwd: root });
      expect(res.backgrounded).toBe(true);
      expect(Date.now() - started).toBeLessThan(4_000);
      manager.killAll();
    });

    test("yield 0 waits however long it takes", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 0.3 });
      const res = await manager.runShell({
        sessionId: meta.id,
        command: "sleep 1.5; echo fg-ok",
        yieldSeconds: 0,
        title: "Foreground",
        cwd: root,
      });
      expect(res.backgrounded).toBe(false);
      expect(res.outputForAgent).toContain("fg-ok");
      manager.killAll();
    });

    test("background: true returns at once", async () => {
      const meta = await store.createSession({ cwd: root });
      const manager = new ShellManager(store, {}, { yieldFloorSeconds: 30 });
      const started = Date.now();
      const res = await manager.runShell({
        sessionId: meta.id,
        command: "sleep 5",
        background: true,
        title: "Server",
        cwd: root,
      });
      expect(res.backgrounded).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(res.outputForAgent).toContain(`tc wait ${res.tool.id}`);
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
      const res = await manager.runShell({ sessionId: meta.id, command: "sleep 20", yieldSeconds: 0.1, title: "Ask then serve", cwd: root });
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

    test("waitForShell hands over a background shell's result, and its finish needs no note", async () => {
      const meta = await store.createSession({ cwd: root });
      const finished: boolean[] = [];
      const manager = new ShellManager(
        store,
        { onFinished: (_sid, _tool, _preview, _log, notify) => finished.push(notify) },
        { yieldFloorSeconds: 0.3 },
      );
      const bg = await manager.runShell({ sessionId: meta.id, command: "sleep 1.5; echo bg-done; exit 3", title: "Build", cwd: root });
      expect(bg.backgrounded).toBe(true);
      expect(await manager.waitForShell("other-session", bg.tool.id, 100)).toEqual({ state: "unknown" });
      const early = await manager.waitForShell(meta.id, bg.tool.id, 100);
      expect(early.state).toBe("running");
      const done = await manager.waitForShell(meta.id, bg.tool.id, 10_000);
      expect(done).toEqual({ state: "done", exitCode: 3, text: "[exit 3]\nbg-done" });
      expect(finished).toEqual([false]);
      // Asking again later still answers.
      expect((await manager.waitForShell(meta.id, bg.tool.id, 0)).state).toBe("done");
      manager.killAll();
    });

    test("a background shell nobody waits for still gets its finished note", async () => {
      const meta = await store.createSession({ cwd: root });
      const finished: boolean[] = [];
      const manager = new ShellManager(store, { onFinished: (_s, _t, _p, _l, notify) => finished.push(notify) });
      await manager.runShell({ sessionId: meta.id, command: "sleep 0.3", background: true, title: "bg", cwd: root });
      for (let i = 0; i < 100 && finished.length === 0; i++) await Bun.sleep(50);
      expect(finished).toEqual([true]);
      manager.killAll();
    });
  });

  test("effectiveYieldMs", () => {
    expect(effectiveYieldMs(undefined, 30)).toBe(30_000);
    expect(effectiveYieldMs(Number.NaN, 30)).toBe(30_000);
    expect(effectiveYieldMs(0, 30)).toBeNull();
    expect(effectiveYieldMs(-1, 30)).toBeNull();
    expect(effectiveYieldMs(3, 30)).toBe(30_000);
    expect(effectiveYieldMs(120, 30)).toBe(120_000);
  });

  test("the bash tool's schema: yield is optional and explained once, the same for every agent", () => {
    const [bash] = buildToolDefinitions();
    expect(bash!.parameters).toBe(BASH_TOOL_INPUT_SCHEMA);
    expect(BASH_TOOL_INPUT_SCHEMA.required).toEqual(["command", "title"]);
    expect(JSON.stringify(BASH_TOOL_INPUT_SCHEMA)).toMatchSnapshot();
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
