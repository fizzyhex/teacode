// Model pills in the composer and in sent messages: the PWA side of
// @teacode/protocol/mentions (the codec and the display <-> canonical maps).
// The composer's textarea holds display text (`@Opus 5.5 hi`); the pills that
// stand for handles (`@model:"claude-code/opus"`) live in a side table.

import {
  fallbackDeviceLabel,
  fallbackHandleLabel,
  formatAgentHandle,
  formatModelHandle,
  instanceLabel,
  modelForHandle,
  parseAgentHandle,
  parseDeviceHandle,
  parseModelHandle,
  pillAround,
  pillLabel,
  scanHandles,
  toDisplay,
  type DisplayText,
  type ModelHandle,
  type Pill,
} from "@teacode/protocol/mentions";
import { mentionFor, mentionTokens, reasoningLabel, uniqueAliases, usableModels, type MentionOverrides } from "./composer.ts";
import { providerLabel } from "./providers.ts";
import type { Mention, ModelInfo, UserMessage } from "./protocol.ts";

export type { DisplayText, ModelHandle, Pill };

// --- Subagent instance pills (`@agent:"sub-<id>"`, shown as `@Subagent #1`) ---

/** A session's subagent as instance pills need it (SubagentDetail fits). */
export interface SubagentRef {
  id: string;
  createdAt: string;
  title?: string;
  status?: string;
}

/** Label lookup for instance handles. */
export function instanceLookup(subagents: readonly SubagentRef[] = []): (subagentId: string) => string {
  return (id) => instanceLabel(subagents, id);
}

/** The handle and label an instance picker row inserts. */
export function instancePill(subagents: readonly SubagentRef[], subagentId: string): { handle: string; label: string } {
  return { handle: formatAgentHandle(subagentId), label: instanceLabel(subagents, subagentId) };
}

/** The subagent a pill names, if it is an instance pill. */
export function pillInstance(pill: Pill): string | null {
  return parseAgentHandle(pill.handle);
}

export interface InstanceRow {
  id: string;
  /** `Subagent #2` */
  label: string;
  title: string;
  running: boolean;
}

/**
 * The @ picker's Subagents section: the session's instances in spawn order,
 * filtered by `query` against the label (`sub`, `#2`, `2`) and the title.
 */
export function instanceRows(subagents: readonly SubagentRef[], query: string): InstanceRow[] {
  const q = query.trim().toLowerCase();
  return [...subagents]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((s, i) => ({ id: s.id, label: `Subagent #${i + 1}`, title: s.title ?? "", running: s.status === "running" }))
    .filter((r) => {
      if (!q) return true;
      const label = r.label.toLowerCase();
      const n = label.slice(label.indexOf("#") + 1);
      return label.includes(q) || `#${n}` === q || n === q || r.title.toLowerCase().includes(q);
    });
}

/** The subagent a message's first token names (an instance pill at its start), if any. */
export function leadingInstance(d: DisplayText): string | null {
  const first = d.text.search(/\S/);
  if (first < 0) return null;
  const pill = d.pills.find((p) => p.start === first);
  return pill ? pillInstance(pill) : null;
}

/** The handle a picker row inserts: reasoning only for a reasoning-variant row. */
export function handleFor(model: ModelInfo, reasoning?: ModelHandle["reasoning"] | null): string {
  return formatModelHandle({
    provider: model.provider,
    model: model.id,
    ...(reasoning && model.supportsReasoning ? { reasoning } : {}),
  });
}

/** Label lookup for toDisplay against a model list. */
export function labelLookup(models: readonly ModelInfo[]): (h: ModelHandle) => string {
  return (h) => {
    const m = modelForHandle(models, h);
    return m ? pillLabel(m) : fallbackHandleLabel(h);
  };
}

// --- Device pills (`@device:"<id>"`, shown as `@coi-sim`; see devices.ts) ---

let deviceLabels: () => (deviceId: string) => string = () => fallbackDeviceLabel;

/**
 * Where device pills get their labels (the store: this device and the peers).
 * Read during render, so a component re-renders when the devices change.
 */
export function setDeviceLabelSource(source: () => (deviceId: string) => string): void {
  deviceLabels = source;
}

/** The device a pill names, if it is a device pill. */
export function pillDevice(pill: Pick<Pill, "handle">): string | null {
  return parseDeviceHandle(pill.handle);
}

/** Canonical text (handles) as the composer shows it. */
export function displayOf(
  text: string,
  models: readonly ModelInfo[],
  subagents: readonly SubagentRef[] = [],
  devices: (deviceId: string) => string = deviceLabels(),
): DisplayText {
  return toDisplay(text, labelLookup(models), instanceLookup(subagents), devices);
}

/** The model a pill names, if listed. */
export function pillModel(pill: Pill, models: readonly ModelInfo[]): { model: ModelInfo | undefined; handle: ModelHandle | null } {
  const handle = parseModelHandle(pill.handle);
  return { handle, model: handle ? modelForHandle(models, handle) : undefined };
}

export interface PillRange {
  start: number;
  end: number;
  /** "model" for the `@label` part, "model-dev" for a linked device's ` · name`; "device" for a device pill. */
  kind: "model" | "model-dev" | "device";
}

/** Styled ranges for the composer mirror: the label, then the muted device suffix. */
export function pillRanges(text: string, pills: readonly Pill[], models: readonly ModelInfo[]): PillRange[] {
  const out: PillRange[] = [];
  for (const p of pills) {
    if (pillDevice(p)) {
      out.push({ start: p.start, end: p.end, kind: "device" });
      continue;
    }
    const { model } = pillModel(p, models);
    const suffix = model?.device ? ` · ${model.device.name}` : "";
    const shown = text.slice(p.start, p.end);
    if (suffix && shown.endsWith(suffix) && shown.length > suffix.length) {
      out.push({ start: p.start, end: p.end - suffix.length, kind: "model" });
      out.push({ start: p.end - suffix.length, end: p.end, kind: "model-dev" });
    } else {
      out.push({ start: p.start, end: p.end, kind: "model" });
    }
  }
  return out;
}

/** A sent message's text split into plain runs and pills. */
export type PillPart =
  | { kind: "text"; text: string }
  /**
   * `instance`: the subagent an instance pill names; `deviceId`: the device a
   * device pill names (their `handle` is null).
   */
  | { kind: "pill"; label: string; device: string | null; handle: ModelHandle | null; instance?: string; deviceId?: string };

export function splitPills(text: string, models: readonly ModelInfo[], subagents: readonly SubagentRef[] = []): PillPart[] {
  const d = displayOf(text, models, subagents);
  const out: PillPart[] = [];
  let at = 0;
  for (const p of d.pills) {
    if (p.start > at) out.push({ kind: "text", text: d.text.slice(at, p.start) });
    const instance = pillInstance(p);
    if (instance) {
      out.push({ kind: "pill", label: d.text.slice(p.start, p.end), device: null, handle: null, instance });
      at = p.end;
      continue;
    }
    const deviceId = pillDevice(p);
    if (deviceId) {
      out.push({ kind: "pill", label: d.text.slice(p.start, p.end), device: null, handle: null, deviceId });
      at = p.end;
      continue;
    }
    const { model, handle } = pillModel(p, models);
    const shown = d.text.slice(p.start, p.end);
    const suffix = model?.device ? ` · ${model.device.name}` : "";
    const hasSuffix = suffix && shown.endsWith(suffix) && shown.length > suffix.length;
    out.push({
      kind: "pill",
      label: hasSuffix ? shown.slice(0, -suffix.length) : shown,
      device: hasSuffix ? model!.device!.name : null,
      handle,
    });
    at = p.end;
  }
  if (at < d.text.length) out.push({ kind: "text", text: d.text.slice(at) });
  return out;
}

/** A model's full name for tooltips: `Opus 5.5 · Claude Code · high`, device included. */
export function modelTitle(
  models: readonly ModelInfo[],
  provider: string | undefined,
  modelId: string | undefined,
  reasoning?: ModelHandle["reasoning"],
  agent?: string,
): string {
  const m = provider || modelId ? models.find((x) => (!provider || x.provider === provider) && (!modelId || x.id === modelId)) : undefined;
  const parts = [m?.displayName ?? modelId ?? agent ?? "Agent"];
  if (provider) parts.push(providerLabel(provider));
  if (m?.device) parts.push(m.device.name);
  if (reasoning && reasoning !== "none" && (m?.supportsReasoning ?? true)) parts.push(reasoningLabel(reasoning));
  return parts.join(" · ");
}

/**
 * Who a message went to when its text names nobody (the session's agent or
 * the model chip's pick), for the bubble's tooltip; null when it names someone.
 */
export function implicitRouteTitle(message: Pick<UserMessage, "text" | "mentions">, models: ModelInfo[]): string | null {
  const first = message.mentions?.[0];
  if (!first) return null;
  if (scanHandles(message.text).some((t) => t.kind === "model")) return null;
  if (mentionTokens(message.text, highlightAliases(models)).length > 0) return null;
  return `To ${modelTitle(models, first.provider, first.model, first.reasoning, first.agent)}`;
}

/** What a copy of the message gives: the labels, not the handles. */
export function plainText(text: string, models: readonly ModelInfo[], subagents: readonly SubagentRef[] = []): string {
  return displayOf(text, models, subagents).text;
}

/**
 * Aliases to highlight as legacy `@Alias` tokens: agent aliases, plus
 * single-word nicknames (the daemon resolves `@<nickname>` too).
 */
export function highlightAliases(models: ModelInfo[]): string[] {
  const out = uniqueAliases(usableModels(models));
  for (const m of usableModels(models)) {
    const nick = m.nickname?.trim();
    if (nick && /^[\p{L}\p{N}._-]+$/u.test(nick) && !out.some((a) => a.toLowerCase() === nick.toLowerCase())) out.push(nick);
  }
  return out;
}

/** The mention a pill sends (for the `mentions` field), if its model is listed. */
export function mentionForPill(pill: Pill, models: readonly ModelInfo[]): Mention | null {
  const { model, handle } = pillModel(pill, models);
  if (!model || !handle) return null;
  return mentionFor(model, handle.reasoning);
}

/**
 * The mentions a message starts with, in order: pills and legacy `@Alias`
 * tokens with only whitespace (or a `,` / `:` after each) before them. These
 * answer; anything named further in is only talked about.
 */
export function leadingMentions(
  d: DisplayText,
  models: ModelInfo[],
  overrides: MentionOverrides,
  resolveLegacy: (alias: string) => Mention | null,
): Mention[] {
  const out: Mention[] = [];
  const legacy = mentionTokens(d.text, uniqueAliases(usableModels(models))).filter((t) => !pillAround(d.pills, t.start + 1) && !d.pills.some((p) => p.start === t.start));
  let pos = 0;
  for (;;) {
    while (pos < d.text.length && /\s/.test(d.text[pos]!)) pos++;
    const pill = d.pills.find((p) => p.start === pos);
    const token = pill ? null : legacy.find((t) => t.start === pos);
    let end: number;
    // An instance pill sends the message to that subagent: no model answers it here.
    if (pill && pillInstance(pill)) break;
    // A device pill never picks who answers, and a model after it is only named.
    if (pill && pillDevice(pill)) break;
    if (pill) {
      const m = mentionForPill(pill, models);
      if (m) out.push(m);
      end = pill.end;
    } else if (token) {
      const m = overrides[token.alias.toLowerCase()] ?? resolveLegacy(token.alias);
      if (m) out.push(m);
      end = token.end;
    } else break;
    const tail = /^[,:]?(?=\s|$)/.exec(d.text.slice(end));
    if (!tail) break;
    pos = end + tail[0].length;
  }
  // One entry per model and reasoning.
  return out.filter(
    (m, i) => out.findIndex((x) => x.provider === m.provider && x.model === m.model && x.reasoning === m.reasoning && x.agent === m.agent) === i,
  );
}

/** Where the leading pills end (after the last one's trailing space), for adding another. */
export function leadingPillsEnd(d: DisplayText): number {
  let pos = 0;
  let after = 0;
  for (;;) {
    while (pos < d.text.length && /\s/.test(d.text[pos]!)) pos++;
    const pill = d.pills.find((p) => p.start === pos);
    if (!pill) break;
    pos = pill.end;
    after = pill.end;
  }
  return after;
}

/** Removes `pill` and one space after it (or before it, at the end). */
export function removePill(d: DisplayText, pill: Pill): DisplayText & { cursor: number } {
  let start = pill.start;
  let end = pill.end;
  if (d.text[end] === " ") end++;
  else if (start > 0 && d.text[start - 1] === " ") start--;
  const delta = end - start;
  const pills = d.pills
    .filter((p) => p !== pill)
    .map((p) => (p.start >= end ? { ...p, start: p.start - delta, end: p.end - delta } : p));
  return { text: d.text.slice(0, start) + d.text.slice(end), pills, cursor: start };
}

/**
 * Inserts a pill (`@label` + a space) over [start, end), or, with `toggle`,
 * removes the pill already holding exactly `handle` (the range is cleared too).
 */
export function togglePill(
  d: DisplayText,
  start: number,
  end: number,
  handle: string,
  label: string,
  toggle: boolean,
): DisplayText & { cursor: number; removed: boolean } {
  const existing = toggle ? d.pills.find((p) => p.handle === handle) : undefined;
  if (existing) {
    // Drop the typed query first, then the pill.
    const cleared = spliceText(d, start, end, "");
    const pill = cleared.pills.find((p) => p.handle === handle)!;
    const r = removePill(cleared, pill);
    const cursor = start > pill.start ? start - (cleared.text.length - r.text.length) : start;
    return { ...r, cursor: Math.max(0, Math.min(cursor, r.text.length)), removed: true };
  }
  const shown = `@${label}`;
  const after = d.text.slice(end);
  const pad = after.startsWith(" ") ? "" : " ";
  const text = d.text.slice(0, start) + shown + pad + after;
  const delta = shown.length + pad.length - (end - start);
  const pills = d.pills
    .filter((p) => p.end <= start || p.start >= end)
    .map((p) => (p.start >= end ? { ...p, start: p.start + delta, end: p.end + delta } : p));
  pills.push({ start, end: start + shown.length, handle });
  pills.sort((a, b) => a.start - b.start);
  return { text, pills, cursor: start + shown.length + 1, removed: false };
}

/** Replaces [start, end) by `insert`, shifting pills after it (pills inside are dropped). */
export function spliceText(d: DisplayText, start: number, end: number, insert: string): DisplayText {
  const delta = insert.length - (end - start);
  const pills = d.pills
    .filter((p) => p.end <= start || p.start >= end)
    .map((p) => (p.start >= end ? { ...p, start: p.start + delta, end: p.end + delta } : p));
  return { text: d.text.slice(0, start) + insert + d.text.slice(end), pills };
}

/**
 * Where a selection may rest: a caret inside a pill moves to the edge it was
 * heading for (`from` is the caret before), else the nearer one; a range that
 * cuts a pill takes it whole.
 */
export function settleSelection(
  pills: readonly Pill[],
  start: number,
  end: number,
  from?: number,
): { start: number; end: number } {
  if (start === end) {
    const p = pillAround(pills, start);
    if (!p) return { start, end };
    let ix: number;
    if (from !== undefined && from <= p.start) ix = p.end;
    else if (from !== undefined && from >= p.end) ix = p.start;
    else ix = start - p.start <= p.end - start ? p.start : p.end;
    return { start: ix, end: ix };
  }
  let s = start;
  let e = end;
  for (const p of pills) {
    if (s > p.start && s < p.end) s = p.start;
    if (e > p.start && e < p.end) e = p.end;
  }
  return { start: s, end: e };
}

/** Pill tables by display text, so undo and redo get their pills back. */
export class PillHistory {
  private map = new Map<string, Pill[]>();
  constructor(private cap = 200) {}
  record(d: DisplayText): void {
    if (d.pills.length === 0 && !this.map.has(d.text)) return;
    this.map.delete(d.text);
    this.map.set(d.text, d.pills);
    if (this.map.size > this.cap) this.map.delete(this.map.keys().next().value!);
  }
  lookup(text: string): Pill[] | undefined {
    return this.map.get(text);
  }
}

/**
 * Shift+click acts without closing the menu; a touch never does (there is no
 * Shift to hold, and a stuck-open menu would surprise).
 */
export function keepMenuOpen(shiftKey: boolean, pointerType: string | undefined | null): boolean {
  return shiftKey && pointerType !== "touch";
}
