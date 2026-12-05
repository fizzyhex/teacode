import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../storage/session-store.ts";
import { ShellManager } from "../tools/shell.ts";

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
    expect(res.outputForAgent).toContain("tool result >2048 chars");
    expect(res.outputForAgent).toContain(`~/.tmp/${meta.id}/`);

    const rawLog = await readFile(join(root, "tmp", meta.id, `${res.tool.id}.log`), "utf8");
    expect(rawLog.length).toBeGreaterThanOrEqual(3000);
    manager.killAll();
  });

  test("backgrounds immediately when yield is 0 and notifies on completion", async () => {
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
      title: "Background echo",
      cwd: root,
    });

    expect(res.backgrounded).toBe(true);
    expect(res.outputForAgent).toContain("You'll be notified when this is done.");
    await bgDone;
    expect(completedBg).toBe(true);
    manager.killAll();
  });
});
