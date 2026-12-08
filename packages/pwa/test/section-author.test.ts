import { describe, expect, test } from "bun:test";
import type { ChatSection, ModelInfo, UserMessage } from "../src/lib/protocol.ts";
import { groupReplies, replyText, sectionByline } from "../src/lib/section-author.ts";

const model = (over: Partial<ModelInfo>): ModelInfo => ({
  id: "m",
  provider: "p",
  transport: "pi-ai",
  displayName: "M",
  agentAlias: "M",
  contextWindow: 1,
  supportsReasoning: true,
  defaultReasoning: "medium",
  supportsPromptCache: false,
  ...over,
});
const MODELS = [
  model({ id: "default", provider: "copilot", displayName: "Copilot Default", agentAlias: "Copilot", supportsReasoning: false }),
  model({ id: "sonnet", provider: "claude-code", displayName: "Sonnet", agentAlias: "ClaudeCode" }),
];

const section = (over: Partial<ChatSection> = {}): ChatSection => ({
  id: "response-00002",
  path: "/x/response-00002.md",
  displayPath: "~/.chat/s/response-00002.md",
  content: "hi",
  pinned: false,
  createdAt: "2026-01-01T10:00:05Z",
  updatedAt: "2026-01-01T10:00:05Z",
  ...over,
});
const message = (text: string, agent: string, timestamp: string): UserMessage => ({
  id: timestamp,
  text,
  mentions: [{ agent }],
  timestamp,
});

// "talk with @ClaudeCode": its first mention is Claude Code, but Copilot answered.
const MESSAGES = [
  message("@Copilot hi", "Copilot", "2026-01-01T09:59:00Z"),
  message("talk with @ClaudeCode", "ClaudeCode", "2026-01-01T10:00:00Z"),
];

describe("sectionByline", () => {
  test("uses the stored author over the user's mentions", () => {
    const s = section({
      author: { agent: "Copilot", provider: "copilot", model: "default", label: "Copilot Default" },
    });
    expect(sectionByline(s, MESSAGES, MODELS)).toEqual({
      agent: "Copilot",
      label: "Copilot Default",
      provider: "copilot",
      effort: undefined,
      guessed: false,
    });
  });

  test("keeps the stored effort", () => {
    const s = section({
      author: { agent: "ClaudeCode", provider: "claude-code", model: "sonnet", label: "Sonnet", effort: "high" },
    });
    expect(sectionByline(s, MESSAGES, MODELS)?.effort).toBe("high");
  });

  test("older sections without one fall back to the latest mention before them", () => {
    expect(sectionByline(section(), MESSAGES, MODELS)).toEqual({
      agent: "ClaudeCode",
      label: "Sonnet",
      provider: "claude-code",
      effort: undefined,
      guessed: true,
    });
    const early = section({ createdAt: "2026-01-01T09:59:30Z" });
    expect(sectionByline(early, MESSAGES, MODELS)?.agent).toBe("Copilot");
  });

  test("nothing to go on: no byline", () => {
    expect(sectionByline(section(), [], MODELS)).toBeNull();
  });
});

describe("one message per run of replies", () => {
  const byQwen = { agent: "Ollama", provider: "ollama", model: "qwen", label: "Qwen" };
  const other = { agent: "Claude", provider: "anthropic", model: "opus", label: "Opus" };
  const reply = (id: string, over: Partial<ChatSection> = {}) => ({
    kind: "item" as const,
    item: { kind: "section", data: section({ id, content: id, author: byQwen, ...over }) },
  });
  const tool = (name = "bash") => ({ kind: "item" as const, item: { kind: "tool", data: { tool: name } } });
  const row = (kind: string) => ({ kind: "item" as const, item: { kind, data: {} } });
  type Unit = ReturnType<typeof reply> | ReturnType<typeof row> | { kind: "folded"; open: boolean };
  /** A message as its members ("a.b": reply a, a step, reply b); `.` a step on its own, `|` anything else. */
  const shape = (units: Unit[]) =>
    groupReplies(units).map((u) =>
      u.kind === "reply"
        ? u.members.map((m) => (m.kind === "item" && m.item.kind === "section" ? (m.item.data as ChatSection).id : ".")).join("")
        : u.unit.kind === "folded" || (u.unit.item.kind === "tool" && (u.unit.item.data as { tool?: string }).tool !== "handover")
          ? "."
          : "|",
    );

  test("replies with only the model's own tool calls between them make one message, steps in order", () => {
    const closed = { kind: "folded" as const, open: false };
    const opened = { kind: "folded" as const, open: true };
    expect(shape([reply("a"), tool(), reply("b"), closed, reply("c"), opened, reply("d"), tool()])).toEqual(["a.b.c.d."]);
  });

  test("a message keeps the first reply's key as replies join it", () => {
    const [g] = groupReplies([reply("a"), tool(), reply("b")]);
    expect(g?.kind === "reply" && g.key).toBe("s-a");
    expect(g?.kind === "reply" && g.sections.map((s) => s.id)).toEqual(["a", "b"]);
  });

  test("a user message, a turn's line, an ask, a handover, another model or agent starts a new one", () => {
    const units = [
      tool(),
      reply("a"),
      row("message"),
      reply("b"),
      row("turn"),
      reply("c"),
      row("ask"),
      reply("d"),
      tool("handover"),
      reply("e"),
      reply("f", { author: other }),
      reply("g", { author: other, subagentId: "s1" }),
    ];
    expect(shape(units)).toEqual([".", "a", "|", "b", "|", "c", "|", "d", "|", "e", "f", "g"]);
  });

  test("a reply open in its own tab stays in its message", () => {
    expect(shape([reply("a"), tool(), reply("b", { pinned: true }), reply("c")])).toEqual(["a.bc"]);
  });

  test("Copy gives the replies a blank line apart; a lone reply as it is", () => {
    const parts = [section({ content: "Let me look:\n" }), section({ content: " " }), section({ content: "Done." })];
    expect(replyText(parts)).toBe("Let me look:\n\nDone.");
    expect(replyText([section({ content: "Just this\n" })])).toBe("Just this\n");
  });
});
