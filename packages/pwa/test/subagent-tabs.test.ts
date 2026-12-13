import { beforeEach, describe, expect, test } from "bun:test";
import type { DaemonEvent, SessionDetail, SubagentDetail } from "../src/lib/protocol.ts";
import {
  applySubagentTabsEvent,
  openSubagentPills,
  openSubagentTab,
  resetSubagentTabs,
  settleSubagentTabs,
} from "../src/state/subagent-tabs.ts";

const sub = (id: string, status: SubagentDetail["status"]): SubagentDetail =>
  ({ id, sessionId: "s1", title: id, model: "m", prompt: "", status, createdAt: "", messages: [], sections: [], tools: [], turns: [], compactions: [] }) as SubagentDetail;
const session = (...subagents: SubagentDetail[]): SessionDetail => ({ id: "s1", subagents }) as unknown as SessionDetail;
const finished = (subagentId: string): DaemonEvent => ({ type: "subagent.finished", sessionId: "s1", subagentId, summary: "" }) as DaemonEvent;
const pills = (s: SessionDetail, viewing: string | null = null) => openSubagentPills(s, viewing).map((x) => x.id);

beforeEach(() => resetSubagentTabs());

describe("subagent pills close when their subagent hands back", () => {
  test("a pill not being viewed closes; the viewed one stays, also after switching away", () => {
    const s = session(sub("a", "running"), sub("b", "running"));
    settleSubagentTabs(s, null);
    expect(pills(s)).toEqual(["a", "b"]);
    applySubagentTabsEvent(finished("a"), { sessionId: "s1", subagentId: "b" });
    applySubagentTabsEvent(finished("b"), { sessionId: "s1", subagentId: "b" });
    const after = session(sub("a", "completed"), sub("b", "completed"));
    settleSubagentTabs(after, "b");
    expect(pills(after, "b")).toEqual(["b"]);
    expect(pills(after, null)).toEqual(["b"]);
  });

  test("viewing another session doesn't keep it open", () => {
    const s = session(sub("a", "running"));
    settleSubagentTabs(s, null);
    applySubagentTabsEvent(finished("a"), { sessionId: "other", subagentId: "a" });
    expect(pills(session(sub("a", "failed")))).toEqual([]);
  });

  test("opening it again (its card) brings the pill back, and a reload keeps it", () => {
    const s = session(sub("a", "running"));
    settleSubagentTabs(s, null);
    applySubagentTabsEvent(finished("a"), { sessionId: "s1", subagentId: null });
    const done = session(sub("a", "completed"));
    // While it's viewed it shows; opening it reopens it for good.
    expect(pills(done, "a")).toEqual(["a"]);
    openSubagentTab("s1", "a");
    settleSubagentTabs(done, null);
    expect(pills(done)).toEqual(["a"]);
  });

  test("subagents already finished when the session opens start closed; running ones and a new one show", () => {
    const s = session(sub("old", "completed"), sub("stopped", "stopped"), sub("live", "running"));
    settleSubagentTabs(s, null);
    expect(pills(s)).toEqual(["live"]);
    applySubagentTabsEvent({ type: "subagent.spawned", sessionId: "s1", subagentId: "new", model: "m", prompt: "" } as DaemonEvent, { sessionId: "s1", subagentId: null });
    const more = session(...s.subagents, sub("new", "running"));
    settleSubagentTabs(more, null);
    expect(pills(more)).toEqual(["live", "new"]);
  });
});
