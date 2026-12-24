import { expect, test } from "bun:test";
import type { ModelServerState } from "@teacode/protocol";
import { CallTracker } from "../models/call-tracker.ts";
import type { StreamChunk, StreamRequest } from "../models/types.ts";

// What a session's model is doing (models/call-tracker.ts), from the calls themselves.

function setup() {
  const at = { now: 1_000 };
  const servers = new Map<string, ModelServerState>();
  const tracker = new CallTracker({ serverState: (p) => servers.get(p) ?? null, ownServer: (p) => p === "nano", now: () => at.now });
  const changes: string[] = [];
  tracker.onChange((s) => changes.push(s));
  /** A call whose chunks are sent by hand. */
  const call = (sessionId: string, provider = "nano", chars = 400, subagentId?: string) => {
    let wake: (c: StreamChunk | null) => void = () => {};
    const source = (async function* () {
      for (;;) {
        const c = await new Promise<StreamChunk | null>((r) => (wake = r));
        if (!c) return;
        yield c;
      }
    })();
    const req = {
      sessionId,
      sessionKey: sessionId,
      ...(subagentId ? { subagentId } : {}),
      model: { provider, supportsPromptCache: true },
      systemPrompt: "x".repeat(chars - 2),
      messages: [],
      tools: [],
    } as unknown as StreamRequest;
    const it = tracker.track(req, source)[Symbol.asyncIterator]();
    let next = it.next();
    return {
      async send(c: StreamChunk) {
        await Bun.sleep(0);
        wake(c);
        await next;
        next = it.next();
        await Bun.sleep(0);
      },
      async end() {
        await Bun.sleep(0);
        wake(null);
        await next;
      },
    };
  };
  return { at, servers, tracker, changes, call };
}

const think = (delta: string): StreamChunk => ({ type: "thinking_delta", delta });

test("reading, brewing, writing, then nothing", async () => {
  const { at, tracker, changes, call } = setup();
  expect(tracker.phase("a")).toBeNull();
  const a = call("a", "cloud");
  expect(tracker.phase("a")).toEqual({ state: "reading", tokens: 100, since: 1_000 });
  at.now = 5_000;
  await a.send(think("Pegs first. "));
  await a.send(think("Then the ball."));
  expect(tracker.phase("a")).toEqual({ state: "brewing", tokens: 7, since: 5_000, thought: "Pegs first. Then the ball." });
  await a.send({ type: "tool_call_delta", id: "1", name: "bash", partialArgs: "x".repeat(350) });
  expect(tracker.phase("a")).toMatchObject({ state: "writing", tokens: 107, since: 5_000 });
  await a.end();
  expect(tracker.phase("a")).toBeNull();
  // Once for each phase, not for each piece.
  expect(changes).toEqual(["a", "a", "a", "a"]);
});

test("the next prompt counts from the last one, unless it got shorter", async () => {
  const { tracker, call } = setup();
  await call("a", "cloud", 4_000).end();
  const b = call("a", "cloud", 4_800);
  expect(tracker.phase("a")).toMatchObject({ tokens: 200 });
  await b.end();
  call("a", "cloud", 2_000);
  expect(tracker.phase("a")).toMatchObject({ tokens: 500 });
});

test("a server of the owner's answers one session at a time: the next is on hold until it's done, then reads", async () => {
  const { at, tracker, call } = setup();
  const a = call("a");
  await a.send(think("Long."));
  const b = call("b");
  expect(tracker.phase("b")).toEqual({ state: "hold", reason: "session" });
  at.now = 90_000;
  await a.end();
  expect(tracker.phase("b")).toEqual({ state: "reading", tokens: 100, since: 90_000 });
  await b.send(think("Mine."));
  expect(tracker.phase("b")).toMatchObject({ state: "brewing" });
});

test("other providers, and a server seen answering two at once, put nobody on hold", async () => {
  const { tracker, call } = setup();
  call("a", "cloud");
  call("b", "cloud");
  expect(tracker.phase("b")).toMatchObject({ state: "reading" });
  const c = call("c");
  await c.send(think("One."));
  const d = call("d");
  expect(tracker.phase("d")).toMatchObject({ state: "hold" });
  await d.send(think("Two."));
  call("e");
  expect(tracker.phase("e")).toMatchObject({ state: "reading" });
});

test("a server that loads, or waits for another model's turn; a subagent's call isn't the session's", async () => {
  const { servers, tracker, call } = setup();
  let up = () => {};
  const ready = tracker.prepare("a", "nano", new Promise<void>((r) => (up = r)));
  servers.set("nano", "waiting");
  expect(tracker.phase("a")).toEqual({ state: "hold", reason: "model" });
  servers.set("nano", "starting");
  expect(tracker.phase("a")).toEqual({ state: "hold", reason: "loading" });
  servers.delete("nano");
  up();
  await ready;
  expect(tracker.phase("a")).toBeNull();
  call("a", "nano", 400, "sub");
  expect(tracker.phase("a")).toBeNull();
});

test("a vendor agent's own tool: what follows is a new reply", async () => {
  const { at, tracker, call } = setup();
  const a = call("a", "claude-code");
  await a.send(think("Look at it."));
  at.now = 20_000;
  await a.send({ type: "external_tool_update", id: "t", name: "Bash", title: "List", status: "completed" });
  expect(tracker.phase("a")).toEqual({ state: "reading", tokens: 0, since: 20_000 });
  at.now = 30_000;
  await a.send(think("Now"));
  expect(tracker.phase("a")).toMatchObject({ state: "brewing", tokens: 1, since: 30_000, thought: "Now" });
});
