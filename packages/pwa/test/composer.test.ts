import { describe, expect, test } from "bun:test";
import {
  activeMacroQuery,
  activeMentionQuery,
  clampReasoning,
  fileLabel,
  hasFileToken,
  insertToken,
  mentionFor,
  mentionsFromText,
  modelForMention,
  presentFiles,
  searchModels,
  splitMentions,
} from "../src/lib/composer.ts";
import type { ModelInfo } from "../src/lib/protocol.ts";

function model(over: Partial<ModelInfo>): ModelInfo {
  return {
    id: "m",
    provider: "p",
    transport: "pi-ai",
    displayName: "M",
    agentAlias: "Claude",
    contextWindow: 1000,
    supportsReasoning: false,
    defaultReasoning: "none",
    supportsPromptCache: false,
    ...over,
  };
}

const sonnet = model({ id: "sonnet", provider: "anthropic", displayName: "Sonnet", agentAlias: "Claude", supportsReasoning: true, defaultReasoning: "medium", supportedReasoningLevels: ["low", "medium", "high"] });
const opus = model({ id: "opus", provider: "anthropic", displayName: "Opus", agentAlias: "Claude" });
const gpt = model({ id: "gpt-5", provider: "openai", displayName: "GPT-5", agentAlias: "GPT" });
const ghost = model({ id: "gem", provider: "google", displayName: "Gemini", agentAlias: "Gemini", placeholder: true });
const MODELS = [sonnet, opus, gpt, ghost];

describe("composer queries", () => {
  test("@ opens at a word start only", () => {
    expect(activeMentionQuery("ask @Cl", 7)).toEqual({ start: 4, end: 7, query: "Cl" });
    expect(activeMentionQuery("ask @", 5)).toEqual({ start: 4, end: 5, query: "" });
    expect(activeMentionQuery("a@b", 3)).toBeNull();
    expect(activeMentionQuery("@x y", 4)).toBeNull();
    expect(activeMentionQuery("see @src/app", 12)?.query).toBe("src/app");
  });

  test("$ opens after a space or an opening bracket", () => {
    expect(activeMacroQuery("$", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(activeMacroQuery("with $tun", 9)?.query).toBe("tun");
    expect(activeMacroQuery("($tune", 6)?.query).toBe("tune");
    expect(activeMacroQuery("cost $5", 7)).toBeNull();
    expect(activeMacroQuery("a$b", 3)).toBeNull();
  });

  test("a chosen token replaces the query and leaves one space", () => {
    expect(insertToken("ask @cl", 4, 7, "@Claude")).toEqual({ text: "ask @Claude ", cursor: 12 });
    expect(insertToken("@cl fix it", 0, 3, "@Claude")).toEqual({ text: "@Claude fix it", cursor: 8 });
  });
});

describe("mentions", () => {
  test("models search like the desktop picker and skip placeholders", () => {
    expect(searchModels(MODELS, "").map((m) => m.id)).toEqual(["sonnet", "opus", "gpt-5"]);
    expect(searchModels(MODELS, "opu").map((m) => m.id)).toEqual(["opus"]);
    expect(searchModels(MODELS, "gem")).toEqual([]);
  });

  test("each @alias becomes one mention with its picked model", () => {
    const overrides = { claude: mentionFor(opus) };
    expect(mentionsFromText("@Claude and @GPT, then @claude again", MODELS, overrides)).toEqual([
      { agent: "Claude", provider: "anthropic", model: "opus" },
      { agent: "GPT", provider: "openai", model: "gpt-5" },
    ]);
    expect(mentionsFromText("mail me@Claude", MODELS, {})).toEqual([]);
    expect(mentionsFromText("@Claudette hi", MODELS, {})).toEqual([]);
  });

  test("aliases with a space match whole", () => {
    const researcher = model({ id: "r", provider: "google", displayName: "R", agentAlias: "Gemini Researcher" });
    const gemini = model({ id: "g", provider: "google", displayName: "G", agentAlias: "Gemini" });
    const list = [gemini, researcher];
    expect(mentionsFromText("ask @Gemini Researcher now", list, {}).map((m) => m.model)).toEqual(["r"]);
    expect(mentionsFromText("ask @Gemini now", list, {}).map((m) => m.model)).toEqual(["g"]);
  });

  test("reasoning is sent only for models that reason, and clamped", () => {
    expect(mentionFor(sonnet)).toEqual({ agent: "Claude", provider: "anthropic", model: "sonnet", reasoning: "medium" });
    expect(clampReasoning(sonnet, "xhigh")).toBe("medium");
    expect(mentionFor(gpt, "high").reasoning).toBeUndefined();
  });

  test("a mention finds its model by id, else by alias", () => {
    expect(modelForMention(MODELS, { agent: "Claude", model: "opus" })).toBe(opus);
    expect(modelForMention(MODELS, { agent: "gpt" })).toBe(gpt);
    expect(modelForMention(MODELS, null)).toBeNull();
  });
});

describe("file mentions", () => {
  test("labels are names, with the parent folder on a clash", () => {
    expect(fileLabel("docs/plan.md", "/w/docs/plan.md", [])).toBe("plan.md");
    expect(fileLabel("docs/plan.md", "/w/docs/plan.md", [{ label: "plan.md", path: "/w/plan.md" }])).toBe("docs/plan.md");
  });

  test("only files still named in the text are sent (the daemon's token rule)", () => {
    const files = [
      { label: "plan.md", path: "/w/plan.md" },
      { label: "gone.md", path: "/w/gone.md" },
    ];
    expect(hasFileToken("Tighten @plan.md.", "plan.md")).toBe(true);
    expect(hasFileToken("x@plan.md", "plan.md")).toBe(false);
    expect(hasFileToken("@plan.mdx", "plan.md")).toBe(false);
    expect(presentFiles("Read @plan.md please", files)).toEqual([files[0]!]);
  });
});

describe("sent message highlighting", () => {
  test("splits agent and file tokens out of the text", () => {
    expect(splitMentions("@Claude read @plan.md now", ["Claude"], ["plan.md"])).toEqual([
      { text: "@Claude", kind: "agent" },
      { text: " read ", kind: "text" },
      { text: "@plan.md", kind: "file" },
      { text: " now", kind: "text" },
    ]);
    expect(splitMentions("mail me@Claude.dev", ["Claude"], [])).toEqual([
      { text: "mail me@Claude.dev", kind: "text" },
    ]);
  });
});
