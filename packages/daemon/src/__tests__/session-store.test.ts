import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../storage/session-store.ts";

describe("SessionStore", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-store-"));
    store = new SessionStore({
      chatRoot: join(root, "chat"),
      tmpRoot: join(root, "tmp"),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("creates session, sequences response-0000N.md, and toggles checkboxes", async () => {
    const meta = await store.createSession({ title: "Alpha", cwd: root });
    expect(meta.id.length).toBeGreaterThan(0);

    const s1 = await store.writeSection(meta.id, "# Plan\n- [ ] Write tests\n- [ ] Ship");
    const s2 = await store.writeSection(meta.id, "Second section");
    expect(s1.id).toBe("response-00001");
    expect(s2.id).toBe("response-00002");
    expect(s1.displayPath).toBe(`~/.chat/${meta.id}/response-00001.md`);

    const toggled = await store.toggleCheckbox(s1.path, 1, true);
    expect(toggled).not.toBeNull();
    expect(toggled!.itemText).toBe("Write tests");
    expect(toggled!.updatedContent).toContain("- [x] Write tests");
  });

  test("recovers interrupted tools and in-flight turns after crash", async () => {
    const meta = await store.createSession({ title: "Durable" });
    meta.inFlightTurnId = "turn-123";
    await store.saveMeta(meta);

    await store.appendLog(meta.id, {
      type: "tool_state",
      tool: {
        id: "sh-abc",
        sessionId: meta.id,
        tool: "shell",
        title: "Long build",
        status: "backgrounded",
        command: "sleep 60",
        logPath: `~/.tmp/${meta.id}/sh-abc.log`,
        startedAt: new Date().toISOString(),
      },
    });

    const recovery = await store.recoverInterruptedSession(meta.id);
    expect(recovery.wasInFlight).toBe(true);
    expect(recovery.interruptedTools).toHaveLength(1);
    expect(recovery.interruptedTools[0]!.status).toBe("interrupted");

    const reloadedMeta = await store.loadMeta(meta.id);
    expect(reloadedMeta?.inFlightTurnId).toBeNull();
  });
});
