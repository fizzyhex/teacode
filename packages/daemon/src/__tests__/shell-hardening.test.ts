import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import { MCP_BASH_SERVER_PATH } from "../models/native/common.ts";
import { CLAUDE_MCP_ENV } from "../models/native/claude-code.ts";
import { shellPidsText } from "../server/agent-api.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { getSessionTmpDir } from "../storage/paths.ts";
import { SessionStore } from "../storage/session-store.ts";
import { StartMarkerFilter } from "../tools/shell.ts";

setDefaultTimeout(60_000);

/**
 * Agent shells against a real daemon HTTP server: long `/api/*` requests, the
 * MCP bash server's progress and cancellation, `tc` with no stdin, `tc ps` /
 * `tc stop`, and finished notes for subagents.
 */
describe("shell hardening (daemon)", () => {
  let root: string;
  let store: SessionStore;
  let engine: SessionEngine;
  let server: DaemonRpcServer;
  let httpBase: string;
  let sessionId: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-shell-hardening-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map() });
    engine = new SessionEngine({ store, registry });
    server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", pwa: null, tailscale: null });
    const started = server.start();
    httpBase = `http://127.0.0.1:${started.port}`;
    sessionId = (await engine.createSession({ cwd: root })).id;
  });

  afterAll(async () => {
    await server?.stop();
    await engine?.shutdown();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  const run = (command: string, opts: { yieldSeconds?: number; subagentId?: string; background?: boolean } = {}) =>
    engine.shells.runShell({ sessionId, command, title: command.slice(0, 30), cwd: root, yieldSeconds: 20, ...opts });

  test("a silent /api/bash call longer than Bun's 10s idle timeout still gets its answer", async () => {
    const started = Date.now();
    const res = await fetch(`${httpBase}/api/bash`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${server.agentToken}` },
      body: JSON.stringify({ sessionId, command: "echo begin; sleep 15; echo end", yield: 0, title: "Long and quiet" }),
    });
    const data = (await res.json()) as { outputForAgent: string; isError: boolean };
    expect(res.status).toBe(200);
    expect(data.outputForAgent).toBe("[exit 0]\nbegin\nend");
    expect(Date.now() - started).toBeGreaterThanOrEqual(14_500);
  });

  test("bash's start-up warnings are in the log, not in the command's output, and the start marker is still found", async () => {
    // BASH_ENV runs before the script, as bash's own start-up warnings are printed before it.
    const warning = "bash.exe: warning: could not find /tmp, please create!";
    await writeFile(join(root, "bash-env.sh"), `echo "${warning}" >&2\n`);
    const before = process.env.BASH_ENV;
    process.env.BASH_ENV = join(root, "bash-env.sh").replace(/\\/g, "/");
    try {
      const res = await run("echo begin; echo oops >&2; sleep 0.2; echo end");
      expect(res.outputForAgent).toStartWith("[exit 0]\n");
      expect(res.outputForAgent.split("\n").sort()).toEqual(["[exit 0]", "begin", "end", "oops"]);
      const log = await readFile(join(getSessionTmpDir(store.paths, sessionId), `${res.tool.id}.log`), "utf8");
      expect(log).toContain(warning);
      expect(log).not.toContain("\x1e");
    } finally {
      if (before === undefined) delete process.env.BASH_ENV;
      else process.env.BASH_ENV = before;
    }
  });

  test("the start marker: found in pieces and after other text; without one, everything is shown", () => {
    const f = new StartMarkerFilter();
    expect(f.push("/usr/bin/bash: warn")).toEqual({ text: "" });
    expect(f.push("ing: setlocale\n\x1e60")).toEqual({ text: "" });
    expect(f.push("4\x1fhi")).toEqual({ text: "hi", started: { pid: 604, warnings: "/usr/bin/bash: warning: setlocale\n" } });
    expect(f.push("\x1e1\x1f")).toEqual({ text: "\x1e1\x1f" });
    expect(f.release()).toBe("");
    // What bash says of the script's first command comes before the marker too, and is the command's.
    const heredoc = "C:/t/a.sh: line 1: warning: here-document at line 1 delimited by end-of-file (wanted `EOF')\n";
    const about = new StartMarkerFilter().push(`bash.exe: warning: could not find /tmp, please create!\n${heredoc}\x1e9\x1fok`);
    expect(about.text).toBe(`${heredoc}ok`);
    // Bash never reached the script (a syntax error on its first line).
    const none = new StartMarkerFilter();
    expect(none.push("syntax error\n").text).toBe("");
    expect(none.release()).toBe("syntax error\n");
    // Late: shown so far, and still stripped when it comes.
    expect(none.push("\x1e7\x1fgo")).toEqual({ text: "go", started: { pid: 7, warnings: "" } });
    const flood = new StartMarkerFilter();
    expect(flood.push("x".repeat(20_000)).text).toHaveLength(20_000);
    expect(flood.push("more").text).toBe("more");
  });

  test("tc commands that read stdin end at once in an agent shell when nothing is piped", async () => {
    await writeFile(join(root, "f.txt"), "x\n");
    const started = Date.now();
    const res = await run("tc notify; echo n=$?; tc user_send; echo u=$?; tc edit f.txt; echo e=$?; tc ask; echo a=$?", { yieldSeconds: 30 });
    expect(res.backgrounded).toBe(false);
    for (const tag of ["n=1", "u=1", "e=1", "a=1"]) expect(res.outputForAgent).toContain(tag);
    expect(res.outputForAgent).toContain("Missing message");
    expect(res.outputForAgent).toContain("Missing questions JSON");
    expect(Date.now() - started).toBeLessThan(25_000);
  });

  test("tc ps lists your running shells; tc stop stops one of yours, with no finished note", async () => {
    await store.createSubagentDir(sessionId, "sub-ps");
    const server1 = await run("echo serving; sleep 30", { background: true });
    const theirs = await run("echo theirs; sleep 30", { background: true, subagentId: "sub-ps" });
    expect(server1.backgrounded).toBe(true);

    const ps = await run("tc ps");
    expect(ps.outputForAgent).toContain(server1.tool.id);
    expect(ps.outputForAgent).toContain("background");
    expect(ps.outputForAgent).toContain("$ echo serving; sleep 30");
    // Its OS process id (and what it started) is listed, with the pointer to `tc stop` rather than killing PIDs.
    const pids = await engine.shells.shellPids(server1.tool.id);
    expect(pids.length).toBeGreaterThan(0);
    expect(ps.outputForAgent).toContain(`pid ${pids[0]}`);
    expect(ps.outputForAgent).toContain("To end one, run `tc stop <sh-id>`; don't kill or taskkill PIDs");
    expect(ps.outputForAgent).not.toContain(theirs.tool.id);
    expect(ps.outputForAgent).not.toContain(ps.tool.id);

    // Not yours: refused.
    const refused = await run(`tc stop ${theirs.tool.id}`);
    expect(refused.tool.status).toBe("failed");
    expect(refused.outputForAgent).toContain(`No running shell ${theirs.tool.id} of yours`);
    expect(engine.shells.isRunning(theirs.tool.id)).toBe(true);

    const stopped = await run(`tc stop ${server1.tool.id}`);
    expect(stopped.outputForAgent).toContain(`Stopped ${server1.tool.id}.`);
    expect(engine.shells.isRunning(server1.tool.id)).toBe(false);
    expect((await run("tc ps")).outputForAgent).toContain("No running shells.");
    await Bun.sleep(300);
    const log = await store.readLog(sessionId);
    expect(log.some((e) => e.type === "note" && String((e as { note?: string }).note).includes("echo serving"))).toBe(false);
    engine.shells.killProcess(theirs.tool.id);
  });

  test("tc ps names a shell's root pid and a few of what it started", () => {
    expect(shellPidsText([])).toBe("");
    expect(shellPidsText([27220])).toBe("pid 27220");
    expect(shellPidsText([1, 2, 3])).toBe("pid 1 (+2: 2, 3)");
    expect(shellPidsText([1, 2, 3, 4, 5, 6, 7, 8])).toBe("pid 1 (+7: 2, 3, 4, 5, 6, …)");
  });

  test("tc tab close on a shell id points to tc stop and leaves the shell running", async () => {
    const bg = await run("echo looping; sleep 30", { background: true });
    expect(bg.backgrounded).toBe(true);
    const close = await run(`tc tab close ${bg.tool.id}`);
    expect(close.tool.status).toBe("failed");
    expect(close.outputForAgent).toContain(`${bg.tool.id} is a shell, not a tab; stop it with \`tc stop ${bg.tool.id}\``);
    expect(engine.shells.isRunning(bg.tool.id)).toBe(true);
    const direct = await engine.runTabCommand({ sessionId, action: "focus", tabId: bg.tool.id });
    expect(direct.isError).toBe(true);
    expect(direct.output).toContain(`tc stop ${bg.tool.id}`);
    engine.shells.killProcess(bg.tool.id);
  });

  test("a subagent's background shell brings the subagent its finished note", async () => {
    await store.createSubagentDir(sessionId, "sub-note");
    const res = await engine.shells.runShell({
      sessionId,
      subagentId: "sub-note",
      command: "echo sub-start; sleep 1; echo sub-done",
      title: "Sub build",
      background: true,
      cwd: root,
    });
    expect(res.backgrounded).toBe(true);
    const deadline = Date.now() + 10_000;
    let note: string | undefined;
    while (!note && Date.now() < deadline) {
      const log = await store.readLog(sessionId, "sub-note");
      note = log
        .filter((e) => e.type === "note")
        .map((e) => String((e as { note?: string }).note))
        .find((n) => n.includes('Background shell "Sub build" finished'));
      if (!note) await Bun.sleep(100);
    }
    expect(note).toContain("sub-done");
    // Not the main agent's.
    const mainLog = await store.readLog(sessionId);
    expect(mainLog.some((e) => e.type === "note" && String((e as { note?: string }).note).includes("Sub build"))).toBe(false);
  });

  describe("the MCP bash server", () => {
    function startMcp(env: Record<string, string> = {}) {
      const proc = Bun.spawn([process.execPath, "run", MCP_BASH_SERVER_PATH], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: {
          ...process.env,
          TEACODE_DAEMON_HTTP: httpBase,
          TEACODE_DAEMON_TOKEN: server.agentToken,
          TEACODE_SESSION_ID: sessionId,
          ...env,
        },
      });
      const messages: Array<Record<string, unknown>> = [];
      const reader = (async () => {
        const decoder = new TextDecoder();
        let buf = "";
        for await (const chunk of proc.stdout) {
          buf += decoder.decode(chunk, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) messages.push(JSON.parse(line));
          }
        }
      })();
      const send = (msg: Record<string, unknown>) => {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
        proc.stdin.flush();
      };
      const waitFor = async (pred: (m: Record<string, unknown>) => boolean, ms = 20_000) => {
        const until = Date.now() + ms;
        while (Date.now() < until) {
          const hit = messages.find(pred);
          if (hit) return hit;
          await Bun.sleep(25);
        }
        throw new Error("timed out waiting for an MCP message");
      };
      const stop = async () => {
        proc.stdin.end();
        proc.kill();
        await reader.catch(() => {});
      };
      return { send, waitFor, messages, stop };
    }

    test("a long call reports progress while it runs, when the client gave a progressToken", async () => {
      const mcp = startMcp({ TEACODE_MCP_PROGRESS_MS: "1000" });
      try {
        mcp.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
        await mcp.waitFor((m) => m.id === 1);
        mcp.send({
          id: 2,
          method: "tools/call",
          params: {
            name: "bash",
            arguments: { command: "echo first; sleep 4; echo last", yield: 0, title: "Slow" },
            _meta: { progressToken: "tok-1" },
          },
        });
        const result = (await mcp.waitFor((m) => m.id === 2, 30_000)).result as { content: Array<{ text: string }>; isError: boolean };
        expect(result.isError).toBe(false);
        expect(result.content[0]!.text).toBe("[exit 0]\nfirst\nlast");
        const progress = mcp.messages.filter((m) => m.method === "notifications/progress");
        expect(progress.length).toBeGreaterThanOrEqual(2);
        const values = progress.map((m) => (m.params as { progressToken: string; progress: number }).progress);
        expect(progress.every((m) => (m.params as { progressToken: string }).progressToken === "tok-1")).toBe(true);
        expect([...values].sort((a, b) => a - b)).toEqual(values);

        // Without a token: no progress.
        const before = mcp.messages.length;
        mcp.send({ id: 3, method: "tools/call", params: { name: "bash", arguments: { command: "echo a; sleep 1.5; echo b", yield: 0, title: "No token" } } });
        await mcp.waitFor((m) => m.id === 3);
        expect(mcp.messages.slice(before).filter((m) => m.method === "notifications/progress")).toEqual([]);
      } finally {
        await mcp.stop();
      }
    });

    test("notifications/cancelled stops the call's shell and sends no reply", async () => {
      const mcp = startMcp();
      try {
        mcp.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
        await mcp.waitFor((m) => m.id === 1);
        const startedEvent = new Promise<string>((resolve) => {
          const off = engine.onEvent((e) => {
            if (e.type === "tool.started" && e.tool.command === "echo cancel-me; sleep 30") {
              off();
              resolve(e.tool.id);
            }
          });
        });
        mcp.send({
          id: 7,
          method: "tools/call",
          params: { name: "bash", arguments: { command: "echo cancel-me; sleep 30", yield: 0, title: "Cancel me" } },
        });
        const shellId = await startedEvent;
        await Bun.sleep(300);
        expect(engine.shells.isRunning(shellId)).toBe(true);
        mcp.send({ method: "notifications/cancelled", params: { requestId: 7, reason: "user interrupted" } });
        const deadline = Date.now() + 10_000;
        while (engine.shells.isRunning(shellId) && Date.now() < deadline) await Bun.sleep(50);
        expect(engine.shells.isRunning(shellId)).toBe(false);
        await Bun.sleep(500);
        expect(mcp.messages.some((m) => m.id === 7)).toBe(false);
        // The server still answers.
        mcp.send({ id: 8, method: "ping" });
        await mcp.waitFor((m) => m.id === 8);
      } finally {
        await mcp.stop();
      }
    });
  });

  test("Claude Code runs with no MCP idle timeout and no MCP auto-backgrounding", () => {
    expect(CLAUDE_MCP_ENV).toEqual({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0", CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0" });
  });
});

describe("Windows shells never reach the WSL launcher", () => {
  test("tc shims start with /bin/sh, not a PATH lookup of bash", async () => {
    const { ensureTeacodeBinShims } = await import("../tools/bin-shims");
    const { mkdtempSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "tc-shims-"));
    ensureTeacodeBinShims(dir);
    expect(readFileSync(join(dir, "tc"), "utf8").startsWith("#!/bin/sh\n")).toBe(true);
  });

  test.if(process.platform === "win32")("Git Bash's folders come before System32 on PATH", async () => {
    const { gitBashPathDirs, resolveBashExecutable } = await import("../tools/shell");
    const shell = resolveBashExecutable();
    if (!/\\Git\\/i.test(shell.binary)) return;
    const dirs = gitBashPathDirs(shell);
    expect(dirs.some((d) => /\\Git\\usr\\bin$/i.test(d))).toBe(true);
  });
});
