import { describe, expect, test } from "bun:test";
import type { ChatSection, ModelInfo, UserMessage } from "../src/lib/protocol.ts";
import { continuingReplies, sectionByline } from "../src/lib/section-author.ts";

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

describe("runs of replies", () => {
  const byQwen = { agent: "Ollama", provider: "ollama", model: "qwen", label: "Qwen" };
  const reply = (id: string, over: Partial<ChatSection> = {}) => ({
    kind: "item" as const,
    item: { kind: "section", data: section({ id, author: byQwen, ...over }) },
  });
  const tool = { kind: "item" as const, item: { kind: "tool", data: {} } };

  test("a reply after one by the same model, with nothing shown between, drops its byline", () => {
    const closedFold = { kind: "folded" as const, open: false };
    const units = [reply("a"), reply("b"), closedFold, reply("c"), tool, reply("d")];
    expect([...continuingReplies(units)]).toEqual(["b", "c"]);
  });

  test("an open fold, another model, a subagent or a pinned reply starts a new run", () => {
    const openFold = { kind: "folded" as const, open: true };
    const other = { agent: "Claude", provider: "anthropic", model: "opus", label: "Opus" };
    const units = [
      reply("a"),
      openFold,
      reply("b"),
      reply("c", { author: other }),
      reply("d", { author: other, subagentId: "s1" }),
      reply("e", { author: other, subagentId: "s1", pinned: true }),
    ];
    expect([...continuingReplies(units)]).toEqual([]);
  });
});
