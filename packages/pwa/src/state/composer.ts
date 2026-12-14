// Composer extras: vendor agents' slash command catalogs, the agent's
// prompt suggestion (ghost text), model nicknames and the model profile card.
import { signal } from "@preact/signals";
import { buildCatalog, type AgentCommandCatalog } from "../lib/agent-commands.ts";
import { DEMO_AGENT_COMMANDS, DEMO_PROMPT_SUGGESTION, isDemoMesh } from "../lib/mesh-demo.ts";
import type { AgentCommand, DaemonEvent, ModelInfo } from "../lib/protocol.ts";
import type { ModelHandle } from "../lib/pills.ts";
import { models, rpc, showToast } from "./store.ts";

/** A pill to put at the composer's caret ("Mention" on a device pill's menu); the composer takes it. */
export const composerPillRequest = signal<{ handle: string; label: string } | null>(null);

/** Each vendor agent's commands, by provider id. */
export const agentCatalogs = signal<Record<string, AgentCommandCatalog>>({});

/** The agent's guess at the next prompt in the session whose composer shows. */
export const promptSuggestion = signal<{ sessionId: string; suggestion: string } | null>(null);

export async function loadAgentCommands(): Promise<void> {
  if (isDemoMesh()) {
    agentCatalogs.value = Object.fromEntries(Object.entries(DEMO_AGENT_COMMANDS).map(([p, c]) => [p, buildCatalog(c)]));
    return;
  }
  try {
    const all = await rpc.call<Record<string, AgentCommand[]>>("agentCommands.list", {});
    if (all && typeof all === "object") {
      agentCatalogs.value = Object.fromEntries(Object.entries(all).map(([p, c]) => [p, buildCatalog(c ?? [])]));
    }
  } catch {
    // Older daemons: teacode's own commands only.
  }
}

function setSuggestion(sessionId: string, suggestion: string | null): void {
  const text = suggestion?.trim() ? suggestion : null;
  if (text) promptSuggestion.value = { sessionId, suggestion: text };
  else if (promptSuggestion.value?.sessionId === sessionId) promptSuggestion.value = null;
}

/** The composer of `sessionId` shows (or stops showing): agents only predict while watched. */
export async function watchPromptSuggestions(sessionId: string, watching: boolean): Promise<void> {
  if (!watching) {
    if (promptSuggestion.value?.sessionId === sessionId) promptSuggestion.value = null;
  }
  if (isDemoMesh()) {
    if (watching) setSuggestion(sessionId, DEMO_PROMPT_SUGGESTION);
    return;
  }
  try {
    const res = await rpc.call<{ suggestion: string | null }>("promptSuggestions.watch", { sessionId, watching });
    if (watching) setSuggestion(sessionId, res?.suggestion ?? null);
  } catch {
    // Older daemons: no ghost text.
  }
}

/** Events this module owns; true when handled. */
export function applyComposerEvent(event: DaemonEvent): boolean {
  if (event.type === "agentCommands.updated") {
    agentCatalogs.value = { ...agentCatalogs.value, [event.provider]: buildCatalog(event.commands) };
    return true;
  }
  if (event.type === "prompt.suggestion") {
    setSuggestion(event.sessionId, event.suggestion);
    return true;
  }
  return false;
}

/** Owner only: names a model on every client (null or "" clears). models.updated follows. */
export async function setModelNickname(model: Pick<ModelInfo, "provider" | "id">, nickname: string | null): Promise<void> {
  const nick = nickname?.trim() ? nickname.trim() : null;
  const apply = (n: string | null) => {
    models.value = models.value.map((m) => {
      if (m.provider !== model.provider || m.id !== model.id) return m;
      const { nickname: _old, ...rest } = m;
      return n ? { ...rest, nickname: n } : rest;
    });
  };
  // Shown at once; put back if the daemon refuses.
  const before = models.value.find((m) => m.provider === model.provider && m.id === model.id)?.nickname?.trim() || null;
  apply(nick);
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<{ nickname: string | null }>("models.setNickname", {
      provider: model.provider,
      model: model.id,
      nickname: nick,
    });
    // models.updated brings it too.
    apply(res?.nickname ?? nick);
  } catch (err) {
    apply(before);
    showToast(err instanceof Error ? err.message : "Could not rename the model.");
  }
}

/** Owner only: turns a model's stock mode or prose on or off on every client. models.updated follows. */
export async function setModelBehavior(model: Pick<ModelInfo, "provider" | "id">, key: "stock" | "prose", on: boolean): Promise<void> {
  const apply = (value: boolean) => {
    models.value = models.value.map((m) => {
      if (m.provider !== model.provider || m.id !== model.id) return m;
      const { [key]: _old, ...rest } = m;
      return value ? { ...rest, [key]: true } : rest;
    });
  };
  // Shown at once; put back if the daemon refuses.
  const before = models.value.find((m) => m.provider === model.provider && m.id === model.id)?.[key] === true;
  apply(on);
  if (isDemoMesh()) return;
  try {
    await rpc.call("models.setBehavior", { provider: model.provider, model: model.id, [key]: on });
  } catch (err) {
    apply(before);
    showToast(err instanceof Error ? err.message : "Could not save the setting.");
  }
}

/** Owner only: makes a model the default for messages that name none, or stops it being the default. models.updated follows. */
export async function setModelDefault(model: Pick<ModelInfo, "provider" | "id">, on: boolean): Promise<void> {
  type Key = Pick<ModelInfo, "provider" | "id">;
  const same = (m: Key, k: Key | undefined) => k !== undefined && m.provider === k.provider && m.id === k.id;
  // One default at most: marking one unmarks the rest.
  const apply = (target: Key | undefined) => {
    models.value = models.value.map((m) => {
      if (same(m, target)) return m.isDefault ? m : { ...m, isDefault: true };
      if (!m.isDefault) return m;
      const { isDefault: _old, ...rest } = m;
      return rest;
    });
  };
  // Shown at once; put back if the daemon refuses.
  const before = models.value.find((m) => m.isDefault);
  apply(on ? model : same(model, before) ? undefined : before);
  if (isDemoMesh()) return;
  try {
    await rpc.call("models.setDefault", { provider: model.provider, model: model.id, isDefault: on });
  } catch (err) {
    apply(before);
    showToast(err instanceof Error ? err.message : "Could not save the setting.");
  }
}

export interface ProfileAnchor {
  left: number;
  top: number;
  bottom: number;
  width: number;
}

/** The model profile card: which model, and what was clicked to open it. */
export const modelProfile = signal<{ handle: ModelHandle; anchor: ProfileAnchor | null } | null>(null);

export function openModelProfile(handle: ModelHandle, from?: Element | DOMRect | null): void {
  const r = from instanceof Element ? from.getBoundingClientRect() : from ?? null;
  modelProfile.value = {
    handle,
    anchor: r ? { left: r.left, top: r.top, bottom: r.bottom, width: r.width } : null,
  };
}

export function closeModelProfile(): void {
  modelProfile.value = null;
}
