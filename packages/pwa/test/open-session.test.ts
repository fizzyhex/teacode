import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { SessionDetail, SessionSummary } from "../src/lib/protocol.ts";
import { emptyDetail } from "../src/lib/session-cache.ts";
import { activeSession, closeActiveSession, openSession, openingSessionId, principal, rpc, sessionLoading, sessions, signOut, toastMessage } from "../src/state/store.ts";

// Switching between sessions (state/store.ts openSession), with the daemon's answers held back by hand.

interface Asked { method: string; id: string; answer: (v: unknown) => void; fail: (e: Error) => void }
const asked: Asked[] = [];
const realCall = rpc.call;
rpc.call = ((method: string, params: Record<string, unknown> = {}) => {
  if (method !== "session.get") return Promise.resolve(method === "macros.list" ? [] : null);
  return new Promise<unknown>((answer, fail) => asked.push({ method, id: String(params.id), answer, fail }));
}) as typeof rpc.call;
afterAll(() => {
  rpc.call = realCall;
});

const summary = (id: string, title = id): SessionSummary =>
  ({ id, title, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", activeAgents: [], runningTools: 0, runningSubagents: 0 }) as unknown as SessionSummary;
const detail = (id: string, title = id): SessionDetail => emptyDetail(summary(id, title));
const settle = () => new Promise((r) => setTimeout(r, 5));
const last = (id: string) => asked.findLast((a) => a.id === id)!;
async function open(id: string, title = id): Promise<void> {
  const done = openSession(id);
  last(id).answer(detail(id, title));
  await done;
}
const shown = () => activeSession.value?.title ?? null;

beforeEach(async () => {
  closeActiveSession();
  signOut();
  asked.length = 0;
  toastMessage.value = null;
  principal.value = { id: "owner", kind: "owner", name: "Test" } as typeof principal.value;
  sessions.value = ["a", "b", "c"].map((id) => summary(id));
});

describe("switching sessions", () => {
  test("a session seen before shows at once, then as it is now", async () => {
    await open("a", "a then");
    await open("b");
    sessions.value = [summary("a", "a listed"), summary("b")];
    const back = openSession("a");
    expect(shown()).toBe("a listed");
    expect([sessionLoading.value, openingSessionId.value]).toEqual([true, "a"]);
    last("a").answer(detail("a", "a now"));
    await back;
    expect(shown()).toBe("a now");
    expect([sessionLoading.value, openingSessionId.value]).toEqual([false, null]);
  });

  test("the last one tapped wins, whichever answer comes last", async () => {
    await open("a");
    const b = openSession("b");
    const c = openSession("c");
    last("c").answer(detail("c"));
    await c;
    last("b").answer(detail("b"));
    await b;
    await settle();
    expect(shown()).toBe("c");
    // And the other way round: the slow one is still awaited, not cut short by the quick one.
    const b2 = openSession("b");
    const a = openSession("a");
    last("b").answer(detail("b", "late"));
    await b2;
    expect([shown(), sessionLoading.value]).toEqual(["a", true]);
    last("a").answer(detail("a"));
    await a;
  });

  test("an answer after going back to the list doesn't open it", async () => {
    const a = openSession("a");
    closeActiveSession();
    last("a").answer(detail("a"));
    await a;
    expect([shown(), sessionLoading.value]).toEqual([null, false]);
  });

  test("the session being left doesn't stay under the new one's name", async () => {
    await open("a");
    const b = openSession("b");
    expect(shown()).toBe("a");
    await new Promise((r) => setTimeout(r, 300));
    expect(shown()).toBeNull();
    last("b").answer(detail("b"));
    await b;
    expect(shown()).toBe("b");
  });

  test("when it can't be refreshed, what is shown says it may be old", async () => {
    await open("a");
    await open("b");
    const a = openSession("a");
    last("a").fail(new Error("Not connected to teacode."));
    await a;
    expect(shown()).toBe("a");
    expect(toastMessage.value).toContain("may be out of date");
  });

  test("the one being left is deleted meanwhile (an unused new session): the new one still opens", async () => {
    await open("a");
    const b = openSession("b");
    const event = (rpc as unknown as { handlers: { onEvent(e: unknown): void } }).handlers.onEvent;
    event({ type: "session.deleted", sessionId: "a" });
    expect([openingSessionId.value, toastMessage.value]).toEqual(["b", null]);
    last("b").answer(detail("b"));
    await b;
    expect(shown()).toBe("b");
    // And it is gone for good: nothing of it is kept to show again.
    void openSession("a");
    expect(shown()).toBe("b");
  });

  test("signing out forgets every session", async () => {
    await open("a");
    await open("b");
    signOut();
    void openSession("a");
    expect(shown()).toBeNull();
  });
});
