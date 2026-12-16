import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRunInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { curlFailedSilently, resolveBashExecutable, ShellManager, triedToKillByName, type ShellEnding } from "../tools/shell.ts";
import { shellCompletedNote } from "../context/system-prompt.ts";

setDefaultTimeout(60_000);

/**
 * `cmd &` in a foreground shell: bash's exit ends the command, and what it
 * left running carries on as a background shell that `tc ps` lists and
 * `tc stop` stops (Git Bash on Windows included).
 */
describe("a shell whose bash exits while what it started runs on", () => {
  let root: string;
  let store: SessionStore;
  let manager: ShellManager;
  const finished: Array<{ tool: ToolRunInfo; notify: boolean; ending?: ShellEnding; preview: string }> = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-leftover-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    finished.length = 0;
    manager = new ShellManager(store, {
      onFinished: (_s, tool, preview, _l, notify, _sub, ending) => finished.push({ tool, notify, ending, preview }),
    });
  });

  afterEach(async () => {
    manager.killAll();
    await Bun.sleep(200);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  async function until(check: () => boolean, what: string, ms = 15_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }

  test("returns when bash exits, not when the pipes close; the rest runs on as sh-… and its later output goes to that shell's log", async () => {
    const meta = await store.createSession({ cwd: root });
    const started = Date.now();
    const res = await manager.runShell({
      sessionId: meta.id,
      // Like `node server.js & sleep 2; curl …`: the server holds stdout and stderr.
      command: "(sleep 1; echo late-output; sleep 60) & sleep 0.3; echo answer",
      yieldSeconds: 60,
      title: "Server and request",
      cwd: root,
    });
    const took = Date.now() - started;
    const id = res.tool.id;

    expect(took).toBeLessThan(8_000);
    expect(res.backgrounded).toBe(true);
    expect(res.outputForAgent).toStartWith("[exit 0]\nanswer");
    expect(res.outputForAgent).toContain(
      `Left running in the background: \`${id}\` (started by \`&\`). Stop it with \`tc stop ${id}\`.`,
    );
    expect(manager.listShells(meta.id).map((s) => [s.id, s.status])).toEqual([[id, "backgrounded"]]);

    const log = join(root, "tmp", meta.id, `${id}.log`);
    const deadline = Date.now() + 10_000;
    let text = "";
    while (!text.includes("late-output") && Date.now() < deadline) {
      await Bun.sleep(100);
      text = await readFile(log, "utf8").catch(() => "");
    }
    expect(text).toContain("answer");
    expect(text).toContain("late-output");

    // `tc stop` (its own agent: quiet) kills what bash left behind, on Windows too: the pipes close.
    expect(manager.killShell(meta.id, id, { quiet: true })).toBe(true);
    expect(manager.listShells(meta.id)).toEqual([]);
    // It finishes only once nothing holds its output any more.
    await until(() => finished.some((f) => f.tool.id === id), "its finish", 10_000);
    expect((await manager.waitForShell(meta.id, id, 0)).state).toBe("done");
    expect(finished.find((f) => f.tool.id === id)!.notify).toBe(false);
  });

  test("a native program left running (a server under bun or node) is stopped with it", async () => {
    const meta = await store.createSession({ cwd: root });
    const exe = process.execPath.replace(/\\/g, "/");
    const res = await manager.runShell({
      sessionId: meta.id,
      command: `"${exe}" -e "console.log('serving'); setInterval(() => {}, 1000)" & sleep 1; echo checked`,
      yieldSeconds: 60,
      title: "Native server",
      cwd: root,
    });
    expect(res.backgrounded).toBe(true);
    expect(res.outputForAgent).toContain("checked");
    expect(manager.killShell(meta.id, res.tool.id, { quiet: true })).toBe(true);
    await until(() => finished.some((f) => f.tool.id === res.tool.id), "its finish", 10_000);
  });

  test("a plain command still returns its result in the foreground", async () => {
    const meta = await store.createSession({ cwd: root });
    const res = await manager.runShell({ sessionId: meta.id, command: "echo one; echo two >&2", title: "Plain", cwd: root, yieldSeconds: 30 });
    expect(res.backgrounded).toBe(false);
    expect(res.outputForAgent).not.toContain("Left running");
    expect(res.outputForAgent).toContain("one");

    // Lots of output just before the exit still drains in time: not taken for something left running.
    const big = await manager.runShell({
      sessionId: meta.id,
      command: "head -c 4000000 /dev/zero | tr '\\0' 'a'; echo; echo end",
      title: "Big",
      cwd: root,
      yieldSeconds: 60,
    });
    expect(big.backgrounded).toBe(false);
    expect(big.outputForAgent).toContain("end");
    expect(big.outputForAgent).not.toContain("Left running");
  });

  test("stopped by the user: the finished note says so", async () => {
    const meta = await store.createSession({ cwd: root });
    const res = await manager.runShell({ sessionId: meta.id, command: "sleep 60 & echo up", title: "Dev server", cwd: root, yieldSeconds: 30 });
    expect(res.backgrounded).toBe(true);
    // tool.stop from the UI: not quiet, so its agent hears who stopped it.
    expect(manager.killShell(meta.id, res.tool.id)).toBe(true);
    await until(() => finished.some((f) => f.tool.id === res.tool.id), "its finish");
    const f = finished.find((x) => x.tool.id === res.tool.id)!;
    expect(f.notify).toBe(true);
    expect(f.ending).toMatchObject({ shellId: res.tool.id, stoppedBy: "user" });
    const note = shellCompletedNote(f.tool.title, f.tool.exitCode ?? null, f.preview, "log", f.ending);
    expect(note).toContain(`Background shell "Dev server" (\`${res.tool.id}\`) was stopped by the user. Nothing of it is running now.`);
  });

  test("killed from outside teacode: the finished note says what was left running has ended", async () => {
    const meta = await store.createSession({ cwd: root });
    const res = await manager.runShell({
      sessionId: meta.id,
      command: "sleep 60 & echo pid=$!",
      title: "Dev server",
      cwd: root,
      yieldSeconds: 30,
    });
    expect(res.backgrounded).toBe(true);
    const pid = /pid=(\d+)/.exec(res.outputForAgent)?.[1];
    expect(pid).toBeDefined();
    // As the user did in the smoke test: kill the server by its pid, outside teacode.
    const shell = resolveBashExecutable();
    Bun.spawnSync([shell.binary, "-c", `kill -9 ${pid}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => finished.some((f) => f.tool.id === res.tool.id), "its finish");
    const f = finished.find((x) => x.tool.id === res.tool.id)!;
    expect(f.notify).toBe(true);
    expect(f.ending).toMatchObject({ shellId: res.tool.id, leftover: true });
    expect(f.ending?.stoppedBy).toBeUndefined();
    const note = shellCompletedNote(f.tool.title, f.tool.exitCode ?? null, f.preview, "log", f.ending);
    expect(note).toContain("what it left running with `&` has ended");
    expect(note).toContain("Nothing of it is running now.");
    expect(note).not.toContain("finished (exit");
  });
});

describe("a curl -s that failed", () => {
  test("is recognised only when -s hid the error and the call failed", () => {
    expect(curlFailedSilently('curl -sL "https://x.test/a" -o /tmp/a -w "%{http_code}"', 1, "000 https://x.test/a")).toBe(true);
    expect(curlFailedSilently("getent hosts x; curl -s -o /dev/null https://example.com", 43, "000")).toBe(true);
    expect(curlFailedSilently("curl --silent https://x.test | head", 0, "000\n")).toBe(true);
    expect(curlFailedSilently("curl -sS https://x.test", 6, "curl: (6) Could not resolve host")).toBe(false);
    expect(curlFailedSilently("curl -s --show-error https://x.test", 7, "")).toBe(false);
    expect(curlFailedSilently("curl -s https://x.test", 0, "<html>ok</html>")).toBe(false);
    expect(curlFailedSilently("curl https://x.test; ls -s", 1, "")).toBe(false);
    expect(curlFailedSilently("du -s . && echo 000", 1, "000")).toBe(false);
  });

  test("its result carries the -sS hint", async () => {
    const root = await mkdtemp(join(tmpdir(), "teacode-curlhint-"));
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    const manager = new ShellManager(store);
    try {
      const meta = await store.createSession({ cwd: root });
      // A function stands in for curl: no network needed, same command line.
      const failed = await manager.runShell({ sessionId: meta.id, command: 'curl() { echo 000; return 7; }; curl -s -w "%{http_code}" https://x.test', title: "Fetch", cwd: root, yieldSeconds: 30 });
      expect(failed.outputForAgent).toContain("Run it again with `-sS`");
      const shown = await manager.runShell({ sessionId: meta.id, command: 'curl() { echo 000; return 7; }; curl -sS https://x.test', title: "Fetch", cwd: root, yieldSeconds: 30 });
      expect(shown.outputForAgent).not.toContain("-sS");
    } finally {
      manager.killAll();
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("stopping processes by name or job", () => {
  test("recognises pkill, killall and kill %1 failures, and nothing else", () => {
    expect(triedToKillByName("/usr/bin/bash: line 1: pkill: command not found")).toBe(true);
    expect(triedToKillByName("bash: killall: command not found")).toBe(true);
    expect(triedToKillByName("bash: line 3: kill: %1: no such job")).toBe(true);
    expect(triedToKillByName("bash: line 1: kill: (4242) - No such process")).toBe(true);
    expect(triedToKillByName("bash: line 1: skill: command not found")).toBe(false);
    expect(triedToKillByName("grep: pattern not found")).toBe(false);
    expect(triedToKillByName("killed 3 processes")).toBe(false);
  });

  test("a command that reached for them gets the tc stop note, listing the running shells", async () => {
    const root = await mkdtemp(join(tmpdir(), "teacode-killhint-"));
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    const manager = new ShellManager(store);
    try {
      const meta = await store.createSession({ cwd: root });
      const server = await manager.runShell({ sessionId: meta.id, command: "sleep 60", background: true, title: "Dev server", cwd: root });
      // `kill %1` fails the same way in every bash: no job control in a script.
      const res = await manager.runShell({ sessionId: meta.id, command: "kill %1", title: "Stop it", cwd: root, yieldSeconds: 30 });
      expect(res.outputForAgent).toContain("no such job");
      expect(res.outputForAgent).toContain("To stop a shell you started, use `tc stop <sh-id>` (`tc ps` lists them).");
      expect(res.outputForAgent).toContain(`Running now: \`${server.tool.id}\` (Dev server).`);

      // Git Bash has no pkill: where it's missing, the note comes with the error.
      const pk = await manager.runShell({ sessionId: meta.id, command: 'pkill -f "no-such-server-xyz"', title: "pkill", cwd: root, yieldSeconds: 30 });
      if (pk.outputForAgent.includes("command not found")) {
        expect(pk.outputForAgent).toContain("[exit 127]");
        expect(pk.outputForAgent).toContain("use `tc stop <sh-id>`");
      }

      const plain = await manager.runShell({ sessionId: meta.id, command: "echo fine", title: "Fine", cwd: root, yieldSeconds: 30 });
      expect(plain.outputForAgent).not.toContain("tc stop");
    } finally {
      manager.killAll();
      await Bun.sleep(200);
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });
});
