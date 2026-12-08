// `@` model mentions as stable handles.
//
// A message names a model with a handle that holds its provider and model id,
// so renaming a model (or giving it a nickname) never breaks an old message:
//
//   @model:"claude-code/opus"            Opus 5.5 (Claude Code)
//   @model:"ollama/qwen3:9b#high"        at a reasoning level
//   @model:"remote:dev-1:ollama/qwen3"   a linked device's model
//
// Clients show a handle as an atomic pill with the model's label (its nickname,
// else its display name, plus " · <device>" for a linked device's model). The
// text in the composer holds the label; a side table of pills maps it back to
// handles when sending (see toDisplay / toCanonical / reconcilePills).
//
// Legacy `@ClaudeCode` / `@ClaudeCode #2` text in old sessions still works:
// the daemon resolves it by agent alias as before.
//
// A message can also name one of the session's subagent instances:
//
//   @agent:"sub-a1b2c3"                  shown as `@Subagent #1`
//
// Instances are numbered by when they were spawned (instanceLabel).
//
// And one of the user's devices (this one, a linked peer, a tailnet device):
//
//   @device:"dev-a1b2c3"                 shown as `@coi-sim`
//
// A device mention never picks who answers, even at the start of a message:
// the daemon attaches a note about the device the first time it is named in
// a context window (see the daemon's device-notes.ts).
//
// Pure, with type-only imports: the PWA bundles it without zod. Mirrored in
// crates/teacode-ui/src/mentions.rs.

import type { ModelInfo, ReasoningLevel } from "./messages.ts";

export interface ModelHandle {
  provider: string;
  model: string;
  reasoning?: ReasoningLevel;
}

const REASONING: readonly ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];

/** `@model:"` */
export const MODEL_HANDLE_PREFIX = '@model:"';

// Characters escaped as %XX: a provider can't hold "/", neither part '"', '#', '%' or whitespace.
function enc(s: string, slash: boolean): string {
  return s.replace(slash ? /[%"#/\s]/g : /[%"#\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function dec(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** The handle text for a model (`@model:"<provider>/<id>[#<reasoning>]"`). */
export function formatModelHandle(h: ModelHandle): string {
  const level = h.reasoning ? `#${h.reasoning}` : "";
  return `${MODEL_HANDLE_PREFIX}${enc(h.provider, true)}/${enc(h.model, false)}${level}"`;
}

/** Parses the inside of a handle's quotes (`claude-code/opus#high`). */
function parseBody(body: string): ModelHandle | null {
  const slash = body.indexOf("/");
  if (slash <= 0) return null;
  let rest = body.slice(slash + 1);
  let reasoning: ReasoningLevel | undefined;
  const hash = rest.lastIndexOf("#");
  if (hash >= 0) {
    const level = rest.slice(hash + 1) as ReasoningLevel;
    if (!REASONING.includes(level)) return null;
    reasoning = level;
    rest = rest.slice(0, hash);
  }
  const provider = dec(body.slice(0, slash));
  const model = dec(rest);
  if (!provider || !model) return null;
  return reasoning ? { provider, model, reasoning } : { provider, model };
}

/** Parses a whole handle token (`@model:"…"`), or null. */
export function parseModelHandle(token: string): ModelHandle | null {
  if (!token.startsWith(MODEL_HANDLE_PREFIX) || !token.endsWith('"')) return null;
  const body = token.slice(MODEL_HANDLE_PREFIX.length, -1);
  if (body.length === 0 || /["\s]/.test(body)) return null;
  return parseBody(body);
}

export interface HandleToken {
  start: number;
  /** Exclusive. */
  end: number;
  handle: ModelHandle;
}

/** Every handle in `text`, in order. A handle starts the text or follows whitespace or `(`. */
export function scanModelHandles(text: string): HandleToken[] {
  const out: HandleToken[] = [];
  const re = /@model:"([^"\s]+)"/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index;
    if (start > 0 && !/[\s(]/.test(text[start - 1]!)) continue;
    const handle = parseBody(m[1]!);
    if (handle) out.push({ start, end: start + m[0].length, handle });
  }
  return out;
}

/** Same provider and model (reasoning aside). */
export function sameModel(a: { provider: string; model: string }, b: { provider: string; model: string }): boolean {
  return a.provider === b.provider && a.model === b.model;
}

/** The model a handle names, if it's in `models`. */
export function modelForHandle<M extends Pick<ModelInfo, "provider" | "id">>(models: readonly M[], h: ModelHandle): M | undefined {
  return models.find((m) => m.provider === h.provider && m.id === h.model);
}

/** A model's name in pills and headers: its nickname, else its display name. */
export function modelLabel(m: Pick<ModelInfo, "displayName" | "nickname">): string {
  const nick = m.nickname?.trim();
  return nick ? nick : m.displayName;
}

/** What a pill reads (without the `@`): `Opus 5.5`, `Qwen 9B · coi-sim`. */
export function pillLabel(m: Pick<ModelInfo, "displayName" | "nickname" | "device">): string {
  const label = modelLabel(m);
  return m.device ? `${label} · ${m.device.name}` : label;
}

/** A pill's label for a handle whose model isn't listed (gone, or on an offline device). */
export function fallbackHandleLabel(h: ModelHandle): string {
  return h.model.split("/").filter(Boolean).pop() ?? h.model;
}

/** Pill label for a handle against a model list. */
export function handleLabel<M extends Pick<ModelInfo, "provider" | "id" | "displayName" | "nickname" | "device">>(
  models: readonly M[],
  h: ModelHandle,
): string {
  const m = modelForHandle(models, h);
  return m ? pillLabel(m) : fallbackHandleLabel(h);
}

// ---------------------------------------------------------------------------
// Subagent instances (`@agent:"sub-<id>"`)
// ---------------------------------------------------------------------------

/** `@agent:"` */
export const AGENT_HANDLE_PREFIX = '@agent:"';

/** The handle for one of the session's subagents (`@agent:"sub-<id>"`). */
export function formatAgentHandle(subagentId: string): string {
  return `${AGENT_HANDLE_PREFIX}sub-${subagentId}"`;
}

/** The subagent id a whole handle token (`@agent:"sub-…"`) names, or null. */
export function parseAgentHandle(token: string): string | null {
  const m = /^@agent:"sub-([A-Za-z0-9_-]+)"$/.exec(token);
  return m ? m[1]! : null;
}

export interface AgentHandleToken {
  start: number;
  /** Exclusive. */
  end: number;
  subagentId: string;
}

/** Every instance handle in `text`, in order (placed like model handles). */
export function scanAgentHandles(text: string): AgentHandleToken[] {
  const out: AgentHandleToken[] = [];
  const re = /@agent:"sub-([A-Za-z0-9_-]+)"/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index;
    if (start > 0 && !/[\s(]/.test(text[start - 1]!)) continue;
    out.push({ start, end: start + m[0].length, subagentId: m[1]! });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Devices (`@device:"<deviceId>"`)
// ---------------------------------------------------------------------------

/** `@device:"` */
export const DEVICE_HANDLE_PREFIX = '@device:"';

const DEVICE_ID_SOURCE = "[A-Za-z0-9_-]{1,64}";

/** The handle for a device (`@device:"<deviceId>"`); ids are SafeIds (`dev-…`, `ts-…`). */
export function formatDeviceHandle(deviceId: string): string {
  return `${DEVICE_HANDLE_PREFIX}${deviceId}"`;
}

/** The device id a whole handle token (`@device:"…"`) names, or null. */
export function parseDeviceHandle(token: string): string | null {
  const m = new RegExp(`^@device:"(${DEVICE_ID_SOURCE})"$`).exec(token);
  return m ? m[1]! : null;
}

export interface DeviceHandleToken {
  start: number;
  /** Exclusive. */
  end: number;
  deviceId: string;
}

/** Every device handle in `text`, in order (placed like model handles). */
export function scanDeviceHandles(text: string): DeviceHandleToken[] {
  const out: DeviceHandleToken[] = [];
  const re = new RegExp(`@device:"(${DEVICE_ID_SOURCE})"`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index;
    if (start > 0 && !/[\s(]/.test(text[start - 1]!)) continue;
    out.push({ start, end: start + m[0].length, deviceId: m[1]! });
  }
  return out;
}

/** The device ids `text` names, each once, in order of first mention. */
export function mentionedDevices(text: string): string[] {
  const out: string[] = [];
  for (const t of scanDeviceHandles(text)) if (!out.includes(t.deviceId)) out.push(t.deviceId);
  return out;
}

/** A device pill's label when the device isn't known (any more): its id. */
export function fallbackDeviceLabel(deviceId: string): string {
  return deviceId;
}

/** A device pill's label (without the `@`): its name in `devices`, else its id. */
export function deviceLabel(devices: readonly { deviceId: string; name: string }[], deviceId: string): string {
  return devices.find((d) => d.deviceId === deviceId)?.name || fallbackDeviceLabel(deviceId);
}

export type AnyHandleToken =
  | (HandleToken & { kind: "model" })
  | (AgentHandleToken & { kind: "agent" })
  | (DeviceHandleToken & { kind: "device" });

/** Model, instance and device handles together, in text order. */
export function scanHandles(text: string): AnyHandleToken[] {
  const all: AnyHandleToken[] = [
    ...scanModelHandles(text).map((t) => ({ ...t, kind: "model" as const })),
    ...scanAgentHandles(text).map((t) => ({ ...t, kind: "agent" as const })),
    ...scanDeviceHandles(text).map((t) => ({ ...t, kind: "device" as const })),
  ];
  return all.sort((a, b) => a.start - b.start);
}

/**
 * An instance's pill label: `Subagent #<n>`, numbered from 1 in spawn order
 * (`createdAt`) among the session's subagents; `Subagent` when it isn't listed.
 */
export function instanceLabel(subagents: readonly { id: string; createdAt: string }[], subagentId: string): string {
  const ordered = [...subagents].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const ix = ordered.findIndex((s) => s.id === subagentId);
  return ix >= 0 ? `Subagent #${ix + 1}` : "Subagent";
}

// ---------------------------------------------------------------------------
// Display text (labels) <-> canonical text (handles)
// ---------------------------------------------------------------------------

/** An atomic pill in display text: `@<label>` at [start, end). */
export interface Pill {
  start: number;
  end: number;
  /** The handle it stands for (`@model:"…"`). */
  handle: string;
}

export interface DisplayText {
  text: string;
  pills: Pill[];
}

/**
 * Canonical text → what an editor shows (`@Opus 5.5`, `@Subagent #1`,
 * `@coi-sim`) plus the pills over it. Instance handles read `@Subagent`
 * without `instanceLabelFor`; device handles read their id without `deviceLabelFor`.
 */
export function toDisplay(
  text: string,
  labelFor: (h: ModelHandle) => string,
  instanceLabelFor: (subagentId: string) => string = () => "Subagent",
  deviceLabelFor: (deviceId: string) => string = fallbackDeviceLabel,
): DisplayText {
  const pills: Pill[] = [];
  let out = "";
  let at = 0;
  for (const t of scanHandles(text)) {
    out += text.slice(at, t.start);
    const label =
      t.kind === "model" ? labelFor(t.handle) : t.kind === "agent" ? instanceLabelFor(t.subagentId) : deviceLabelFor(t.deviceId);
    const shown = `@${label}`;
    pills.push({ start: out.length, end: out.length + shown.length, handle: text.slice(t.start, t.end) });
    out += shown;
    at = t.end;
  }
  out += text.slice(at);
  return { text: out, pills };
}

/** Display text + pills → the canonical text to send or save (each pill back to its handle). */
export function toCanonical(text: string, pills: readonly Pill[]): string {
  let out = "";
  let at = 0;
  for (const p of [...pills].sort((a, b) => a.start - b.start)) {
    if (p.start < at || p.end > text.length) continue;
    out += text.slice(at, p.start) + p.handle;
    at = p.end;
  }
  return out + text.slice(at);
}

/** Inserts a pill for `handle` (shown as `@label`) over [start, end), plus a space after it. */
export function insertPill(
  d: DisplayText,
  start: number,
  end: number,
  handle: string,
  label: string,
): DisplayText & { cursor: number } {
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
  return { text, pills, cursor: start + shown.length + 1 };
}

/** The pill `ix` sits strictly inside, if any. */
export function pillAround(pills: readonly Pill[], ix: number): Pill | undefined {
  return pills.find((p) => ix > p.start && ix < p.end);
}

/** Moves `ix` out of any pill, toward `prefer` ("start" or "end"; default the nearer edge). */
export function snapOutOfPill(pills: readonly Pill[], ix: number, prefer?: "start" | "end"): number {
  const p = pillAround(pills, ix);
  if (!p) return ix;
  if (prefer === "start") return p.start;
  if (prefer === "end") return p.end;
  return ix - p.start <= p.end - ix ? p.start : p.end;
}

/**
 * Widens an edit range so it never cuts a pill: any pill it touches inside is
 * taken whole. An empty range inside a pill moves to the pill's end.
 */
export function widenToPills(pills: readonly Pill[], start: number, end: number): { start: number; end: number } {
  if (start === end) {
    const p = pillAround(pills, start);
    return p ? { start: p.end, end: p.end } : { start, end };
  }
  let s = start;
  let e = end;
  for (const p of pills) {
    if (p.end > s && p.start < e) {
      s = Math.min(s, p.start);
      e = Math.max(e, p.end);
    }
  }
  return { start: s, end: e };
}

/** The range a backspace (or `forward` delete) removes when it lands on a pill edge, else null. */
export function pillDeleteRange(pills: readonly Pill[], cursor: number, forward: boolean): { start: number; end: number } | null {
  const p = pills.find((x) => (forward ? x.start === cursor : x.end === cursor) || (cursor > x.start && cursor < x.end));
  return p ? { start: p.start, end: p.end } : null;
}

/**
 * Applies a replacement of [start, end) by `insert` to display text, keeping
 * pills atomic (a cut pill goes whole; typing inside one lands after it).
 */
export function replaceDisplay(d: DisplayText, start: number, end: number, insert: string): DisplayText & { cursor: number } {
  const r = widenToPills(d.pills, start, end);
  const text = d.text.slice(0, r.start) + insert + d.text.slice(r.end);
  const delta = insert.length - (r.end - r.start);
  const pills = d.pills
    .filter((p) => p.end <= r.start || p.start >= r.end)
    .map((p) => (p.start >= r.end ? { ...p, start: p.start + delta, end: p.end + delta } : p));
  return { text, pills, cursor: r.start + insert.length };
}

/**
 * For editors that only report the new value (a textarea): works out what
 * changed between `prev.text` and `next` (using the caret after the edit to
 * place it) and keeps pills atomic, as replaceDisplay does. Returns the text
 * the editor should now hold (it differs from `next` when a pill was cut).
 */
export function reconcilePills(prev: DisplayText, next: string, caretAfter?: number): DisplayText & { cursor: number } {
  const a = prev.text;
  if (a === next) return { text: a, pills: prev.pills, cursor: caretAfter ?? next.length };
  let p = 0;
  const maxP = Math.min(a.length, next.length);
  while (p < maxP && a[p] === next[p]) p++;
  if (caretAfter !== undefined) p = Math.min(p, caretAfter);
  let s = 0;
  const maxS = Math.min(a.length, next.length) - p;
  while (s < maxS && a[a.length - 1 - s] === next[next.length - 1 - s]) s++;
  if (caretAfter !== undefined) s = Math.min(s, Math.max(0, next.length - caretAfter));
  const oldEnd = a.length - s;
  const inserted = next.slice(p, next.length - s);
  return replaceDisplay(prev, p, oldEnd, inserted);
}
