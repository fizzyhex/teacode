// Models in commands: picking one from what the user typed or chose, the mention
// that sends to it (as the PWA's model chip does), and the session's current one.

import { pillLabel, type AdapterScales, type Mention, type ModelInfo, type ReasoningLevel } from "@teacode/protocol";
import { EFFORT_LEVELS } from "@teacode/protocol/command-catalog";
import type { SessionEngine } from "../../engine/session-engine.ts";
import { sessionAdapters } from "../../engine/adapters.ts";
import type { DiscordStore } from "../store.ts";
import { canRunSandboxed } from "../../sandbox/models.ts";

/**
 * Models that can take a turn and answer in a chat (no setup placeholders, no
 * researcher or licensing profiles). `sandboxed`: only those that can work in
 * a sandboxed session (no vendor agent whose tools would run outside it).
 */
export function chatModels(engine: SessionEngine, opts: { sandboxed?: boolean } = {}): ModelInfo[] {
  return engine.registry
    .list()
    .filter((m) => !m.placeholder && m.role !== "researcher" && m.role !== "licensing" && (!opts.sandboxed || canRunSandboxed(m)));
}

/** Whether the session runs sandboxed (no session: no). */
export async function sessionSandboxed(engine: SessionEngine, sessionId: string | null | undefined): Promise<boolean> {
  return sessionId ? engine.sandbox.isSandboxed(sessionId).catch(() => true) : false;
}

/**
 * A new session in the same place (`/session new`, `/personal`, a thread's "new
 * session") keeps the model `/session model` picked there: the choice belongs to
 * the conversation, not to one session. Not when the new session is sandboxed and
 * the model can't work there (it falls back to the default instead). The model's
 * adapters come along as they were set.
 */
export async function carryModel(engine: SessionEngine, store: DiscordStore, from: string | null | undefined, to: string): Promise<void> {
  const mention = from ? store.defaultMention(from) : null;
  if (!mention || from === to || store.defaultMention(to)) return;
  const model = engine.registry.resolveMention(mention)?.model;
  if (model && !canRunSandboxed(model) && (await sessionSandboxed(engine, to))) return;
  store.setDefaultMention(to, mention);
  if (!model?.adapters?.length) return;
  const scales = sessionAdapters((await engine.store.loadMeta(from!).catch(() => null))?.adapters, model);
  if (scales) await engine.setSessionAdapters(to, model, scales).catch(() => {});
}

/** The strengths offered for an adapter as it is typed; any other from 0 to 1 is taken too. */
export const ADAPTER_STEPS = [0, 0.25, 0.5, 0.75, 1] as const;

/**
 * What `/session model`'s `adapter` option asks for: "off", "on", a strength from 0 to 1, or
 * either after an adapter's name ("OpenUncensored 0.5"), for a model that has several. The rest
 * of the model's adapters stay as `now` has them. A string: what's wrong, for the user.
 */
export function parseAdapters(model: ModelInfo, now: AdapterScales | undefined, input: string): AdapterScales | string {
  const adapters = model.adapters ?? [];
  if (adapters.length === 0) return `${modelName(model)} has no adapter.`;
  const [, name = "", value = ""] = /^(.*?)\s*(\S+)$/.exec(input.trim()) ?? [];
  const scale = /^off$/i.test(value) ? 0 : /^on$/i.test(value) ? 1 : /^(\d+([.,]\d*)?|[.,]\d+)$/.test(value) ? Number(value.replace(",", ".")) : NaN;
  if (!(scale >= 0 && scale <= 1)) return "An adapter is off, or a strength from 0 to 1.";
  if (!name && scale === 0) return {};
  const q = name.toLowerCase();
  const picked = q ? adapters.filter((a) => a.label.toLowerCase() === q || a.name.toLowerCase() === q) : adapters;
  if (picked.length === 0) return `${modelName(model)} has no adapter called ${name}.`;
  if (picked.length > 1) return `Say which adapter: ${adapters.map((a) => a.label).join(", ")}.`;
  return { ...now, [picked[0]!.name]: scale };
}

/** An option value for a model: `provider/id`. */
export const modelKey = (m: Pick<ModelInfo, "provider" | "id">): string => `${m.provider}/${m.id}`;

export const modelName = (m: ModelInfo): string => pillLabel(m);

/**
 * The models friends may use: the owner's list (`settings.discord.guestModels`, in
 * order, minus models that are gone), else just the daemon's default model. The
 * first is the friends' default.
 */
export function guestModels(engine: SessionEngine, keys: readonly string[] | undefined): ModelInfo[] {
  // Friends' sessions always run sandboxed.
  const models = chatModels(engine, { sandboxed: true });
  const out: ModelInfo[] = [];
  for (const key of keys ?? []) {
    const m = models.find((x) => modelKey(x) === key);
    if (m && !out.includes(m)) out.push(m);
  }
  if (out.length > 0) return out;
  const fallback = engine.registry.resolveMention(undefined)?.model;
  return fallback && canRunSandboxed(fallback) ? [fallback] : [];
}

export const inModels = (models: readonly ModelInfo[], model: Pick<ModelInfo, "provider" | "id">): boolean =>
  models.some((m) => modelKey(m) === modelKey(model));

/** Why a friend can't use `model`; `agent`: told to the agent whose turn the friend prompted. */
export function notAllowedText(model: ModelInfo, allowed: readonly ModelInfo[], who: "guest" | "agent"): string {
  const list = allowed.map(modelName).join(", ");
  const base = `${modelName(model)} is not in the models the owner allows: ${list}.`;
  return who === "agent" ? `This turn was prompted on Discord by a friend; ${base}` : base;
}

/** The model an option names: its key, else its id, nickname, display name or alias. */
export function findModel(models: readonly ModelInfo[], input: string): ModelInfo | undefined {
  const q = input.trim().toLowerCase();
  if (!q) return undefined;
  return (
    models.find((m) => modelKey(m).toLowerCase() === q) ??
    models.find((m) => m.id.toLowerCase() === q) ??
    models.find((m) => m.nickname?.toLowerCase() === q) ??
    models.find((m) => m.displayName.toLowerCase() === q || pillLabel(m).toLowerCase() === q) ??
    models.find((m) => m.agentAlias.toLowerCase() === q)
  );
}

export function isEffort(v: string | undefined): v is ReasoningLevel {
  return v !== undefined && (EFFORT_LEVELS as readonly string[]).includes(v);
}

export function effortLevels(m: ModelInfo | undefined): ReasoningLevel[] {
  if (!m) return [...EFFORT_LEVELS];
  if (!m.supportsReasoning) return [];
  return m.supportedReasoningLevels?.length ? m.supportedReasoningLevels : [...EFFORT_LEVELS];
}

/** The mention that sends to `model` at `effort` (the PWA's `mentionFor`). */
export function mentionFor(model: ModelInfo, effort?: ReasoningLevel): Mention {
  if (!model.supportsReasoning) return { agent: model.agentAlias, provider: model.provider, model: model.id };
  const levels = effortLevels(model);
  const reasoning =
    effort && levels.includes(effort) ? effort : levels.includes(model.defaultReasoning) ? model.defaultReasoning : (levels[0] ?? model.defaultReasoning);
  return { agent: model.agentAlias, provider: model.provider, model: model.id, reasoning };
}

/**
 * Who answers the session's next message without a mention of its own: the
 * model `/session model` picked, else the session's agent, else the default.
 * Like the PWA's chip: its pick, else the session's agent, else the default model.
 */
export async function currentModel(
  engine: SessionEngine,
  store: DiscordStore,
  sessionId: string | null,
): Promise<{ model: ModelInfo; reasoning: ReasoningLevel } | null> {
  const picked = sessionId ? store.defaultMention(sessionId) : null;
  if (picked) {
    const r = engine.registry.resolveMention(picked);
    if (r) return r;
  }
  const meta = sessionId ? await engine.store.loadMeta(sessionId).catch(() => null) : null;
  return engine.registry.resolveMention(meta?.activeAgents[0]);
}
