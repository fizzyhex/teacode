import { describe, expect, test } from "bun:test";
import { filterSlashCommands, parseSlashInput, SLASH_COMMANDS } from "../src/lib/composer.ts";
import { clearKeepArg, compactionLabel, formatTokens, ringTone } from "../src/lib/context-usage.ts";
import { applyDaemonEvent } from "../src/state/reducer.ts";
import type { SessionDetail } from "../src/lib/protocol.ts";

describe("/compact", () => {
  test("is listed for anyone who can drive the session", () => {
    expect(filterSlashCommands("comp", true, true).map((c) => c.name)).toEqual(["compact"]);
    expect(filterSlashCommands("comp", false, true, SLASH_COMMANDS, true).map((c) => c.name)).toEqual(["compact"]);
    expect(filterSlashCommands("comp", false, true, SLASH_COMMANDS, false)).toEqual([]);
  });

  test("takes trailing instructions", () => {
    expect(parseSlashInput("/compact")).toMatchObject({ args: "", valid: true });
    expect(parseSlashInput("  /compact focus on the API design ")?.args).toBe("focus on the API design");
    expect(parseSlashInput("/compact\nkeep the TODOs")?.args).toBe("keep the TODOs");
    expect(parseSlashInput("/compacting")).toBeNull();
    expect(parseSlashInput("please /compact")).toBeNull();
  });
});

describe("/clear", () => {
  test("takes an optional keep (or --keep)", () => {
    expect(parseSlashInput("/clear")).toMatchObject({ args: "", valid: true });
    expect(parseSlashInput("  /clear ")).toMatchObject({ args: "", valid: true });
    expect(parseSlashInput("/clear keep")).toMatchObject({ args: "keep", valid: true });
    expect(parseSlashInput("/clear --keep")).toMatchObject({ args: "--keep", valid: true });
    expect(parseSlashInput("/clear the cache")).toMatchObject({ args: "the cache", valid: false });
    expect(parseSlashInput("/clearing")).toBeNull();
    expect(clearKeepArg(" keep ")).toBe(true);
    expect(clearKeepArg("--keep")).toBe(true);
    expect(clearKeepArg("")).toBe(false);
  });

  const clear = {
    id: "k1",
    timestamp: "2026-12-07T10:00:00.000Z",
    kind: "clear" as const,
    trigger: "manual" as const,
    source: "teacode" as const,
    compactedCount: 4,
    summary: "",
  };

  test("the divider says when, with nothing to expand", () => {
    expect(compactionLabel(clear)).toMatch(/^Context cleared · \d/);
  });

  test("context.cleared and context.restored add and remove the divider (main or subagent)", () => {
    const session = { id: "s1", compactions: [], subagents: [{ id: "a1", compactions: [] }] } as unknown as SessionDetail;
    const state = { session, sessions: [], permissions: [], thinkingByKey: {}, toolOutputs: {} };
    const main = applyDaemonEvent(state, { type: "context.cleared", sessionId: "s1", compaction: clear });
    expect(main.session?.compactions).toEqual([clear]);
    expect(main.session?.subagents[0]?.compactions).toEqual([]);
    const sub = applyDaemonEvent(state, { type: "context.cleared", sessionId: "s1", subagentId: "a1", compaction: clear });
    expect(sub.session?.compactions).toEqual([]);
    expect(sub.session?.subagents[0]?.compactions).toEqual([clear]);
    const undone = applyDaemonEvent(main, { type: "context.restored", sessionId: "s1", clearId: "k1" });
    expect(undone.session?.compactions).toEqual([]);
    const subUndone = applyDaemonEvent(sub, { type: "context.restored", sessionId: "s1", subagentId: "a1", clearId: "k1" });
    expect(subUndone.session?.subagents[0]?.compactions).toEqual([]);
  });
});

describe("context ring", () => {
  const at = (used: number, autoCompactAt: number | null = 167_000) => ringTone({ usedTokens: used, contextWindow: 200_000, autoCompactAt });

  test("quiet at low fill, amber from 75%, red near the auto-compact mark", () => {
    expect(at(40_000)).toBe("low");
    expect(at(140_000)).toBe("low");
    expect(at(152_000)).toBe("warn");
    expect(at(163_000)).toBe("high");
    expect(at(190_000, null)).toBe("high");
    expect(at(170_000, null)).toBe("warn");
  });

  test("a low auto-compact mark warns sooner", () => {
    const tone = (used: number) => ringTone({ usedTokens: used, contextWindow: 1_000_000, autoCompactAt: 400_000 });
    expect(tone(200_000)).toBe("low");
    expect(tone(340_000)).toBe("warn");
    expect(tone(390_000)).toBe("high");
  });

  test("token counts read short", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(4_200)).toBe("4.2k");
    expect(formatTokens(38_400)).toBe("38k");
    expect(formatTokens(1_250_000)).toBe("1.3M");
  });
});

describe("compaction divider", () => {
  test("compaction.finished adds the divider to the open session", () => {
    const session = { id: "s1", compactions: [] } as unknown as SessionDetail;
    const compaction = {
      id: "c1",
      timestamp: "2026-12-07T10:00:00.000Z",
      trigger: "manual" as const,
      source: "teacode" as const,
      compactedCount: 142,
      tokensBefore: 38_000,
      tokensAfter: 4_000,
      summary: "## Goals",
    };
    const state = { session, sessions: [], permissions: [], thinkingByKey: {}, toolOutputs: {} };
    const next = applyDaemonEvent(state, {
      type: "compaction.finished",
      sessionId: "s1",
      compactedEntries: 142,
      summaryPreview: "## Goals",
      compaction,
    });
    expect(next.session?.compactions).toEqual([compaction]);
    // Nothing compacted: no divider.
    const none = applyDaemonEvent(state, { type: "compaction.finished", sessionId: "s1", compactedEntries: 0, summaryPreview: "", note: "Nothing to compact yet." });
    expect(none.session?.compactions).toEqual([]);
  });
});
