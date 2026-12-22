import { describe, expect, test } from "bun:test";
import {
  activeMacroQuery,
  activeMentionQuery,
  activeMentionQueryForModels,
  activeSlashQuery,
  agentDefaultModel,
  defaultModel,
  agentGroupLabel,
  groupAgentRows,
  isAgentModel,
  clampReasoning,
  commandInfo,
  enterRunsTypedSlash,
  fileLabel,
  filterSlashCommands,
  formatContextWindow,
  groupModelsByProvider,
  hasFileToken,
  insertToken,
  leadingMentionsFromText,
  leadingMentionTokens,
  matchReasoningToken,
  mentionFor,
  mentionsFromText,
  modelForMention,
  nextMentionLabel,
  parseSlashInput,
  pickedSlashEdit,
  presentFiles,
  runnableSlash,
  searchModels,
  searchPickerEntries,
  splitMentions,
  stripSlashQuery,
  SLASH_COMMANDS,
} from "../src/lib/composer.ts";
import { providerBrandKey, providerLabel, providerLogoUrl } from "../src/lib/providers.ts";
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

const sonnet = model({
  id: "sonnet",
  provider: "claude-code",
  displayName: "Sonnet 5.5",
  agentAlias: "ClaudeCode",
  contextWindow: 200_000,
  supportsReasoning: true,
  defaultReasoning: "medium",
  supportedReasoningLevels: ["low", "medium", "high", "xhigh"],
});
const opus = model({
  id: "opus",
  provider: "anthropic",
  displayName: "Opus",
  agentAlias: "Claude",
  contextWindow: 1_000_000,
});
const gpt = model({
  id: "gpt-5",
  provider: "openai",
  displayName: "GPT-5",
  agentAlias: "GPT",
  contextWindow: 128_000,
});
const ghost = model({
  id: "gem",
  provider: "google",
  displayName: "Gemini",
  agentAlias: "Gemini",
  placeholder: true,
});
const MODELS = [sonnet, opus, gpt, ghost];

describe("composer queries", () => {
  test("@ opens at a word start only", () => {
    expect(activeMentionQuery("ask @Cl", 7)).toEqual({ start: 4, end: 7, query: "Cl" });
    expect(activeMentionQuery("ask @", 5)).toEqual({ start: 4, end: 5, query: "" });
    expect(activeMentionQuery("a@b", 3)).toBeNull();
    expect(activeMentionQuery("@x y", 4)).toBeNull();
    expect(activeMentionQuery("see @src/app", 12)?.query).toBe("src/app");
  });

  test("@ model query supports multi-word model + reasoning without reopening after accepted mention", () => {
    expect(activeMentionQueryForModels("@sonnet low", 11, MODELS, null)).toEqual({
      start: 0,
      end: 11,
      query: "sonnet low",
    });
    // Accepted `@GPT ` followed by normal prose does not reopen the picker
    expect(activeMentionQueryForModels("@GPT help me", 12, MODELS, null)).toBeNull();
    // Accepted `@ClaudeCode ` followed by tier word does not reopen unless activeAtStart matches
    expect(activeMentionQueryForModels("@ClaudeCode high", 16, MODELS, null)).toBeNull();
    expect(activeMentionQueryForModels("@ClaudeCode high", 16, MODELS, 0)).toEqual({
      start: 0,
      end: 16,
      query: "ClaudeCode high",
    });
  });

  test("$ opens after a space or an opening bracket", () => {
    expect(activeMacroQuery("$", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(activeMacroQuery("with $tun", 9)?.query).toBe("tun");
    expect(activeMacroQuery("($tune", 6)?.query).toBe("tune");
    expect(activeMacroQuery("cost $5", 7)).toBeNull();
    expect(activeMacroQuery("a$b", 3)).toBeNull();
  });

  test("/ opens only at the very start of the composer", () => {
    expect(activeSlashQuery("/", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(activeSlashQuery("/sch", 4)).toEqual({ start: 0, end: 4, query: "sch" });
    expect(activeSlashQuery("/ts-share", 9)).toEqual({ start: 0, end: 9, query: "ts-share" });
    expect(activeSlashQuery("hello /sch", 10)).toBeNull();
    expect(activeSlashQuery("/schedule now", 13)).toBeNull();
    expect(activeSlashQuery("", 0)).toBeNull();
  });

  test("stripSlashQuery removes /query and a single following space", () => {
    expect(stripSlashQuery("/sch remind me", 0, 4)).toEqual({ text: "remind me", cursor: 0 });
    expect(stripSlashQuery("/schedule", 0, 9)).toEqual({ text: "", cursor: 0 });
  });

  test("a chosen token replaces the query and leaves one space", () => {
    expect(insertToken("ask @cl", 4, 7, "@Claude")).toEqual({ text: "ask @Claude ", cursor: 12 });
    expect(insertToken("@cl fix it", 0, 3, "@Claude")).toEqual({ text: "@Claude fix it", cursor: 8 });
  });
});

describe("slash commands", () => {
  const sample = [
    { name: "ts-serve", description: "Serve teacode on your tailnet", ownerOnly: true },
    { name: "ts-share", description: "Share this session with an invite link", ownerOnly: true },
    { name: "devices", description: "Manage paired devices", ownerOnly: true },
    { name: "approvals", description: "Ask before agents run tools", ownerOnly: true },
    { name: "schedule", description: "Schedule the current draft for later", ownerOnly: false, requiresChat: true },
  ];

  test("owner sees all, guest sees non-owner chat commands only, viewer sees none", () => {
    expect(filterSlashCommands("", true, true, sample).map((c) => c.name)).toEqual([
      "ts-serve",
      "ts-share",
      "devices",
      "approvals",
      "schedule",
    ]);
    expect(filterSlashCommands("", false, true, sample).map((c) => c.name)).toEqual(["schedule"]);
    expect(filterSlashCommands("", false, false, sample)).toEqual([]);
  });

  test("prefix matches sort ahead of substring and description matches", () => {
    // "ts" prefix-matches ts-serve and ts-share, and description-matches approvals ("agents")
    expect(filterSlashCommands("ts", true, true, sample).map((c) => c.name)).toEqual([
      "ts-serve",
      "ts-share",
      "approvals",
    ]);
    expect(filterSlashCommands("tools", true, true, sample).map((c) => c.name)).toEqual(["approvals"]);
    expect(filterSlashCommands("unknown", true, true, sample)).toEqual([]);
  });

  test("the PWA's own list matches the desktop's (commands.rs), /clear last", () => {
    const names = filterSlashCommands("", true, true).map((c) => c.name);
    expect(names).toEqual(["devices", "mcp", "approvals", "discord", "schedule", "compact", "clear"]);
    const clear = SLASH_COMMANDS.find((c) => c.name === "clear")!;
    expect(clear).toMatchObject({
      hint: "[keep]",
      description: "Start the conversation fresh; keep leaves the transcript visible",
      action: "clear",
      ownerOnly: false,
      requiresDrive: true,
    });
    expect(filterSlashCommands("cle", true, true).map((c) => c.name)).toEqual(["clear"]);
    // Drivers only, as /compact.
    expect(filterSlashCommands("clear", false, true, SLASH_COMMANDS, true).map((c) => c.name)).toEqual(["clear"]);
    expect(filterSlashCommands("clear", false, true, SLASH_COMMANDS, false)).toEqual([]);
  });
});

describe("slash command card, click inserts, Enter runs", () => {
  const cmd = (name: string) => SLASH_COMMANDS.find((c) => c.name === name)!;

  test("parses a command and its arguments", () => {
    const clear = parseSlashInput("/clear keep")!;
    expect(clear.command.name).toBe("clear");
    expect([clear.args, clear.valid]).toEqual(["keep", true]);
    expect(parseSlashInput("/CLEAR --Keep")).toMatchObject({ args: "--Keep", valid: true });
    // An argument it doesn't take: still its command (the card says so), but not runnable.
    expect(parseSlashInput("/clear the cache")).toMatchObject({ args: "the cache", valid: false });
    expect(parseSlashInput("/devices now")).toMatchObject({ valid: false });
    // Free text is the instructions.
    expect(parseSlashInput("/compact focus on the API design ")).toMatchObject({ args: "focus on the API design", valid: true });
    expect(parseSlashInput("/compact\nkeep the TODOs")?.args).toBe("keep the TODOs");
    // Not a command: a longer word, a word mid-message, an unknown one, a bare slash.
    expect(parseSlashInput("/clearing")).toBeNull();
    expect(parseSlashInput("please /compact")).toBeNull();
    expect(parseSlashInput("/foo")).toBeNull();
    expect(parseSlashInput("/")).toBeNull();
    expect(parseSlashInput("")).toBeNull();
  });

  test("only commands that act on the session wait for Enter", () => {
    expect(SLASH_COMMANDS.filter((c) => c.runsOnSend).map((c) => c.name)).toEqual(["compact", "clear"]);
    expect(SLASH_COMMANDS.filter((c) => !c.runsOnSend).map((c) => c.name)).toEqual(["devices", "mcp", "approvals", "discord", "schedule"]);
  });

  test("every command has its card text, and a hint goes with the argument it takes", () => {
    for (const c of SLASH_COMMANDS) {
      expect(commandInfo(c).length).toBeGreaterThan(0);
      expect(Boolean(c.hint)).toBe(c.args !== undefined);
    }
    expect(commandInfo(cmd("clear"))).toBe(
      "Start the conversation fresh: the transcript is archived (Undo is available). keep: clear the model's context but leave the transcript.",
    );
    // The menu keeps its short line.
    expect(cmd("clear").description).toBe("Start the conversation fresh; keep leaves the transcript visible");
  });

  test("picking a session command types it out; the rest run at once", () => {
    // `/cl` + pick: `/clear ` with the caret after it, nothing run.
    expect(pickedSlashEdit("/cl", 0, 3, cmd("clear"))).toEqual({ text: "/clear ", cursor: 7, typedOut: true });
    // A typed argument after the query stays, with no double space.
    expect(pickedSlashEdit("/cl keep", 0, 3, cmd("clear"))).toEqual({ text: "/clear keep", cursor: 7, typedOut: true });
    expect(pickedSlashEdit("/comp", 0, 5, cmd("compact")).text).toBe("/compact ");
    // A sheet command: the `/query` just goes, and it runs.
    expect(pickedSlashEdit("/dev", 0, 4, cmd("devices"))).toEqual({ text: "", cursor: 0, typedOut: false });
  });

  test("Enter runs a typed-out command, with its arguments", () => {
    const typed = pickedSlashEdit("/cl", 0, 3, cmd("clear")).text;
    const run = runnableSlash(typed, true, true, true);
    expect(run?.command.action).toBe("clear");
    expect(runnableSlash("/clear keep", true, true, true)?.args).toBe("keep");
    expect(runnableSlash("/compact keep the API", true, true, true)?.args).toBe("keep the API");
    // An unknown /foo, a bad argument, or a command the principal can't use is sent as text.
    expect(runnableSlash("/foo", true, true, true)).toBeNull();
    expect(runnableSlash("/clear the cache", true, true, true)).toBeNull();
    expect(runnableSlash("/clear", false, true, false)).toBeNull();
    expect(runnableSlash("/devices", false, true, true)).toBeNull();
    expect(runnableSlash("/clear", false, true, true)?.command.name).toBe("clear");
  });

  test("Enter in the open menu runs a session command typed in full, but completes a partial one", () => {
    expect(enterRunsTypedSlash("/clear", cmd("clear"))).toBe(true);
    expect(enterRunsTypedSlash("/Compact", cmd("compact"))).toBe(true);
    expect(enterRunsTypedSlash("/cl", cmd("clear"))).toBe(false);
    expect(enterRunsTypedSlash("/devices", cmd("devices"))).toBe(false);
  });
});

describe("reasoning picker entries", () => {
  test("matches reasoning tier tokens", () => {
    expect(matchReasoningToken("med", false)).toEqual(["medium"]);
    expect(matchReasoningToken("max", false)).toEqual(["xhigh"]);
    expect(matchReasoningToken("h", true)).toEqual(["high"]);
    expect(matchReasoningToken("h", false)).toEqual([]);
  });

  test("expands matching models into effort sub-rows on model query", () => {
    const entries = searchPickerEntries(MODELS, "sonnet", true);
    expect(entries.map((e) => [e.model.id, e.reasoning])).toEqual([
      ["sonnet", null],
      ["sonnet", "low"],
      ["sonnet", "medium"],
      ["sonnet", "high"],
      ["sonnet", "xhigh"],
    ]);
  });

  test("filters directly to matching effort tier on model + tier query", () => {
    const entries = searchPickerEntries(MODELS, "sonnet high", true);
    expect(entries.map((e) => [e.model.id, e.reasoning])).toEqual([["sonnet", "high"]]);
  });

  test("empty query returns one base row per usable model", () => {
    const entries = searchPickerEntries(MODELS, "", true);
    expect(entries.map((e) => [e.model.id, e.reasoning])).toEqual([
      ["sonnet", null],
      ["opus", null],
      ["gpt-5", null],
    ]);
  });
});

describe("providers & formatting", () => {
  test("groups usable models by provider preserving order", () => {
    const sonnet2 = model({ id: "haiku", provider: "claude-code", displayName: "Haiku", agentAlias: "ClaudeCode" });
    const groups = groupModelsByProvider([sonnet, gpt, sonnet2, ghost]);
    expect(groups.map((g) => [g.provider, g.items.map((m) => m.id)])).toEqual([
      ["claude-code", ["sonnet", "haiku"]],
      ["openai", ["gpt-5"]],
    ]);
  });

  test("formats context windows like desktop format_tokens", () => {
    expect(formatContextWindow(200_000)).toBe("200K");
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(1_500_000)).toBe("1.5M");
    expect(formatContextWindow(512)).toBe("512");
  });

  test("resolves provider labels, logos, and brand keys", () => {
    expect(providerLabel("claude-code")).toBe("Claude Code");
    expect(providerLabel("openai")).toBe("OpenAI");
    expect(providerLabel("custom")).toBe("Custom");
    expect(providerLogoUrl("claude-code")).toBe("/providers/claude.svg");
    expect(providerLogoUrl("agy")).toBe("/providers/antigravity.svg");
    expect(providerLogoUrl("unknown-vendor")).toBeNull();
    // An endpoint named after its maker.
    expect(providerLogoUrl("remote:dev-1:mistral-nano")).toBe("/providers/mistral.svg");
    expect(providerBrandKey("claude-code")).toBe("claude");
    expect(providerBrandKey("unknown-vendor")).toBe("default");
  });
});

describe("mentions", () => {
  test("models search like the desktop picker and skip placeholders", () => {
    expect(searchModels(MODELS, "").map((m) => m.id)).toEqual(["sonnet", "opus", "gpt-5"]);
    expect(searchModels(MODELS, "opu").map((m) => m.id)).toEqual(["opus"]);
    expect(searchModels(MODELS, "gem")).toEqual([]);
  });

  test("each @alias becomes one mention with its picked model and effort", () => {
    const overrides = {
      claudecode: mentionFor(sonnet, "high"),
      "claudecode #2": mentionFor(sonnet, "low"),
    };
    expect(mentionsFromText("@ClaudeCode and @ClaudeCode #2 then @GPT", MODELS, overrides)).toEqual([
      { agent: "ClaudeCode", provider: "claude-code", model: "sonnet", reasoning: "high" },
      { agent: "ClaudeCode", provider: "claude-code", model: "sonnet", reasoning: "low" },
      { agent: "GPT", provider: "openai", model: "gpt-5" },
    ]);
    expect(nextMentionLabel("@ClaudeCode hi @so", 15, 18, MODELS, "ClaudeCode")).toBe("ClaudeCode #2");
    expect(mentionsFromText("mail me@Claude", MODELS, {})).toEqual([]);
    expect(mentionsFromText("@Claudette hi", MODELS, {})).toEqual([]);
  });

  test("only the mentions a message starts with pick the responder", () => {
    const names = (text: string) => leadingMentionTokens(text, ["ClaudeCode", "GPT"]).map((t) => t.alias);
    expect(names("@ClaudeCode explain")).toEqual(["ClaudeCode"]);
    expect(names("  @GPT, @ClaudeCode #2: compare")).toEqual(["GPT", "ClaudeCode #2"]);
    expect(names("@GPT@ClaudeCode hi")).toEqual([]);
    // Anything before it, even one word, makes a mention mid-message.
    expect(names("ask @ClaudeCode about this")).toEqual([]);
    expect(names("@GPT and then @ClaudeCode")).toEqual(["GPT"]);
    expect(names("@Claudette hi")).toEqual([]);

    const lead = (text: string) => leadingMentionsFromText(text, MODELS, {}).map((m) => m.agent);
    expect(lead("have a chat with @ClaudeCode")).toEqual([]);
    expect(lead("@GPT have a chat with @ClaudeCode")).toEqual(["GPT"]);
    expect(lead("@ClaudeCode @GPT go")).toEqual(["ClaudeCode", "GPT"]);
    // Typing the mention mid-message still counts as a mention for sending (it is named, not addressed).
    expect(mentionsFromText("have a chat with @ClaudeCode", MODELS, {}).map((m) => m.agent)).toEqual(["ClaudeCode"]);
  });

  test("aliases with a space match whole", () => {
    const researcher = model({ id: "r", provider: "google", displayName: "R", agentAlias: "Gemini Researcher" });
    const gemini = model({ id: "g", provider: "google", displayName: "G", agentAlias: "Gemini" });
    const list = [gemini, researcher];
    expect(mentionsFromText("ask @Gemini Researcher now", list, {}).map((m) => m.model)).toEqual(["r"]);
    expect(mentionsFromText("ask @Gemini now", list, {}).map((m) => m.model)).toEqual(["g"]);
  });

  test("reasoning is sent only for models that reason, and clamped", () => {
    const limited = model({
      ...sonnet,
      supportedReasoningLevels: ["low", "medium", "high"],
    });
    expect(mentionFor(limited)).toEqual({
      agent: "ClaudeCode",
      provider: "claude-code",
      model: "sonnet",
      reasoning: "medium",
    });
    expect(clampReasoning(limited, "xhigh")).toBe("medium");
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

describe("one row per agent per device", () => {
  const coi = { id: "dev-coi", name: "coi-sim" };
  const sonnet = model({ id: "sonnet", provider: "anthropic", agentAlias: "Claude" });
  const ccDefault = model({ id: "default", provider: "claude-code", transport: "claude-code", agentAlias: "ClaudeCode" });
  const ccOpus = model({ id: "opus", provider: "claude-code", transport: "claude-code", agentAlias: "ClaudeCode" });
  const ocA = model({ id: "a/big", provider: "remote:dev-coi:opencode", transport: "remote", agentAlias: "OpenCode@coi", device: coi, runsOn: "remote-session" });
  const ocB = model({ id: "default", provider: "remote:dev-coi:opencode", transport: "remote", agentAlias: "OpenCode@coi", device: coi, runsOn: "remote-session" });
  const qwen = model({ id: "qwen", provider: "remote:dev-coi:ollama", transport: "remote", agentAlias: "Qwen", device: coi, runsOn: "remote-stream" });
  const lone = model({ id: "x", provider: "remote:dev-coi:codex-app-server", transport: "remote", agentAlias: "Codex", device: coi, runsOn: "remote-session" });
  const all = [sonnet, ccDefault, qwen, ocA, ccOpus, ocB, lone];

  test("vendor agents are agents, API models are not", () => {
    expect(isAgentModel(ccOpus)).toBe(true);
    expect(isAgentModel(ocA)).toBe(true);
    expect(isAgentModel(qwen)).toBe(false);
    expect(isAgentModel(sonnet)).toBe(false);
  });

  test("labels name the device for linked agents only", () => {
    expect(agentGroupLabel(ocA)).toBe("OpenCode · coi-sim");
    expect(agentGroupLabel(ccOpus)).toBe("Claude Code");
  });

  test("the default model answers for the agent", () => {
    expect(agentDefaultModel([ocA, ocB])).toBe(ocB);
    expect(agentDefaultModel([ccOpus])).toBe(ccOpus);
  });

  test("groups fold where their first member was; a lone agent model stays a row", () => {
    const rows = groupAgentRows(all, (m) => m, () => undefined);
    expect(rows.map((r) => (r.kind === "group" ? `group:${r.group.label}:${r.group.models.length}` : r.item.id))).toEqual([
      "sonnet",
      "group:Claude Code:2",
      "qwen",
      "group:OpenCode · coi-sim:2",
      "x",
    ]);
  });

  test("an open group lists its members beneath it", () => {
    const rows = groupAgentRows(all, (m) => m, (k) => k === "dev-coi|remote:dev-coi:opencode");
    const ids = rows.map((r) => (r.kind === "group" ? "group" : `${r.item.id}${r.child ? "*" : ""}`));
    expect(ids).toEqual(["sonnet", "group", "qwen", "group", "a/big*", "default*", "x"]);
  });

  test("a search with one group opens it, unless it was closed by hand", () => {
    const only = [ccDefault, ccOpus, sonnet];
    expect(groupAgentRows(only, (m) => m, () => undefined, true).filter((r) => r.kind === "item" && r.child)).toHaveLength(2);
    expect(groupAgentRows(only, (m) => m, () => false, true).filter((r) => r.kind === "item" && r.child)).toHaveLength(0);
    expect(groupAgentRows(all, (m) => m, () => undefined, true).some((r) => r.kind === "item" && r.child)).toBe(false);
  });
});

describe("defaultModel", () => {
  test("the owner's default model, else the first usable one", () => {
    const ollama = model({ id: "llama", provider: "ollama", displayName: "Llama" });
    const placeholder = model({ id: "x", provider: "setup", placeholder: true, isDefault: true });
    expect(defaultModel([ollama, sonnet, opus])?.id).toBe("llama");
    expect(defaultModel([ollama, { ...sonnet, isDefault: true }, opus])?.id).toBe("sonnet");
    // A setup placeholder can't answer, marked or not.
    expect(defaultModel([placeholder, ollama])?.id).toBe("llama");
    expect(defaultModel([])).toBeUndefined();
  });
});
