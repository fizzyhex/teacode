import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../storage/session-store.ts";
import { ShellManager } from "../tools/shell.ts";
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
    await bgDone;
    expect(completedBg).toBe(true);
    manager.killAll();
  });

  test("a yield of 0 waits in the foreground; a yield that runs out says it moved to the background", async () => {
    const meta = await store.createSession({ cwd: root });
    const manager = new ShellManager(store);
    const waited = await manager.runShell({
      sessionId: meta.id,
      command: "sleep 1; echo fg-ok",
      yieldSeconds: 0,
      title: "Foreground echo",
      cwd: root,
    });
    expect(waited.backgrounded).toBe(false);
    expect(waited.outputForAgent).toContain("fg-ok");

    const outlived = await manager.runShell({
      sessionId: meta.id,
      command: "sleep 3",
      yieldSeconds: 0.2,
      title: "Slow sleep",
      cwd: root,
    });
    expect(outlived.backgrounded).toBe(true);
    expect(outlived.outputForAgent).toContain(`moved to the background as \`${outlived.tool.id}\``);
    manager.killAll();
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
