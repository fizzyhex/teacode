import { describe, expect, test } from "bun:test";
import { formatModelHandle, toCanonical } from "@teacode/protocol/mentions";
import { DRAFTS_STORAGE_KEY, DraftStore, type DraftAttachment, type DraftStorage } from "../src/lib/drafts.ts";
import { displayOf } from "../src/lib/pills.ts";
import { applyDaemonEvent, type SessionViewPatch } from "../src/state/reducer.ts";
import type { ModelInfo, SessionSummary } from "../src/lib/protocol.ts";

function fakeStorage(): DraftStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
}

const att = (id: string): DraftAttachment => ({
  id,
  name: `image #${id}`,
  kind: "image",
  mimeType: "image/png",
  base64: "AAAA",
  originalFilename: `${id}.png`,
});

const empty = { text: "", fileRefs: [], attachments: [] };

describe("composer drafts", () => {
  test("a draft comes back when the session is reopened", () => {
    const storage = fakeStorage();
    const store = new DraftStore(() => storage);
    store.save("s1", { text: "half a thought", fileRefs: [{ label: "a.ts", path: "C:/p/a.ts" }], attachments: [att("1")] });
    store.save("s2", { text: "another", fileRefs: [], attachments: [] });
    expect(store.load("s1")).toEqual({
      text: "half a thought",
      fileRefs: [{ label: "a.ts", path: "C:/p/a.ts" }],
      attachments: [att("1")],
    });
    expect(store.load("s2")?.text).toBe("another");
    expect(store.load("s3")).toBeNull();
  });

  test("text survives a reload, attachments do not", () => {
    const storage = fakeStorage();
    new DraftStore(() => storage).save("s1", { text: "keep me", fileRefs: [], attachments: [att("1")] });
    const reloaded = new DraftStore(() => storage);
    expect(reloaded.load("s1")).toEqual({ text: "keep me", fileRefs: [], attachments: [] });
    expect(storage.data.get(DRAFTS_STORAGE_KEY)).not.toContain("AAAA");
  });

  test("a draft of only attachments stays in memory, not in storage", () => {
    const storage = fakeStorage();
    const store = new DraftStore(() => storage);
    store.save("s1", { text: "  ", fileRefs: [], attachments: [att("1")] });
    expect(store.load("s1")?.attachments).toHaveLength(1);
    expect(JSON.parse(storage.data.get(DRAFTS_STORAGE_KEY) ?? "{}")).toEqual({});
  });

  test("saving an empty composer, or clearing, drops the draft (a sent message)", () => {
    const storage = fakeStorage();
    const store = new DraftStore(() => storage);
    store.save("s1", { text: "hello", fileRefs: [], attachments: [] });
    store.save("s1", empty);
    expect(store.load("s1")).toBeNull();
    store.save("s2", { text: "hello", fileRefs: [], attachments: [att("1")] });
    store.clear("s2");
    expect(store.load("s2")).toBeNull();
    expect(new DraftStore(() => storage).load("s2")).toBeNull();
  });

  test("another tab's drafts are not clobbered by a write", () => {
    const storage = fakeStorage();
    const a = new DraftStore(() => storage);
    const b = new DraftStore(() => storage);
    a.save("s1", { text: "from a", fileRefs: [], attachments: [] });
    b.save("s2", { text: "from b", fileRefs: [], attachments: [] });
    expect(new DraftStore(() => storage).load("s1")?.text).toBe("from a");
    // Deleting a session in one tab drops its draft for the other too.
    a.clear("s2");
    expect(b.load("s2")).toBeNull();
    expect(a.load("s1")?.text).toBe("from a");
  });

  test("works without storage and survives garbage in it", () => {
    const memoryOnly = new DraftStore(() => null);
    memoryOnly.save("s1", { text: "hi", fileRefs: [], attachments: [] });
    expect(memoryOnly.load("s1")?.text).toBe("hi");
    const storage = fakeStorage();
    storage.setItem(DRAFTS_STORAGE_KEY, "{not json");
    expect(new DraftStore(() => storage).load("s1")).toBeNull();
    storage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ s1: { text: 4 }, s2: { text: "ok" } }));
    expect(new DraftStore(() => storage).load("s1")).toBeNull();
    expect(new DraftStore(() => storage).load("s2")?.text).toBe("ok");
  });

  test("keeps the most recently edited drafts when storage is full of them", () => {
    const storage = fakeStorage();
    const store = new DraftStore(() => storage);
    const realNow = Date.now;
    let t = 1_000;
    Date.now = () => t++;
    try {
      for (let i = 0; i < 70; i++) store.save(`s${i}`, { text: `d${i}`, fileRefs: [], attachments: [] });
    } finally {
      Date.now = realNow;
    }
    const kept = Object.keys(JSON.parse(storage.data.get(DRAFTS_STORAGE_KEY)!));
    expect(kept).toHaveLength(60);
    expect(kept).toContain("s69");
    expect(kept).not.toContain("s0");
  });

  test("mention pills round-trip through a saved draft", () => {
    const model: ModelInfo = {
      id: "claude-opus",
      provider: "anthropic",
      transport: "pi-ai",
      displayName: "Opus 5.5",
      agentAlias: "Opus",
      contextWindow: 200_000,
      supportsReasoning: false,
      defaultReasoning: "none",
      supportsPromptCache: false,
    };
    const handle = formatModelHandle({ provider: "anthropic", model: "claude-opus" });
    // What the composer holds: display text with a pill over its label.
    const shown = displayOf(`ask ${handle} to review`, [model]);
    expect(shown.text).toBe("ask @Opus 5.5 to review");
    expect(shown.pills).toHaveLength(1);

    const storage = fakeStorage();
    new DraftStore(() => storage).save("s1", {
      text: toCanonical(shown.text, shown.pills),
      fileRefs: [],
      attachments: [],
    });
    const back = new DraftStore(() => storage).load("s1")!;
    expect(back.text).toBe(`ask ${handle} to review`);
    const restored = displayOf(back.text, [model]);
    expect(restored).toEqual(shown);
  });
});

describe("session.deleted in the view state", () => {
  const summary = (id: string): SessionSummary => ({
    id,
    title: id,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
    pinnedSections: [],
    activeAgents: [],
    delegateUnlocked: false,
    runningTools: 0,
    runningSubagents: 0,
  });

  test("drops the row, the open detail, its approvals and streaming thinking", () => {
    const state = {
      session: { ...summary("s1"), messages: [], sections: [], tools: [], turns: [], subagents: [], browsers: [], schedules: [] },
      sessions: [summary("s1"), summary("s2")],
      permissions: [
        { requestId: "r1", sessionId: "s1" },
        { requestId: "r2", sessionId: "s2" },
      ],
      thinkingByKey: { s1: { turnId: "t", text: "x" }, "s1:sub": { turnId: "t", text: "y" }, s2: { turnId: "t", text: "z" } },
      toolOutputs: {},
    } as unknown as SessionViewPatch;
    const next = applyDaemonEvent(state, { type: "session.deleted", sessionId: "s1" });
    expect(next.sessions.map((s) => s.id)).toEqual(["s2"]);
    expect(next.session).toBeNull();
    expect(next.permissions.map((p) => p.requestId)).toEqual(["r2"]);
    expect(Object.keys(next.thinkingByKey)).toEqual(["s2"]);
  });

  test("leaves a different open session alone", () => {
    const open = { ...summary("s2"), messages: [] } as unknown as SessionViewPatch["session"];
    const state = { session: open, sessions: [summary("s1"), summary("s2")], permissions: [], thinkingByKey: {}, toolOutputs: {} };
    const next = applyDaemonEvent(state, { type: "session.deleted", sessionId: "s1" });
    expect(next.session).toBe(open);
    expect(next.sessions.map((s) => s.id)).toEqual(["s2"]);
  });
});
