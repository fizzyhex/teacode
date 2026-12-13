// What a teapilot turn was answering, rebuilt from the session log the way the
// engine builds a model request (context/prompt-builder.ts buildMessagesFromLog,
// with the main chat's system prompt): the log up to the turn's final reply,
// so the prompt holds the earlier conversation (user messages as the agent saw
// them, notes included), and this turn's own tool calls and results before its
// final text. That final text is the pair's `rejected`.
//
// Where it can't be exact the record says so (`approximate`, with notes):
//  - vendor agents (Claude Code, Codex, ACP, AGY) keep their own context and
//    instructions; teacode's log is what it saw of them;
//  - the engine doesn't record a turn's system prompt: it is the one this
//    daemon builds now, which is the turn's own only if the turn ran since it
//    started (the prompt and the embedded writing guide are fixed per process);
//  - pictures (attached, or from tools) are left out of the text.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FineTuneContext, FineTuneMessage, FineTuneTool } from "@teacode/protocol";
import { buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";
import { AGY_DISCORD_SYSTEM_PROMPT, AGY_STATIC_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { vendorInstructionsFor } from "../models/native/common.ts";
import { isNativeAgentTransport } from "../models/registry.ts";
import type { CanonicalMessage, ToolDefinition } from "../models/types.ts";
import type { SessionEngine } from "../engine/session-engine.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";
import { getSessionChatDir } from "../storage/paths.ts";

/** When this daemon process started: a turn since then ran with the system prompt it builds now. */
export const DAEMON_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);

export type TurnAnswer =
  | { kind: "running" }
  | { kind: "missing" }
  | { kind: "no-text" }
  | {
      kind: "ok";
      /** The model's final text for the turn, as it wrote it. */
      text: string;
      thinking: string | null;
      sectionId: string | null;
      /** Its index in the log: the prompt is everything before it. */
      index: number;
      entries: SessionLogEntry[];
      turn: Extract<SessionLogEntry, { type: "turn" }>;
      /** `provider/id` */
      model: string;
    };

/** The turn's final reply in the main log, or why there is none (still running, gone, no text of its own). */
export async function findTurnAnswer(engine: SessionEngine, sessionId: string, turnId: string): Promise<TurnAnswer> {
  const meta = await engine.store.loadMeta(sessionId).catch(() => null);
  if (!meta) return { kind: "missing" };
  if (meta.inFlightTurnId === turnId) return { kind: "running" };
  const entries = await engine.store.readLog(sessionId);
  const end = entries.findIndex((e) => e.type === "turn" && e.turnId === turnId);
  // The turn's own entry comes when it ends.
  if (end < 0) return meta.inFlightTurnId ? { kind: "running" } : { kind: "missing" };
  let start = 0;
  for (let i = end - 1; i >= 0; i--) {
    if (entries[i]!.type === "turn") {
      start = i + 1;
      break;
    }
  }
  for (let i = end - 1; i >= start; i--) {
    const e = entries[i]!;
    if (e.type !== "assistant" || !e.text.trim()) continue;
    const turn = entries[end] as Extract<SessionLogEntry, { type: "turn" }>;
    return {
      kind: "ok",
      text: await lastReplyText(engine, sessionId, e),
      thinking: e.thinking?.trim() ? e.thinking : null,
      sectionId: e.sectionId ?? null,
      index: i,
      entries,
      turn,
      model: turn.model ?? e.model,
    };
  }
  return { kind: "no-text" };
}

/**
 * The step's final text: a vendor agent's step can say something, run tools,
 * then say more (`sectionIds`); its answer is the last of those, as Discord
 * posted it. The log's `text` joins them all.
 */
async function lastReplyText(engine: SessionEngine, sessionId: string, e: Extract<SessionLogEntry, { type: "assistant" }>): Promise<string> {
  if (!e.sectionIds || e.sectionIds.length < 2 || !e.sectionId) return e.text;
  const file = join(getSessionChatDir(engine.store.paths, sessionId), `${e.sectionId}.md`);
  const text = await readFile(file, "utf8").catch(() => null);
  return text?.trim() ? text : e.text;
}

export function toolsAsFunctions(defs: readonly ToolDefinition[]): FineTuneTool[] {
  return defs.map((d) => ({ type: "function", function: { name: d.name, description: d.description, parameters: d.parameters } }));
}

/** Canonical messages (the engine's request) as TRL conversational messages; `pictures` counts the images left out. */
export function toTrlMessages(systemPrompt: string, messages: readonly CanonicalMessage[]): { messages: FineTuneMessage[]; pictures: number } {
  const out: FineTuneMessage[] = [{ role: "system", content: systemPrompt }];
  let pictures = 0;
  for (const m of messages) {
    if (m.role === "user") {
      pictures += m.media?.length ?? 0;
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const calls = (m.toolCalls ?? []).map((c) => ({ type: "function" as const, function: { name: c.name, arguments: c.arguments } }));
      out.push({
        role: "assistant",
        ...(m.content || calls.length === 0 ? { content: m.content } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
        ...(m.thinking?.trim() ? { thinking: m.thinking } : {}),
      });
    } else {
      pictures += m.media?.length ?? 0;
      out.push({ role: "tool", name: m.toolName, content: m.content });
    }
  }
  return { messages: out, pictures };
}

export interface TurnContext {
  prompt: FineTuneMessage[];
  tools: FineTuneTool[];
  context: FineTuneContext;
  notes: string[];
  provider: string;
  modelId: string;
  transport: string | null;
}

/** The prompt (system prompt, then the conversation up to the final text) and tools of an answered turn. */
export async function turnContext(
  engine: SessionEngine,
  sessionId: string,
  answer: Extract<TurnAnswer, { kind: "ok" }>,
  opts: { daemonStartedAt?: number } = {},
): Promise<TurnContext> {
  const meta = await engine.store.loadMeta(sessionId);
  const slash = answer.model.indexOf("/");
  const provider = slash > 0 ? answer.model.slice(0, slash) : answer.model;
  const modelId = slash > 0 ? answer.model.slice(slash + 1) : "";
  const model = engine.registry.findModel(provider, modelId);
  const transport = model?.transport ?? null;
  const notes: string[] = [];

  // As the engine builds the main chat's request (session-engine runTurn): only it writes for the surface.
  const surface = meta?.surface;
  const prose = surface === "discord" ? meta?.prose : undefined;
  const built = buildMessagesFromLog(answer.entries.slice(0, answer.index), "default", { surface, prose });
  let systemPrompt = built.systemPrompt;
  let tools = toolsAsFunctions(buildToolDefinitions());

  if (!model) notes.push(`${answer.model} is no longer in the model list: the prompt is the built-in loop's.`);
  if (transport && isNativeAgentTransport(transport)) {
    systemPrompt = vendorInstructionsFor({ role: "default", surface, ...(prose !== undefined ? { prose } : {}), ...(model ? { model } : {}) });
    tools = [];
    notes.push("A vendor agent keeps its own context and tools: the prompt is rebuilt from teacode's log of the turn.");
  } else if (transport === "agy-acp") {
    systemPrompt = surface === "discord" ? AGY_DISCORD_SYSTEM_PROMPT : AGY_STATIC_SYSTEM_PROMPT;
    tools = [];
    notes.push("Antigravity keeps its own context: the prompt is rebuilt from teacode's log of the turn.");
  }
  const started = Date.parse(answer.turn.startedAt);
  if (!(started >= (opts.daemonStartedAt ?? DAEMON_STARTED_AT))) {
    notes.push("The turn ran before this daemon started: its system prompt (and writing guide) is the one as of the rewrite.");
  }

  const { messages, pictures } = toTrlMessages(systemPrompt, built.messages);
  if (pictures > 0) notes.push(`${pictures} picture${pictures === 1 ? "" : "s"} left out of the prompt.`);
  // Tools the prompt calls that the offered set lacks (vendor agents' own): named, without their schemas.
  const known = new Set(tools.map((t) => t.function.name));
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.tool_calls ?? []) {
      if (known.has(c.function.name)) continue;
      known.add(c.function.name);
      tools = [...tools, { type: "function", function: { name: c.function.name, description: "", parameters: { type: "object", properties: {} } } }];
    }
  }
  return {
    prompt: messages,
    tools,
    context: notes.length ? "approximate" : "exact",
    notes,
    provider,
    modelId,
    transport,
  };
}
