// The prose lab page (#prose-lab, owner only): the Discord writing guide on the
// left, a simulated Discord conversation on the right. Every answer is a real
// turn in a hidden daemon session (proseLab.run) written by the guide as it is
// in the editor; the page follows that session's events while it runs, then
// asks how the Discord adapter would post it (proseLab.preview).
import { computed, signal } from "@preact/signals";
import { clampReasoning, mentionFor, type ReasoningLevel } from "../lib/composer.ts";
import {
  basisOf,
  historyBefore,
  labSessionIds,
  newRunId,
  parseTurns,
  proseTag,
  serializeTurns,
  type LabTool,
  type LabTurn,
  type LabVariant,
} from "../lib/prose-lab.ts";
import type { DaemonEvent, ModelInfo, ProseLabInfo, ProseLabPreview, ProseLabRunResult } from "../lib/protocol.ts";
import { modelLabel } from "@teacode/protocol/mentions";
import { navigateToHash, PROSE_LAB_HASH } from "../lib/routing.ts";
import { chatModels, closeDiscordSheet } from "./discord.ts";
import { principal, rpc, showToast } from "./store.ts";

const DRAFT_KEY = "teacode.proseLab.draft";
const TURNS_KEY = "teacode.proseLab.turns";
const SETTINGS_KEY = "teacode.proseLab.settings";

function readKey(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Private mode or full: the lab still works, it just forgets.
  }
}

interface LabSettings {
  /** `provider/id` */
  model?: string;
  reasoning?: ReasoningLevel;
  speaker?: string;
}

function readSettings(): LabSettings {
  try {
    return (JSON.parse(readKey(SETTINGS_KEY) ?? "{}") as LabSettings) ?? {};
  } catch {
    return {};
  }
}

/** `proseLab.get`: the guide as the source file has it (or the embedded one). */
export const labInfo = signal<ProseLabInfo | null>(null);
export const labError = signal<string | null>(null);
/** The guide in the editor; runs use it, saved or not. Kept between visits. */
export const proseDraft = signal<string | null>(typeof window === "undefined" ? null : readKey(DRAFT_KEY));
export const proseDirty = computed(() => labInfo.value !== null && proseDraft.value !== null && proseDraft.value !== labInfo.value.prose);
export const labSaving = signal(false);

export const labTurns = signal<LabTurn[]>(typeof window === "undefined" ? [] : parseTurns(readKey(TURNS_KEY)));
export const labSettings = signal<LabSettings>(typeof window === "undefined" ? {} : readSettings());

/** The model runs use: the one picked, else the first that can chat. */
export const labModel = computed<ModelInfo | null>(() => {
  const all = chatModels.value;
  const key = labSettings.value.model;
  return all.find((m) => `${m.provider}/${m.id}` === key) ?? all[0] ?? null;
});
export const labReasoning = computed<ReasoningLevel | undefined>(() =>
  labModel.value ? clampReasoning(labModel.value, labSettings.value.reasoning) : undefined,
);
/** Who speaks in the simulated channel (the owner, unless renamed). */
export const labSpeaker = computed(() => labSettings.value.speaker?.trim() || principal.value?.name || "You");
export const labBusy = computed(() => labTurns.value.some((t) => t.variants.some((v) => v.status === "running")));

export function setLabSettings(patch: Partial<LabSettings>): void {
  labSettings.value = { ...labSettings.value, ...patch };
  writeKey(SETTINGS_KEY, JSON.stringify(labSettings.value));
}

export function setProseDraft(text: string): void {
  proseDraft.value = text;
  // Nothing to keep when it matches the file.
  writeKey(DRAFT_KEY, labInfo.value && text === labInfo.value.prose ? null : text);
}

function setTurns(next: LabTurn[]): void {
  labTurns.value = next;
  writeKey(TURNS_KEY, next.length ? serializeTurns(next) : null);
}

export function openProseLab(): void {
  closeDiscordSheet();
  navigateToHash(PROSE_LAB_HASH);
}

export async function loadProseLab(): Promise<void> {
  try {
    const info = await rpc.call<ProseLabInfo>("proseLab.get", {});
    labInfo.value = info;
    labError.value = null;
    if (proseDraft.value === null) proseDraft.value = info.prose;
  } catch (err) {
    labError.value = err instanceof Error ? err.message : "Could not load the writing guide.";
  }
}

export async function saveProse(): Promise<void> {
  const text = proseDraft.value;
  if (text === null || labSaving.value) return;
  labSaving.value = true;
  try {
    labInfo.value = await rpc.call<ProseLabInfo>("proseLab.save", { prose: text });
    setProseDraft(text);
    showToast("Saved prose.md");
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not save.");
  } finally {
    labSaving.value = false;
  }
}

export function revertProse(): void {
  if (labInfo.value) setProseDraft(labInfo.value.prose);
}

// --- runs -------------------------------------------------------------------

interface LiveRun {
  /** Each reply section's text so far, in the order they began. */
  sections: Map<string, string>;
  tools: Map<string, LabTool>;
  /** turn.finished came before proseLab.run answered. */
  finished: boolean;
  settle: () => void;
}

/** Runs being followed, by session id. */
const live = new Map<string, LiveRun>();

/** `persist` off for streamed text: the conversation is kept as runs start and end, not on every delta. */
function patchVariant(sessionId: string, patch: Partial<LabVariant>, persist = true): void {
  const next = labTurns.value.map((t) =>
    t.variants.some((v) => v.sessionId === sessionId)
      ? { ...t, variants: t.variants.map((v) => (v.sessionId === sessionId ? { ...v, ...patch } : v)) }
      : t,
  );
  if (persist) setTurns(next);
  else labTurns.value = next;
}

function variantOf(sessionId: string): LabVariant | undefined {
  for (const t of labTurns.value) for (const v of t.variants) if (v.sessionId === sessionId) return v;
  return undefined;
}

/** Answer turn `i` again (a new variant) with the guide and model as they are now. Resolves once it's done. */
export async function runTurn(i: number): Promise<void> {
  const turns = labTurns.value;
  const turn = turns[i];
  const model = labModel.value;
  const prose = proseDraft.value ?? labInfo.value?.prose;
  if (!turn || prose === undefined || prose === null) return;
  if (!model) {
    showToast("Pick a model first.");
    return;
  }
  const history = historyBefore(turns, i);
  if (!history) {
    showToast("The earlier messages need an answer first.");
    return;
  }
  const sessionId = newRunId();
  const variant: LabVariant = {
    id: sessionId,
    sessionId,
    model: { provider: model.provider, id: model.id, label: modelLabel(model), ...(labReasoning.value ? { reasoning: labReasoning.value } : {}) },
    prose: { tag: proseTag(prose), saved: prose === labInfo.value?.prose },
    createdAt: new Date().toISOString(),
    status: "running",
    text: "",
    tools: [],
    basis: basisOf(turns, i),
  };
  setTurns(turns.map((t, j) => (j === i ? { ...t, variants: [...t.variants, variant], selected: t.variants.length } : t)));

  const done = new Promise<void>((settle) => live.set(sessionId, { sections: new Map(), tools: new Map(), finished: false, settle }));
  try {
    // Followed before it starts, so no event of the turn is missed.
    await rpc.call("session.subscribe", { id: sessionId });
    const res = await rpc.call<ProseLabRunResult>("proseLab.run", {
      sessionId,
      prose,
      model: mentionFor(model, labReasoning.value),
      history,
      message: turn.user,
      author: { name: labSpeaker.value },
    });
    patchVariant(sessionId, { turnId: res.turnId });
    if (live.get(sessionId)?.finished) void finishRun(sessionId);
  } catch (err) {
    failRun(sessionId, err instanceof Error ? err.message : "The run failed.");
  }
  return done;
}

async function finishRun(sessionId: string): Promise<void> {
  const v = variantOf(sessionId);
  if (!v?.turnId) return;
  try {
    const preview = await rpc.call<ProseLabPreview>("proseLab.preview", { sessionId, turnId: v.turnId });
    patchVariant(sessionId, { status: "done", text: preview.markdown, preview, tools: [] });
  } catch (err) {
    patchVariant(sessionId, { status: "error", error: err instanceof Error ? err.message : "No preview." });
  }
  endRun(sessionId);
}

function failRun(sessionId: string, error: string): void {
  patchVariant(sessionId, { status: "error", error });
  endRun(sessionId);
}

function endRun(sessionId: string): void {
  const run = live.get(sessionId);
  live.delete(sessionId);
  rpc.call("session.unsubscribe", { id: sessionId }).catch(() => {});
  run?.settle();
}

/** The live text and tools of a run, onto its variant. */
function showLive(sessionId: string, run: LiveRun): void {
  patchVariant(sessionId, {
    text: [...run.sections.values()].map((s) => s.trim()).filter(Boolean).join("\n\n"),
    tools: [...run.tools.values()],
  }, false);
}

/**
 * A lab run's events (true: handled here, the rest of the page never sees
 * them, so the hidden session never reaches its lists).
 */
export function applyProseLabEvent(event: DaemonEvent): boolean {
  const sessionId = "sessionId" in event ? event.sessionId : event.type === "session.updated" ? event.session.id : null;
  if (!sessionId) return false;
  const run = live.get(sessionId);
  if (!run) return labSessionIds(labTurns.value).includes(sessionId);
  const main = !("subagentId" in event) || !event.subagentId;
  switch (event.type) {
    case "section.delta":
      if (!main) return true;
      run.sections.set(event.sectionId, (run.sections.get(event.sectionId) ?? "") + event.delta);
      showLive(sessionId, run);
      return true;
    case "section.updated":
      if (event.section.subagentId) return true;
      run.sections.set(event.section.id, event.section.content);
      showLive(sessionId, run);
      return true;
    case "section.dropped":
      if (!main) return true;
      run.sections.delete(event.sectionId);
      showLive(sessionId, run);
      return true;
    case "tool.started":
    case "tool.finished":
      if (!main) return true;
      run.tools.set(event.tool.id, { id: event.tool.id, title: event.tool.title || event.tool.tool, status: event.tool.status });
      showLive(sessionId, run);
      return true;
    case "turn.finished":
      if (!main) return true;
      run.finished = true;
      if (variantOf(sessionId)?.turnId) void finishRun(sessionId);
      return true;
    default:
      return true;
  }
}

// --- the conversation ------------------------------------------------------

export async function sendLabMessage(text: string): Promise<void> {
  const user = text.trim();
  if (!user) return;
  setTurns([...labTurns.value, { id: newRunId(), user, variants: [], selected: 0 }]);
  await runTurn(labTurns.value.length - 1);
}

/** Change a message: its answers (and later ones) show as stale until run again. */
export function editLabMessage(i: number, text: string): void {
  const user = text.trim();
  if (!user) return;
  setTurns(labTurns.value.map((t, j) => (j === i ? { ...t, user } : t)));
}

export function selectVariant(i: number, index: number): void {
  setTurns(
    labTurns.value.map((t, j) => (j === i && index >= 0 && index < t.variants.length ? { ...t, selected: index } : t)),
  );
}

/** Answer turn `from` and every one after it again, in order, each going on from the new answers. */
export async function regenerateFrom(from: number): Promise<void> {
  for (let i = from; i < labTurns.value.length; i++) {
    await runTurn(i);
    if (labTurns.value[i] && labTurns.value[i]!.variants[labTurns.value[i]!.selected]?.status !== "done") return;
  }
}

/** Drop a message and the answers after it go on without it. */
export function removeLabTurn(i: number): void {
  const gone = labTurns.value[i];
  if (!gone) return;
  setTurns(labTurns.value.filter((_, j) => j !== i));
  void discard(gone.variants.map((v) => v.sessionId));
}

/** Discard the conversation and its sessions. */
export async function clearLab(): Promise<void> {
  const ids = labSessionIds(labTurns.value);
  for (const id of [...live.keys()]) endRun(id);
  setTurns([]);
  await discard(ids);
}

async function discard(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await rpc.call("proseLab.discard", { sessionIds: ids }).catch(() => {});
}
