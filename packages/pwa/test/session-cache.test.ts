import { describe, expect, test } from "bun:test";
import { isHome } from "../src/lib/empty-session.ts";
import { KeptRows } from "../src/lib/kept-rows.ts";
import type { SessionDetail, SessionSummary, ToolRunInfo } from "../src/lib/protocol.ts";
import { SessionCache, emptyDetail, keepSame, withSummary } from "../src/lib/session-cache.ts";
import { clearToolTexts, isToolCut, wholeToolText } from "../src/lib/tool-text.ts";

const summary = (id: string, over: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, title: id, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", activeAgents: [], runningTools: 0, runningSubagents: 0, ...over }) as SessionSummary;
const detail = (id: string, tools = 0): SessionDetail => ({ ...emptyDetail(summary(id)), tools: Array.from({ length: tools }, (_, i) => ({ id: `t${i}` }) as ToolRunInfo) });

describe("sessions kept for going back", () => {
  test("keeps the latest few, dropping the least recently kept", () => {
    const c = new SessionCache(3, 1000);
    for (const id of ["a", "b", "c"]) c.put(detail(id));
    c.put(detail("a", 1)); // Kept again: now the latest, and replaced.
    c.put(detail("d"));
    expect(["a", "b", "c", "d"].map((id) => c.get(id)?.tools.length ?? null)).toEqual([1, null, 0, 0]);
  });

  test("is bounded by how much is in them, too", () => {
    const c = new SessionCache(10, 100);
    c.put(detail("a", 60));
    c.put(detail("b", 60));
    expect([c.get("a"), c.get("b")?.id]).toEqual([null, "b"]);
    c.put(detail("huge", 101)); // Bigger than everything allowed: not kept, and nothing is lost for it.
    expect([c.get("huge"), c.get("b")?.id]).toEqual([null, "b"]);
    c.drop("b");
    c.put(detail("c", 90));
    expect(c.size).toBe(1);
    c.clear();
    expect([c.size, c.get("c")]).toEqual([0, null]);
    c.put(detail("d", 90)); // Cleared counts too.
    expect(c.size).toBe(1);
  });

  test("subagents' items count", () => {
    const c = new SessionCache(10, 10);
    const d = detail("a");
    d.subagents = [{ messages: [], sections: [], tools: Array(11).fill({}) }] as unknown as SessionDetail["subagents"];
    c.put(d);
    expect(c.size).toBe(0);
  });

  test("comes back with what the list knows of it now", () => {
    const old = { ...detail("a", 2), activeTurn: true, pendingCwd: "/new" } as SessionDetail;
    const shown = withSummary(old, summary("a", { title: "Renamed", activeTurn: undefined }));
    expect([shown.title, shown.activeTurn, shown.pendingCwd, shown.tools.length]).toEqual(["Renamed", undefined, undefined, 2]);
    expect(withSummary(old, undefined)).toBe(old);
  });

  test("a session just created is the new-session home", () => {
    expect(isHome(emptyDetail(summary("n")))).toBe(true);
  });

  test("a list fetched again keeps the sessions that haven't changed", () => {
    const [a, b] = [summary("a"), summary("b")];
    const next = keepSame([a, b], [summary("b", { title: "B2" }), summary("a"), summary("c")]);
    expect(next.map((s) => s.title)).toEqual(["B2", "a", "c"]);
    expect(next[1]).toBe(a);
    expect(next[0]).not.toBe(b);
  });
});

describe("rows kept as they were", () => {
  test("drawn again only when something they show changes", () => {
    const rows = new KeptRows<{ n: number }>();
    let n = 0;
    const draw = () => ({ n: ++n });
    const s = {};
    const first = rows.row("a", [s, false], draw);
    expect(rows.row("a", [s, false], draw)).toBe(first);
    expect(rows.row("a", [s, true], draw).n).toBe(2);
    expect(rows.row("a", [{}, true], draw).n).toBe(3);
    expect(rows.row("a", [s, true, undefined], draw).n).toBe(4);
    expect(rows.row("b", [s, false], draw).n).toBe(5);
  });
});

describe("whole commands and diffs", () => {
  const tool = { id: "t1", command: "cat <<", diff: "+a", commandCut: true } as ToolRunInfo;

  test("which tools came cut", () => {
    expect([{ commandCut: true }, { diffCut: true }, { diffLines: 40 }, {}].map((t) => isToolCut(t))).toEqual([true, true, true, false]);
  });

  test("asked for once, and again after a failure", async () => {
    clearToolTexts();
    let asks = 0;
    const ask = async (_m: string, p: Record<string, unknown>) => {
      expect(p).toEqual({ sessionId: "s", toolId: "t1", diff: true });
      if (++asks === 1) throw new Error("offline");
      return { command: "all of it", diff: "+a\n+b" };
    };
    await expect(wholeToolText(ask, "s", tool)).rejects.toThrow("offline");
    expect(await wholeToolText(ask, "s", tool)).toEqual({ command: "all of it", diff: "+a\n+b" });
    await wholeToolText(ask, "s", tool);
    expect(asks).toBe(2);
  });

  test("a linked device on an older teacode gives no diff: the start stays", async () => {
    clearToolTexts();
    expect(await wholeToolText(async () => ({ command: null }), "s", tool)).toEqual({ command: "cat <<", diff: "+a" });
  });
});
