// Suggestions while an option is typed: models (with nicknames and where they
// run), effort levels, folders and sessions. Folders and sessions are the
// owner's own: a guest is never offered a path or another session.

import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import type { APIApplicationCommandOptionChoice } from "discord-api-types/v10";
import type { ModelInfo } from "@teacode/protocol";
import type { AutocompleteSource } from "@teacode/protocol/command-catalog";
import type { SessionEngine } from "../../engine/session-engine.ts";
import type { DiscordStore } from "../store.ts";
import { OWN_VOICE } from "../voice/clones.ts";
import { ADAPTER_STEPS, chatModels, currentModel, effortLevels, findModel, inModels, modelKey, modelName, sessionSandboxed } from "./models.ts";

/** Discord shows at most 25, with names and values of at most 100 characters. */
const MAX_CHOICES = 25;
const MAX_CHARS = 100;

const clip = (s: string): string => (s.length <= MAX_CHARS ? s : `${s.slice(0, MAX_CHARS - 1)}…`);

export interface AutocompleteContext {
  engine: SessionEngine;
  store: DiscordStore;
  isOwner: boolean;
  /** The only models to offer: a guest's (the owner may use any). */
  models?: readonly ModelInfo[];
  /** The models guests may use now (`remove` offers these). */
  guestModels: readonly ModelInfo[];
  /** The session the user's words go to here, if there is one (its model comes first). */
  sessionId: string | null;
  /** The other options typed so far (effort follows the chosen model). */
  values: Map<string, string | number | boolean>;
  /** `/workspace`'s paths and branches, by its own rules (commands/workspace.ts). */
  workspace?: (source: WorkspaceSource, query: string) => Promise<string[]>;
  /** The saved voice clones' names. */
  voiceClones?: () => string[];
  /** The subcommand being typed. */
  sub?: string;
}

type WorkspaceSource = "workspace-file" | "workspace-folder" | "cwd" | "branch";

export async function autocomplete(
  source: AutocompleteSource,
  query: string,
  ctx: AutocompleteContext,
): Promise<APIApplicationCommandOptionChoice[]> {
  switch (source) {
    case "model":
      return modelChoices(ctx, query, ctx.models ?? chatModels(ctx.engine, { sandboxed: await sessionSandboxed(ctx.engine, ctx.sessionId) }));
    case "guest-model":
      return modelChoices(ctx, query, ctx.guestModels);
    case "effort":
      return effortChoices(ctx, query);
    case "adapter":
      return adapterChoices(ctx, query);
    case "folder":
      return ctx.isOwner ? folderChoices(ctx.engine, query) : [];
    case "session":
      return ctx.isOwner ? sessionChoices(ctx.engine, query) : [];
    case "cwd":
      // The owner may move a session anywhere: a typed path lists folders as /prompt's folder does.
      if (ctx.isOwner && /^(~|\/|\\|[A-Za-z]:)/.test(query.trim())) return folderChoices(ctx.engine, query);
      return pathChoices(ctx, "workspace-folder", query);
    case "workspace-file":
    case "workspace-folder":
    case "branch":
      return pathChoices(ctx, source, query);
    case "voice-clone": {
      const q = query.trim().toLowerCase();
      // `/voice delete` offers only clones; `/voice switch` offers the agent's own voice first.
      const own = ctx.sub === "switch" ? [{ name: "My own voice (teacode's)", value: OWN_VOICE }] : [];
      const clones = (ctx.voiceClones?.() ?? []).filter((n) => !q || n.toLowerCase().includes(q)).map((n) => ({ name: n.slice(0, MAX_CHARS), value: n.slice(0, MAX_CHARS) }));
      return [...own.filter((o) => !q || o.name.toLowerCase().includes(q)), ...clones].slice(0, MAX_CHOICES);
    }
    case "automation":
      // `/teacode automations` is answered by discord/automations/panel.ts, before the commands see it.
      return [];
  }
}

async function pathChoices(ctx: AutocompleteContext, source: WorkspaceSource, query: string): Promise<APIApplicationCommandOptionChoice[]> {
  const found = (await ctx.workspace?.(source, query)) ?? [];
  return found
    .filter((p) => p.length <= MAX_CHARS)
    .slice(0, MAX_CHOICES)
    .map((p) => ({ name: p, value: p }));
}

async function modelChoices(ctx: AutocompleteContext, query: string, models: readonly ModelInfo[]): Promise<APIApplicationCommandOptionChoice[]> {
  const found = await currentModel(ctx.engine, ctx.store, ctx.sessionId);
  // The model answering now comes first, when it's one of these.
  const current = found && inModels(models, found.model) ? found : null;
  const q = query.trim().toLowerCase();
  const ordered = current ? [current.model, ...models.filter((m) => modelKey(m) !== modelKey(current.model))] : models;
  return ordered
    .filter((m) =>
      !q ||
      [m.displayName, m.nickname ?? "", m.id, m.provider, m.providerLabel ?? "", m.agentAlias, m.device?.name ?? ""].some((s) => s.toLowerCase().includes(q)),
    )
    .filter((m) => modelKey(m).length <= MAX_CHARS)
    .slice(0, MAX_CHOICES)
    .map((m) => ({ name: clip(m.device ? `${modelName(m)} on ${m.device.name}` : `${modelName(m)} (${m.providerLabel ?? m.provider})`), value: modelKey(m) }));
}

function effortChoices(ctx: AutocompleteContext, query: string): APIApplicationCommandOptionChoice[] {
  const picked = ctx.values.get("model");
  const model = typeof picked === "string" ? findModel(chatModels(ctx.engine), picked) : undefined;
  const q = query.trim().toLowerCase();
  return effortLevels(model)
    .filter((l) => l.startsWith(q))
    .map((l) => ({ name: l, value: l }));
}

/** The chosen model's adapters off and at a few strengths; a strength being typed is offered as it is. */
function adapterChoices(ctx: AutocompleteContext, query: string): APIApplicationCommandOptionChoice[] {
  const picked = ctx.values.get("model");
  const model = typeof picked === "string" ? findModel(ctx.models ?? chatModels(ctx.engine), picked) : undefined;
  const q = query.trim().toLowerCase();
  const typed = Number(q.replace(",", "."));
  const steps: number[] = q && typed >= 0 && typed <= 1 ? [typed] : [...ADAPTER_STEPS];
  return (model?.adapters ?? [])
    .flatMap((a) => steps.map((s) => `${a.label} ${s === 0 ? "off" : s}`))
    .filter((c) => c.length <= MAX_CHARS && (steps.length === 1 || c.toLowerCase().includes(q)))
    .slice(0, MAX_CHOICES)
    .map((c) => ({ name: c, value: c }));
}

/**
 * Folders: a typed path lists the folders in it (`~/code/te` → `~/code/teacode`);
 * other text filters the folders the owner's sessions work in, latest first.
 */
export async function folderChoices(engine: SessionEngine, query: string): Promise<APIApplicationCommandOptionChoice[]> {
  const q = query.trim();
  const home = homedir();
  const show = (abs: string) => (abs === home ? "~" : abs.startsWith(home + sep) ? `~${abs.slice(home.length)}` : abs);
  const choices = (paths: string[]) =>
    paths
      .filter((p) => p.length <= MAX_CHARS)
      .slice(0, MAX_CHOICES)
      .map((p) => ({ name: clip(show(p)), value: p }));

  if (/^(~|\/|\\|[A-Za-z]:)/.test(q)) {
    const abs = q === "~" || q.startsWith("~/") || q.startsWith("~\\") ? join(home, q.slice(1)) : q;
    if (!isAbsolute(abs)) return [];
    const endsInSep = /[\\/]$/.test(q) || q === "~";
    const dir = endsInSep ? abs : dirname(abs);
    const prefix = endsInSep ? "" : basename(abs).toLowerCase();
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const found = entries
      .filter((e) => e.isDirectory() && e.name.toLowerCase().startsWith(prefix) && (prefix.startsWith(".") || !e.name.startsWith(".")))
      .map((e) => join(dir, e.name))
      .sort((a, b) => a.localeCompare(b));
    return choices(found);
  }

  const sessions = await engine.listSessions();
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const seen = new Set<string>();
  const recent: string[] = [];
  const lower = q.toLowerCase();
  for (const s of sessions) {
    const cwd = s.cwd?.trim();
    if (!cwd || cwd === "~" || s.cwdAuto) continue;
    const abs = cwd.startsWith("~") ? join(home, cwd.slice(1)) : cwd;
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (!lower || abs.toLowerCase().includes(lower)) recent.push(abs);
  }
  return choices(recent);
}

async function sessionChoices(engine: SessionEngine, query: string): Promise<APIApplicationCommandOptionChoice[]> {
  const sessions = await engine.listSessions(query.trim() || undefined);
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return sessions.slice(0, MAX_CHOICES).map((s) => ({ name: clip(s.title || "New Session"), value: s.id }));
}
