import { describe, expect, test } from "bun:test";
import { reconcilePills, toCanonical } from "@teacode/protocol/mentions";
import { acceptGhost, ghostVisible } from "../src/lib/ghost.ts";
import {
  AGENT_COMMAND_CAP,
  buildCatalog,
  commandInsert,
  commandProvider,
  filterAgentCommands,
} from "../src/lib/agent-commands.ts";
import {
  displayOf,
  handleFor,
  highlightAliases,
  instancePill,
  instanceRows,
  leadingInstance,
  keepMenuOpen,
  leadingMentions,
  leadingPillsEnd,
  PillHistory,
  pillRanges,
  plainText,
  removePill,
  settleSelection,
  splitPills,
  togglePill,
} from "../src/lib/pills.ts";
import type { ModelInfo } from "../src/lib/protocol.ts";

const model = (over: Partial<ModelInfo>): ModelInfo => ({
  id: "m",
  provider: "p",
  transport: "pi-ai",
  displayName: "M",
  agentAlias: "M",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "medium",
  supportsPromptCache: false,
  ...over,
});

const OPUS = model({ id: "opus", provider: "claude-code", displayName: "Opus 5.5", agentAlias: "ClaudeCode", transport: "claude-code" });
const QWEN = model({
  id: "qwen3:9b",
  provider: "remote:dev-coi:ollama",
  displayName: "Qwen 3.5 9B",
  agentAlias: "Qwen9B",
  nickname: "Qwen 9B",
  supportsReasoning: true,
  supportedReasoningLevels: ["low", "medium", "high"],
  device: { id: "dev-coi", name: "coi-sim" },
  runsOn: "remote-stream",
});
const SONNET = model({ id: "claude-sonnet", provider: "anthropic", displayName: "Sonnet", agentAlias: "Claude", nickname: "Sonny" });
const MODELS = [OPUS, QWEN, SONNET];

const OPUS_H = '@model:"claude-code/opus"';
const QWEN_H = '@model:"remote:dev-coi:ollama/qwen3:9b"';

describe("pills", () => {
  test("handleFor carries reasoning only for reasoning models", () => {
    expect(handleFor(OPUS)).toBe(OPUS_H);
    expect(handleFor(OPUS, "high")).toBe(OPUS_H);
    expect(handleFor(QWEN, "high")).toBe('@model:"remote:dev-coi:ollama/qwen3:9b#high"');
  });

  test("canonical text shows labels, nickname and device included", () => {
    const d = displayOf(`${OPUS_H} ${QWEN_H} hi`, MODELS);
    expect(d.text).toBe("@Opus 5.5 @Qwen 9B · coi-sim hi");
    expect(toCanonical(d.text, d.pills)).toBe(`${OPUS_H} ${QWEN_H} hi`);
    expect(plainText(`${OPUS_H} hi`, MODELS)).toBe("@Opus 5.5 hi");
  });

  test("pillRanges mutes the device part", () => {
    const d = displayOf(`${QWEN_H} hi`, MODELS);
    expect(pillRanges(d.text, d.pills, MODELS)).toEqual([
      { start: 0, end: 8, kind: "model" },
      { start: 8, end: 18, kind: "model-dev" },
    ]);
  });

  test("splitPills for sent messages", () => {
    const parts = splitPills(`ask ${QWEN_H} now`, MODELS);
    expect(parts).toEqual([
      { kind: "text", text: "ask " },
      { kind: "pill", label: "@Qwen 9B", device: "coi-sim", handle: { provider: "remote:dev-coi:ollama", model: "qwen3:9b" } },
      { kind: "text", text: " now" },
    ]);
    // Legacy text has no pills.
    expect(splitPills("@ClaudeCode hi", MODELS)).toEqual([{ kind: "text", text: "@ClaudeCode hi" }]);
  });

  test("leading pills and legacy aliases answer; later ones are only named", () => {
    const d = displayOf(`${OPUS_H}, ${QWEN_H} hi ${OPUS_H}`, MODELS);
    const legacy = () => null;
    const lead = leadingMentions(d, MODELS, {}, legacy);
    expect(lead.map((m) => m.model)).toEqual(["opus", "qwen3:9b"]);
    expect(lead[1]).toEqual({ agent: "Qwen9B", provider: "remote:dev-coi:ollama", model: "qwen3:9b", reasoning: "medium" });

    const mixed = displayOf(`@Claude ${OPUS_H} hi`, MODELS);
    const m2 = leadingMentions(mixed, MODELS, {}, (a) => ({ agent: a, provider: "anthropic", model: "claude-sonnet" }));
    expect(m2.map((m) => m.agent)).toEqual(["Claude", "ClaudeCode"]);

    expect(leadingMentions(displayOf(`hi ${OPUS_H}`, MODELS), MODELS, {}, legacy)).toEqual([]);
  });

  test("shift-click toggles a pill: add, then the same handle again removes it", () => {
    let d = displayOf("@op", MODELS);
    const a = togglePill(d, 0, 3, OPUS_H, "Opus 5.5", true);
    expect(a.text).toBe("@Opus 5.5 ");
    expect(a.removed).toBe(false);
    d = { text: a.text + "@", pills: a.pills };
    const b = togglePill(d, a.cursor, a.cursor + 1, QWEN_H, "Qwen 9B · coi-sim", true);
    expect(b.text).toBe("@Opus 5.5 @Qwen 9B · coi-sim ");
    expect(b.pills.map((p) => p.handle)).toEqual([OPUS_H, QWEN_H]);
    const c = togglePill({ text: b.text, pills: b.pills }, b.cursor, b.cursor, OPUS_H, "Opus 5.5", true);
    expect(c.removed).toBe(true);
    expect(c.text).toBe("@Qwen 9B · coi-sim ");
    expect(c.pills).toEqual([{ start: 0, end: 18, handle: QWEN_H }]);
    expect(leadingPillsEnd(c)).toBe(18);
  });

  test("removePill takes one space with it", () => {
    const d = displayOf(`hi ${OPUS_H} there`, MODELS);
    const r = removePill(d, d.pills[0]!);
    expect(r.text).toBe("hi there");
  });

  test("backspace at a pill edge removes it whole (reconcile)", () => {
    const d = displayOf(`${OPUS_H} hi`, MODELS);
    // The browser deleted the "5" before the space.
    const r = reconcilePills(d, "@Opus 5. hi", 8);
    expect(r.text).toBe(" hi");
    expect(r.pills).toEqual([]);
  });

  test("a caret never rests inside a pill", () => {
    const pills = displayOf(`${OPUS_H} hi`, MODELS).pills; // [0, 9)
    expect(settleSelection(pills, 3, 3)).toEqual({ start: 0, end: 0 });
    expect(settleSelection(pills, 7, 7)).toEqual({ start: 9, end: 9 });
    // Arrowing right from the start goes on to the end, and back.
    expect(settleSelection(pills, 1, 1, 0)).toEqual({ start: 9, end: 9 });
    expect(settleSelection(pills, 8, 8, 9)).toEqual({ start: 0, end: 0 });
    // A range that cuts one takes it whole.
    expect(settleSelection(pills, 4, 11)).toEqual({ start: 0, end: 11 });
  });

  test("history gives undo its pills back", () => {
    const h = new PillHistory(2);
    const d = displayOf(`${OPUS_H} hi`, MODELS);
    h.record(d);
    expect(h.lookup(d.text)).toEqual(d.pills);
    h.record(displayOf(`${QWEN_H}`, MODELS));
    h.record(displayOf(`${QWEN_H} x`, MODELS));
    expect(h.lookup(d.text)).toBeUndefined();
  });

  test("single-word nicknames highlight like aliases", () => {
    expect(highlightAliases(MODELS)).toEqual(["ClaudeCode", "Qwen9B", "Claude", "Sonny"]);
  });

  test("keepMenuOpen: Shift keeps it open, never for touch", () => {
    expect(keepMenuOpen(true, "mouse")).toBe(true);
    expect(keepMenuOpen(true, undefined)).toBe(true);
    expect(keepMenuOpen(true, "touch")).toBe(false);
    expect(keepMenuOpen(false, "mouse")).toBe(false);
  });
});

describe("ghost text", () => {
  test("shows only in an empty composer, no IME, no picker", () => {
    expect(ghostVisible("", "Run the tests", false, false)).toBe(true);
    expect(ghostVisible("x", "Run the tests", false, false)).toBe(false);
    expect(ghostVisible("", "Run the tests", true, false)).toBe(false);
    expect(ghostVisible("", "Run the tests", false, true)).toBe(false);
    expect(ghostVisible("", "  ", false, false)).toBe(false);
    expect(ghostVisible("", null, false, false)).toBe(false);
  });

  test("Tab or Right accepts it; other keys don't", () => {
    expect(acceptGhost("", "Run the tests", "Tab", false, false)).toBe("Run the tests");
    expect(acceptGhost("", "Run the tests", "ArrowRight", false, false)).toBe("Run the tests");
    expect(acceptGhost("", "Run the tests", "Enter", false, false)).toBeNull();
    expect(acceptGhost("a", "Run the tests", "Tab", false, false)).toBeNull();
    expect(acceptGhost("", "Run the tests", "Tab", true, false)).toBeNull();
    expect(acceptGhost("", "Run the tests", "Tab", false, true)).toBeNull();
    expect(acceptGhost("", null, "Tab", false, false)).toBeNull();
  });
});

describe("agent commands", () => {
  const catalog = buildCatalog([
    { name: "review", description: "Review a pull request", argumentHint: "[pr]" },
    { name: "compact", description: "Clear history" },
    { name: "pr-comments", description: "Get PR comments" },
    { name: "init", description: "Set up a review checklist" },
    { name: "review", description: "duplicate" },
  ]);

  test("ranks prefix, then substring, then description; teacode's names win", () => {
    expect(filterAgentCommands(catalog, "re", ["compact"]).map((c) => c.name)).toEqual(["review", "init"]);
    expect(filterAgentCommands(catalog, "comm").map((c) => c.name)).toEqual(["pr-comments"]);
    expect(filterAgentCommands(catalog, "", ["compact"]).map((c) => c.name)).toEqual(["review", "pr-comments", "init"]);
  });

  test("caps the rows with a big catalog", () => {
    const big = buildCatalog(Array.from({ length: 1000 }, (_, i) => ({ name: `cmd-${i}`, description: "" })));
    expect(filterAgentCommands(big, "cmd").length).toBe(AGENT_COMMAND_CAP);
  });

  test("only a local vendor agent with commands", () => {
    const cats = { "claude-code": catalog };
    expect(commandProvider({ provider: "claude-code" }, cats)).toBe("claude-code");
    expect(commandProvider({ provider: "remote:dev:claude-code" }, cats)).toBeNull();
    expect(commandProvider({ provider: "anthropic" }, cats)).toBeNull();
    expect(commandProvider(null, cats)).toBeNull();
  });

  test("picking inserts `/name `", () => {
    expect(commandInsert({ name: "review", description: "" })).toEqual({ text: "/review ", cursor: 8 });
  });
});

describe("subagent instance pills", () => {
  const SUBS = [
    { id: "bbb222", createdAt: "2026-12-08T10:05:00Z", title: "Check the CI logs", status: "running" },
    { id: "aaa111", createdAt: "2026-12-08T10:00:00Z", title: "Research the parser", status: "completed" },
  ];
  const A = '@agent:"sub-aaa111"';
  const B = '@agent:"sub-bbb222"';

  test("instance handles read as Subagent #N by spawn order, and round-trip", () => {
    const d = displayOf(`${B} and ${A} with ${OPUS_H}`, MODELS, SUBS);
    expect(d.text).toBe("@Subagent #2 and @Subagent #1 with @Opus 5.5");
    expect(toCanonical(d.text, d.pills)).toBe(`${B} and ${A} with ${OPUS_H}`);
    expect(plainText(`ask ${A}`, MODELS, SUBS)).toBe("ask @Subagent #1");
    // Without the session's subagents (or for a gone one) it still reads as a pill.
    expect(plainText(`ask ${A}`, MODELS)).toBe("ask @Subagent");
  });

  test("splitPills marks instance pills", () => {
    expect(splitPills(`ask ${A} please`, MODELS, SUBS)).toEqual([
      { kind: "text", text: "ask " },
      { kind: "pill", label: "@Subagent #1", device: null, handle: null, instance: "aaa111" },
      { kind: "text", text: " please" },
    ]);
  });

  test("picker rows list instances in spawn order and filter by label or title", () => {
    expect(instanceRows(SUBS, "").map((r) => [r.label, r.title, r.running])).toEqual([
      ["Subagent #1", "Research the parser", false],
      ["Subagent #2", "Check the CI logs", true],
    ]);
    expect(instanceRows(SUBS, "sub").length).toBe(2);
    expect(instanceRows(SUBS, "#2").map((r) => r.id)).toEqual(["bbb222"]);
    expect(instanceRows(SUBS, "2").map((r) => r.id)).toEqual(["bbb222"]);
    expect(instanceRows(SUBS, "ci").map((r) => r.id)).toEqual(["bbb222"]);
    expect(instanceRows(SUBS, "opus")).toEqual([]);
    expect(instanceRows([], "")).toEqual([]);
  });

  test("an instance pill inserted from the picker", () => {
    const { handle, label } = instancePill(SUBS, "aaa111");
    const next = togglePill({ text: "@sub", pills: [] }, 0, 4, handle, label, false);
    expect(next.text).toBe("@Subagent #1 ");
    expect(toCanonical(next.text, next.pills)).toBe(`${A} `);
  });

  test("a leading instance pill routes the message and never counts as a model for the chip", () => {
    const lead = displayOf(`${A} keep going`, MODELS, SUBS);
    expect(leadingInstance(lead)).toBe("aaa111");
    expect(leadingMentions(lead, MODELS, {}, () => null)).toEqual([]);
    // Models after a leading instance pill don't pick the chip either.
    expect(leadingMentions(displayOf(`${A} ${OPUS_H} hi`, MODELS, SUBS), MODELS, {}, () => null)).toEqual([]);
    const mid = displayOf(`${OPUS_H} ask ${A}`, MODELS, SUBS);
    expect(leadingInstance(mid)).toBeNull();
    expect(leadingMentions(mid, MODELS, {}, () => null).map((m) => m.model)).toEqual(["opus"]);
    expect(pillRanges(mid.text, mid.pills, MODELS).map((r) => r.kind)).toEqual(["model", "model"]);
  });
});
