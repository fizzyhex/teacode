import { describe, expect, test } from "bun:test";
import { adaptersText, serverNote, sessionScales, turnServerNote, withScale } from "../src/lib/adapters.ts";
import type { DaemonEvent, ModelInfo } from "../src/lib/protocol.ts";
import { applyDaemonEvent, type SessionViewPatch } from "../src/state/reducer.ts";

const nano = {
  id: "nano",
  provider: "local",
  displayName: "Mistral Nano",
  agentAlias: "Nano",
  adapters: [{ name: "Nano-Open", label: "Open" }, { name: "Nano-Terse", label: "Terse" }],
} as unknown as ModelInfo;

describe("a session's adapters", () => {
  test("are read by model, and off without a word on them", () => {
    const session = { adapters: { "local/nano": { "Nano-Open": 0.5 } } };
    expect(sessionScales(session, nano)).toEqual({ "Nano-Open": 0.5 });
    expect(sessionScales(session, { ...nano, id: "other" })).toEqual({});
    expect(sessionScales(null, nano)).toEqual({});
    expect(adaptersText(session, nano)).toBe("Open 0.5");
    expect(adaptersText({}, nano)).toBeNull();
    expect(adaptersText(session, { ...nano, adapters: undefined })).toBeNull();
  });

  test("a strength stays from 0 to 1, and 0 leaves the adapter out", () => {
    expect(withScale({}, "Nano-Open", 0.30000000000000004)).toEqual({ "Nano-Open": 0.3 });
    expect(withScale({ "Nano-Terse": 1 }, "Nano-Open", 7)).toEqual({ "Nano-Terse": 1, "Nano-Open": 1 });
    expect(withScale({ "Nano-Open": 1 }, "Nano-Open", 0)).toEqual({});
  });
});

test("turning the last one off reaches the open session", () => {
  const summary = { id: "s1", title: "t", adapters: { "local/nano": { "Nano-Open": 0.5 } } };
  const state = { session: summary, sessions: [summary], permissions: [], thinkingByKey: {}, toolOutputs: {} } as unknown as SessionViewPatch;
  const next = applyDaemonEvent(state, { type: "session.updated", session: { id: "s1", title: "t" } } as unknown as DaemonEvent);
  expect(next.session?.adapters).toBeUndefined();
  expect(next.sessions[0]?.adapters).toBeUndefined();
});

describe("a model whose server isn't up", () => {
  test("says so in its row and in the turn that waits for it", () => {
    expect(serverNote(nano)).toBeNull();
    expect(serverNote({ serverState: "stopped" })).toBe("starts when used");
    const session = { activeAgents: [{ provider: "local", model: "nano" }] };
    expect(turnServerNote(session, [{ ...nano, serverState: "starting" }])).toBe("Starting Mistral Nano…");
    expect(turnServerNote(session, [{ ...nano, serverState: "waiting" }])).toContain("another model's turn");
    // Stopped is not held up: nothing has asked for it yet.
    expect(turnServerNote(session, [{ ...nano, serverState: "stopped" }])).toBeNull();
    expect(turnServerNote(session, [nano])).toBeNull();
    expect(turnServerNote(null, [nano])).toBeNull();
  });
});
