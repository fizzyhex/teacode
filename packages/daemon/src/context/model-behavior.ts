import type { AgentRole, ModelBehaviorKey, ModelInfo, ModelTransport } from "@teacode/protocol";
import { NATIVE_MEMORY_LINE } from "../memory/memory-text.ts";
import { OPTIONAL_PROSE } from "./prose.ts";
import {
  AGY_STATIC_SYSTEM_PROMPT,
  agyDiscordSystemPrompt,
  LICENSING_SYSTEM_PROMPT,
  MAGIC_IMAGES_PROMPT_LINE,
  withMemoryText,
} from "./system-prompt.ts";

/**
 * Per-model behaviour settings (`models.setBehavior`, owner only; kept in
 * settings.json `modelBehaviors` like nicknames). Stock mode is on by default
 * for every model that offers it; prose is off by default:
 *
 * - **Stock mode**: teacode becomes an interface to a vendor agent. The agent
 *   keeps its own system prompt and tools, and teacode appends only what that
 *   agent has no equivalent for (the capability map below). Meaningless for a
 *   raw API model, which has no stock prompt or tools of its own, so it is
 *   offered only for vendor agents.
 * - **Prose**: OPTIONAL_PROSE appended after the static system prompt (or after
 *   what teacode appends to a vendor agent's own, stock mode or not).
 *
 * Prompt caches: every prompt built here is a pure function of the model's
 * settings, so it is byte-stable from turn to turn; with both settings off it
 * is byte-for-byte the prompt teacode always sent. API models pick a change up
 * on their next step (their system prompt is rebuilt from the settings each
 * call); vendor agents fix their instructions when their own session starts
 * (Claude Code's `--append-system-prompt`, Codex's `developerInstructions`,
 * ACP's first prompt, Antigravity's agent), so a change reaches them in a new
 * chat. Claude Code alone restarts its process (resuming the same conversation)
 * so a change applies from the next turn.
 */

/** What teacode adds to an agent: a `tc` tool, or the prompt section that teaches one. */
export type TeacodeFeature =
  /** `tc read` / `tc edit` / `tc write`: file tools. */
  | "read"
  | "edit"
  | "write"
  /** How attached and offloaded images reach the agent, and `tc read`'s limits. */
  | "images"
  /** `tc skill` and the skill index note. */
  | "skill"
  /** `tc memory`, its prompt section and the index note (gated by memoryEnabledFor, which consults `teacodeKeeps(model, "memory")`). */
  | "memory"
  /** `tc ask`: question cards. */
  | "ask"
  /** `tc notify`: wake the agent from a background job. */
  | "notify"
  /** `tc user_send`: show a message to the user. */
  | "user_send"
  /** `tc delegate` / `tc switch`: subagents in their own tab, on any model; handing the chat over. */
  | "delegate"
  /** `tc browser`: browser tabs the user watches. */
  | "browser"
  /** `tc tab`: the user's workspace tabs. */
  | "tab"
  /** `tc mcp` / the teacode MCP server: the MCP servers the user turned on in /mcp. */
  | "mcp"
  /** Embedding images and visual cards in a reply. */
  | "visuals";

/** What a vendor agent brings of its own. */
export type NativeCapability =
  /** Reads, writes and edits files. */
  | "files"
  | "shell"
  | "webSearch"
  | "webFetch"
  /** Memory that outlasts a session. */
  | "memory"
  /** A question tool teacode shows as its own question card (the same as `tc ask`). */
  | "question"
  | "subagents"
  /** Finds and loads SKILL.md skills itself. */
  | "skills"
  /** Runs commands in the background and is told when they end. */
  | "background"
  | "todo";

/**
 * Which native capability makes a teacode feature redundant. Null: teacode
 * keeps it whatever the agent has, because it is part of teacode's own UI and
 * no vendor tool can stand in for it: replies and question cards the user sees
 * in the chat, subagents in their own tabs on any model (and `tc switch`),
 * browser tabs the user watches beside the chat, the workspace tabs, the MCP
 * servers the user turned on in teacode, and visuals that render inline.
 */
export const REPLACED_BY: Readonly<Record<TeacodeFeature, NativeCapability | null>> = {
  read: "files",
  edit: "files",
  write: "files",
  images: "files",
  skill: "skills",
  memory: "memory",
  ask: "question",
  notify: "background",
  user_send: null,
  delegate: null,
  browser: null,
  tab: null,
  mcp: null,
  visuals: null,
};

/**
 * What each vendor agent provides natively, by provider id (see
 * providers/catalog.ts). Conservative: a capability is listed only where the
 * vendor documents it (and, for `question`, where teacode shows the vendor's
 * question tool as a question card). An ACP agent not listed gets
 * DEFAULT_NATIVE: every coding agent reads, writes and edits files and runs
 * commands.
 *
 * | provider    | files shell search fetch memory question subagents skills background todo |
 * |-------------|---------------------------------------------------------------------------|
 * | claude-code |   x     x     x      x     x       x        x        x        x        x  |
 * | codex       |   x     x     x                                      x                 x  |
 * | gemini      |   x     x     x      x     x                         x                 x  |
 * | agy         |   x     x     x      x                      x                            |
 * | other ACP   |   x     x                                                                |
 *
 * So in stock mode teacode drops, on top of its file tools (which no vendor
 * agent gets anyway): for Claude Code `tc ask`, `tc notify`, `tc skill` and
 * the skill index, memory, and the images note; for Codex and Gemini CLI
 * `tc skill`, the skill index and the images note (and memory for Gemini); for Antigravity its
 * own `teacode` agent (read_file only plus teacode's full prompt) in favour of
 * Antigravity's default agent. Every agent keeps `tc user_send`, `tc ask`
 * (unless bridged), `tc delegate` / `tc switch`, `tc browser`, `tc tab`, the
 * MCP servers and the visuals note.
 *
 * Sources (vendor docs, late 2026):
 * - Claude Code (code.claude.com/docs/en/tools-reference, /memory): Read,
 *   Write, Edit, Bash with background runs and Monitor, WebSearch, WebFetch,
 *   auto memory and CLAUDE.md, AskUserQuestion (shown as teacode's question
 *   card, see claude-code.ts), Agent subagents, Skill, tasks/TodoWrite. Its
 *   Chrome integration needs `--chrome`, which teacode doesn't pass.
 * - Codex (openai/codex core tool handlers, config reference): shell,
 *   apply_patch, view_image, update_plan, web_search (on, cached, by default),
 *   skills. Memories and multi-agent are opt-in features, so not counted; its
 *   request_user_input isn't shown as a card (codex.ts), so `tc ask` stays.
 * - Gemini CLI (google-gemini/gemini-cli docs/tools): read_file, write_file,
 *   replace, run_shell_command, google_web_search, web_fetch, memory in
 *   GEMINI.md / MEMORY.md, activate_skill, write_todos. Its ask_user isn't
 *   bridged over ACP, so `tc ask` stays.
 * - Antigravity (antigravity.google/docs/sdk/tools): view_file, create_file,
 *   edit_file, run_command, search_web, read_url_content, invoke_subagent.
 * - Other ACP agents: only what every coding agent has, until checked.
 */
export const NATIVE_CAPABILITIES: Readonly<Record<string, readonly NativeCapability[]>> = {
  "claude-code": ["files", "shell", "webSearch", "webFetch", "memory", "question", "subagents", "skills", "background", "todo"],
  codex: ["files", "shell", "webSearch", "skills", "todo"],
  gemini: ["files", "shell", "webSearch", "webFetch", "memory", "skills", "todo"],
  agy: ["files", "shell", "webSearch", "webFetch", "subagents"],
};

export const DEFAULT_NATIVE: readonly NativeCapability[] = ["files", "shell"];

/** Transports where the model is a vendor agent with its own system prompt and tools. */
export function hasStockPrompt(transport: ModelTransport): boolean {
  return transport === "claude-code" || transport === "codex-app-server" || transport === "acp" || transport === "agy-acp";
}

/** What `provider` brings of its own. */
export function nativeCapabilities(provider: string): readonly NativeCapability[] {
  return NATIVE_CAPABILITIES[provider] ?? DEFAULT_NATIVE;
}

/**
 * Which behaviour settings apply to `model` (what its profile offers):
 * stock mode only for vendor agents, prose for any model teacode builds the
 * prompt of here. None for the synthetic researcher and licensing rows, nor
 * for a vendor agent on a linked device (that device's settings apply there).
 */
export function behaviorsFor(model: Pick<ModelInfo, "transport" | "role" | "runsOn">): ModelBehaviorKey[] {
  if (model.role === "researcher" || model.role === "licensing") return [];
  if (model.transport === "remote") return model.runsOn === "remote-stream" ? ["prose"] : [];
  return hasStockPrompt(model.transport) ? ["stock", "prose"] : ["prose"];
}

type BehaviorModel = Pick<ModelInfo, "provider" | "transport" | "stock" | "prose">;

/** Whether `model` runs in stock mode now (on, and meaningful for it). */
export function inStockMode(model: BehaviorModel): boolean {
  return model.stock === true && hasStockPrompt(model.transport);
}

/**
 * Whether teacode adds `feature` for `model`: always, except in stock mode
 * when the agent has its own equivalent. The predicate other prompt sections
 * and tools plug into (e.g. memory: `teacodeKeeps(model, "memory")`).
 */
export function teacodeKeeps(model: BehaviorModel, feature: TeacodeFeature): boolean {
  if (!inStockMode(model)) return true;
  const by = REPLACED_BY[feature];
  return by === null || !nativeCapabilities(model.provider).includes(by);
}

/** The teacode features stock mode leaves out for `model` (empty when it is off). */
export function stockDrops(model: BehaviorModel): Set<TeacodeFeature> {
  const all = Object.keys(REPLACED_BY) as TeacodeFeature[];
  return new Set(all.filter((f) => !teacodeKeeps(model, f)));
}

/** What varies a vendor agent's instructions besides its stock mode and prose. */
export interface InstructionOptions {
  /** teacode's memory is on for this agent (memoryEnabledFor): its line goes in the `tc` list. */
  memory?: boolean;
  /** Magic images (`![caption](✨words)`) are enabled on this device. */
  magicImages?: boolean;
}

/**
 * What teacode appends to a vendor agent's own system prompt: only the
 * features not in `drop`, plus the memory line when `opts.memory` (and stock
 * mode hasn't dropped memory). With nothing dropped and memory off this is
 * NATIVE_AGENT_INSTRUCTIONS exactly (a test pins the bytes), so caches made
 * before stock mode existed stay warm.
 */
export function nativeAgentInstructions(drop: ReadonlySet<TeacodeFeature> = new Set(), opts: InstructionOptions = {}): string {
  const has = (f: TeacodeFeature) => !drop.has(f);
  const tools: string[] = [];
  if (has("browser")) tools.push("- `tc browser <subcommand>`: open and drive a visible browser tab (`tc browser --help`)");
  if (has("tab")) tools.push("- `tc tab <list|focus|close>`: manage the user's workspace tabs");
  if (has("delegate")) tools.push("- `tc delegate [--model <id>] [prompt]`: run a subagent in its own tab");
  if (has("user_send") && has("notify")) {
    tools.push("- `tc user_send <message>` / `tc notify <message>`: message the user, or wake yourself from a background job");
  } else if (has("user_send")) {
    tools.push("- `tc user_send <message>`: message the user");
  } else if (has("notify")) {
    tools.push("- `tc notify <message>`: wake yourself from a background job");
  }
  if (has("ask")) {
    tools.push(
      "- `tc ask '<json>'`: ask the user multiple-choice questions in a card and wait for the answers (`tc ask --help`). Use it instead of any built-in question tool",
    );
  }
  if (has("skill")) tools.push("- `tc skill <name|list>`: load one of the user's skills");
  if (opts.memory === true && has("memory")) tools.push(NATIVE_MEMORY_LINE);
  const lines = ["You are running inside TeaCode, a desktop chat client that renders your replies as Markdown."];
  if (tools.length > 0) {
    lines.push(
      "Keep using your own tools for files, search and shell work. TeaCode adds a `teacode` MCP server whose `bash` tool has the `tc` CLI on PATH for things only TeaCode can do:",
      ...tools,
    );
  }
  if (has("images")) {
    lines.push(
      "Images the user attaches are included in their message as images; look at them there. `tc read` reads text and images only: for any other file type (PDF, audio, video and so on), use your own file-reading tool.",
    );
  }
  if (has("visuals")) {
    lines.push("When you create something visual (an SVG, chart or screenshot), embed it in your reply with Markdown image syntax and an absolute path so it renders inline.");
  }
  if (opts.magicImages === true) {
    lines.push(MAGIC_IMAGES_PROMPT_LINE);
  }
  return lines.join("\n");
}

/** Whether `role` gets the model's prose (the main agent and its ordinary subagents, not researcher or licensing checks). */
function takesProse(role: AgentRole | undefined): boolean {
  return !role || role === "default";
}

/** `prompt` with the optional prose after it, when `model` has it on and `role` takes it. */
export function withProse(prompt: string, model: Pick<ModelInfo, "prose">, role?: AgentRole): string {
  if (model.prose !== true || !takesProse(role)) return prompt;
  return `${prompt}${prompt.endsWith("\n") ? "" : "\n"}\n${OPTIONAL_PROSE}`;
}

/**
 * What a vendor agent (Claude Code, Codex, ACP agents, Antigravity in stock
 * mode) gets appended to its own system prompt for `role`. Ordered for the
 * prompt cache: the fixed teacode lines, the memory line among them when
 * `opts.memory` (pass memoryEnabledFor's answer), and the prose last.
 */
export function vendorInstructions(model: BehaviorModel, role?: AgentRole, opts: InstructionOptions = {}): string {
  if (role === "licensing") return LICENSING_SYSTEM_PROMPT;
  return withProse(nativeAgentInstructions(stockDrops(model), opts), model, role);
}

/**
 * `prompt` (a static system prompt for teacode's own loop or its Antigravity
 * agent) with the memory section after it, when memory is on for the agent.
 */
export function withMemorySection(prompt: string, memory: boolean | undefined): string {
  return withMemoryText(prompt, memory);
}

/**
 * The system prompt of teacode's own `teacode` agent for Antigravity (outside
 * stock mode): the static prompt, the memory section when memory is on, the
 * prose last. Each combination is its own agent (see agy-acp.ts), so each
 * agent.md stays byte-stable. A Discord main chat's agent (`discord`) opens as
 * teapilot and ends with the Discord section, which stands in for the prose.
 */
export function agyAgentPrompt(prose: boolean, memory = false, discord = false): string {
  if (discord) return agyDiscordSystemPrompt(memory);
  return withProse(withMemorySection(AGY_STATIC_SYSTEM_PROMPT, memory), { prose });
}
