import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent, Principal } from "@teacode/protocol";
import { authorize } from "../auth/authorization.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { subagentDescendants } from "../engine/subagent-tree.ts";
import { SessionStore } from "../storage/session-store.ts";

let root: string | null = null;

async function makeEngine() {
  root = await mkdtemp(join(tmpdir(), "teacode-running-tasks-"));
  const store = new SessionStore({
    chatRoot: join(root, "chat"),
    tmpRoot: join(root, "tmp"),
  });
  const engine = new SessionEngine({ store });
  return { store, engine };
}

afterEach(async () => {
  if (root) {
    await rm(root, { recursive: true, force: true }).catch(() => {});
    root = null;
  }
});

describe("running tasks backend", () => {
  test("tool.stop follows subagent.close: whoever may drive, within their own session", () => {
    const ownerPrincipal: Principal = { id: "d1", kind: "owner", name: "PC", deviceId: "d1" };
    const guestDrive: Principal = { id: "inv1", kind: "guest", name: "Guest", sessionId: "s1", level: "drive" };
    const guestChat: Principal = { id: "inv2", kind: "guest", name: "Chatter", sessionId: "s1", level: "chat" };
    const stop = { sessionId: "s1", toolId: "t1" };
    const other = { sessionId: "s2", toolId: "t1" };
    const none = () => undefined;

    expect(authorize(ownerPrincipal, "tool.stop", stop, none)).toEqual({ ok: true, ownItemsOnly: false });
    // A drive guest may stop a tool in the session they were invited to, like closing a subagent...
    expect(authorize(guestDrive, "tool.stop", stop, none).ok).toBe(true);
    expect(authorize(guestDrive, "subagent.close", { sessionId: "s1", subagentId: "a1" }, none).ok).toBe(true);
    // ...but not in another session.
    expect(authorize(guestDrive, "tool.stop", other, none).ok).toBe(false);
    expect(authorize(guestDrive, "subagent.close", { sessionId: "s2", subagentId: "a1" }, none).ok).toBe(false);
    // Chat and view guests cannot drive.
    expect(authorize(guestChat, "tool.stop", stop, none).ok).toBe(false);
  });

  test("tool.background follows tool.stop: whoever may drive, within their own session", () => {
    const ownerPrincipal: Principal = { id: "d1", kind: "owner", name: "PC", deviceId: "d1" };
    const guestDrive: Principal = { id: "inv1", kind: "guest", name: "Guest", sessionId: "s1", level: "drive" };
    const guestChat: Principal = { id: "inv2", kind: "guest", name: "Chatter", sessionId: "s1", level: "chat" };
    const none = () => undefined;
    const move = { sessionId: "s1", toolId: "t1" };
    expect(authorize(ownerPrincipal, "tool.background", move, none)).toEqual({ ok: true, ownItemsOnly: false });
    expect(authorize(guestDrive, "tool.background", move, none).ok).toBe(true);
    expect(authorize(guestDrive, "tool.background", { sessionId: "s2", toolId: "t1" }, none).ok).toBe(false);
    expect(authorize(guestChat, "tool.background", move, none).ok).toBe(false);
  });

  test("SubagentMeta persists parentSubagentId and exposes it in SessionDetail", async () => {
    const { store } = await makeEngine();
    const session = await store.createSession({ title: "Nested test" });
    await store.createSubagentDir(session.id, "parent1");
    await store.saveSubagentMeta({
      id: "parent1",
      sessionId: session.id,
      title: "Parent task",
      model: "test/m1",
      prompt: "do parent",
      status: "running",
      createdAt: "2026-12-08T01:00:00.000Z",
    });
    await store.createSubagentDir(session.id, "child1");
    await store.saveSubagentMeta({
      id: "child1",
      sessionId: session.id,
      parentSubagentId: "parent1",
      title: "Child task",
      model: "test/m2",
      prompt: "do child",
      status: "running",
      createdAt: "2026-12-08T01:01:00.000Z",
    });

    const detail = await store.getSessionDetail(session.id);
    expect(detail?.subagents.map((s) => ({ id: s.id, parent: s.parentSubagentId }))).toEqual([
      { id: "parent1", parent: undefined },
      { id: "child1", parent: "parent1" },
    ]);
  });

  test("tool.stop kills a background shell scoped to its session and emits tool.finished", async () => {
    const { store, engine } = await makeEngine();
    const session = await store.createSession({ title: "Shell stop test" });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));

    const res = await engine.shells.runShell({
      sessionId: session.id,
      title: "sleep",
      command: "sleep 30",
      yieldSeconds: 1,
      background: true,
    });
    expect(res.backgrounded).toBe(true);
    expect(engine.shells.isRunning(res.tool.id)).toBe(true);

    // Wrong session id must not stop it
    expect(engine.stopTool("other-session", res.tool.id)).toEqual({ stopped: false });
    expect(engine.shells.isRunning(res.tool.id)).toBe(true);

    // Correct session id stops it
    expect(engine.stopTool(session.id, res.tool.id)).toEqual({ stopped: true });
    expect(engine.shells.isRunning(res.tool.id)).toBe(false);

    // Wait briefly for proc.exited -> tool.finished
    const deadline = Date.now() + 3000;
    while (!events.some((e) => e.type === "tool.finished" && e.tool.id === res.tool.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(events.some((e) => e.type === "tool.finished" && e.tool.id === res.tool.id)).toBe(true);
    const finished = events.find((e) => e.type === "tool.finished" && e.tool.id === res.tool.id);
    expect(finished?.type === "tool.finished" && finished.tool.status).toBe("failed");
  });

  test("closeSubagent cascades to nested child subagents and their background shells", async () => {
    const { store, engine } = await makeEngine();
    const session = await store.createSession({ title: "Cascade test" });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));

    await store.createSubagentDir(session.id, "p1");
    await store.saveSubagentMeta({
      id: "p1",
      sessionId: session.id,
      title: "Parent",
      model: "test/m1",
      prompt: "parent",
      status: "running",
      createdAt: "2026-12-08T01:00:00.000Z",
    });
    await store.createSubagentDir(session.id, "c1");
    await store.saveSubagentMeta({
      id: "c1",
      sessionId: session.id,
      parentSubagentId: "p1",
      title: "Child",
      model: "test/m2",
      prompt: "child",
      status: "running",
      createdAt: "2026-12-08T01:01:00.000Z",
    });
    await store.createSubagentDir(session.id, "g1");
    await store.saveSubagentMeta({
      id: "g1",
      sessionId: session.id,
      parentSubagentId: "c1",
      title: "Grandchild",
      model: "test/m3",
      prompt: "grandchild",
      status: "running",
      createdAt: "2026-12-08T01:02:00.000Z",
    });

    const childShell = await engine.shells.runShell({
      sessionId: session.id,
      subagentId: "c1",
      title: "child bg",
      command: "sleep 30",
      yieldSeconds: 1,
      background: true,
    });
    expect(engine.shells.isRunning(childShell.tool.id)).toBe(true);

    const out = await engine.closeSubagent(session.id, "p1");
    expect(out.stopped).toBe(true);
    expect(engine.shells.isRunning(childShell.tool.id)).toBe(false);

    const pMeta = await store.loadSubagentMeta(session.id, "p1");
    const cMeta = await store.loadSubagentMeta(session.id, "c1");
    const gMeta = await store.loadSubagentMeta(session.id, "g1");
    expect(pMeta?.status).toBe("stopped");
    expect(cMeta?.status).toBe("stopped");
    expect(gMeta?.status).toBe("stopped");

    const finishedIds = events
      .filter((e): e is Extract<DaemonEvent, { type: "subagent.finished" }> => e.type === "subagent.finished")
      .map((e) => e.subagentId);
    expect(finishedIds).toEqual(["g1", "c1", "p1"]);
  });

  test("subagentDescendants walks nested subagents nearest first and survives a cycle", () => {
    const metas = [
      { id: "p" },
      { id: "c1", parentSubagentId: "p" },
      { id: "c2", parentSubagentId: "p" },
      { id: "g", parentSubagentId: "c1" },
      { id: "x", parentSubagentId: "y" },
      { id: "y", parentSubagentId: "x" },
    ];
    expect(subagentDescendants(metas, "p")).toEqual(["c1", "c2", "g"]);
    expect(subagentDescendants(metas, "g")).toEqual([]);
    expect(subagentDescendants(metas, "x")).toEqual(["y"]);
  });

  test("closeSubagent leaves a finished child's status alone but kills its leftover shell", async () => {
    const { store, engine } = await makeEngine();
    const session = await store.createSession({ title: "Finished child" });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));
    for (const [id, parent, status] of [
      ["p2", undefined, "running"],
      ["done", "p2", "completed"],
    ] as const) {
      await store.createSubagentDir(session.id, id);
      await store.saveSubagentMeta({
        id,
        sessionId: session.id,
        parentSubagentId: parent,
        title: id,
        model: "test/m",
        prompt: id,
        status,
        createdAt: "2026-12-08T01:00:00.000Z",
      });
    }
    const shell = await engine.shells.runShell({
      sessionId: session.id,
      subagentId: "done",
      title: "left running",
      command: "sleep 30",
      yieldSeconds: 1,
      background: true,
    });
    const out = await engine.closeSubagent(session.id, "p2");
    expect(out.stopped).toBe(true);
    expect(engine.shells.isRunning(shell.tool.id)).toBe(false);
    expect((await store.loadSubagentMeta(session.id, "done"))?.status).toBe("completed");
    expect((await store.loadSubagentMeta(session.id, "p2"))?.status).toBe("stopped");
    const finished = events.filter((e) => e.type === "subagent.finished").map((e) => (e as { subagentId: string }).subagentId);
    expect(finished).toEqual(["p2"]);
  });
});
