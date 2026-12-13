// The prose lab: the PWA page where the owner tries the Discord writing guide
// (prose.md) on real turns. Each answer runs in a hidden throwaway session: a
// Discord session (surface "discord") whose system prompt carries the lab's
// copy of the guide, seeded with the conversation so far as finished turns,
// answering a message from a Discord owner author. Nothing else sees these
// sessions (no list, mirror, notification or tip); the page deletes them with
// its conversation, and the daemon deletes those a day old when it starts.
//
// The preview shows how the adapter would post the answer, through the
// adapter's own code (shortReplyLines, chunkDelayMs, renderAnswer, the Details
// footer), not a copy of it.

import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Author,
  Mention,
  ModelInfo,
  ProseLabInfo,
  ProseLabPreview,
  ProseLabRunResult,
  ProseLabTool,
  ToolRunInfo,
} from "@teacode/protocol";
import { ownerName } from "../auth/principal.ts";
import { EMBEDDED_DISCORD_PROSE, formatNote } from "../context/system-prompt.ts";
import type { SessionEngine } from "../engine/session-engine.ts";
import { writeFileAtomic } from "../storage/atomic-write.ts";
import { isSafeId } from "../storage/paths.ts";
import { markTipSent, type SessionMeta } from "../storage/session-store.ts";
import { errorNote, placeDetailsFooter, renderAnswer, type TurnSummary } from "./answer.ts";
import { chunkDelayMs, shortReplyLines } from "./chunks.ts";
import { turnTools } from "./details.ts";
import { interimReplyIds } from "../storage/step-replies.ts";
import { plainName } from "./proxy/format.ts";
import { DISCORD_TIP } from "./proxy/index.ts";
import { turnSummaryLine } from "./render/markdown-v2.ts";

/** Lab sessions older than this go when the daemon starts. */
const MAX_AGE_MS = 24 * 60 * 60_000;
/** As the adapter waits after turn.finished, so late section writes land. */
const DEFAULT_SETTLE_MS = 400;
/** How long a run may take to start its turn. */
const START_TIMEOUT_MS = 60_000;

const sectionSeq = (id: string): number | null => {
  const m = /^response-(\d+)$/.exec(id);
  return m ? Number.parseInt(m[1]!, 10) : null;
};

const lf = (text: string): string => text.replace(/\r\n/g, "\n");

/** prose.md beside this module: there when the daemon runs from source, not in the compiled one. */
function defaultSourcePath(): string | null {
  try {
    const path = resolve(dirname(fileURLToPath(import.meta.url)), "prose.md");
    return existsSync(path) ? path : null;
  } catch {
    return null;
  }
}

/**
 * What a lab message's context note says: a fixed channel, as a real channel
 * message's note would name it (no ids: there is no channel to act on), and
 * the Discord tip once, as in any Discord session.
 */
export function labContextNote(author: Pick<Author, "name">): { note: string; tip: string } {
  return { note: `Discord #prose-lab in Prose lab · from ${plainName(author.name, "someone")}`, tip: DISCORD_TIP };
}

export interface ProseLabRunParams {
  /** The run's session id, picked by the client so it can subscribe first; default: a new one. */
  sessionId?: string;
  prose: string;
  model: Mention;
  history: { user: string; assistant: string }[];
  message: string;
  author?: { name: string };
}

export interface ProseLabOptions {
  engine: SessionEngine;
  /** The guide's source file. Default: prose.md beside this module, when it exists. Tests give a temp file. */
  sourcePath?: string | null;
  /** Folders an answer's local pictures may not come from (as the adapter's). */
  denyRoots: string[];
  settleMs?: number;
}

export class ProseLab {
  private readonly sourcePath: string | null;

  constructor(private readonly opts: ProseLabOptions) {
    this.sourcePath = opts.sourcePath !== undefined ? opts.sourcePath : defaultSourcePath();
    opts.engine.setLabContextNoteProvider(async ({ author }) => labContextNote(author));
  }

  /** Remember the lab sessions a previous run left, and delete those a day old. */
  async start(now = Date.now()): Promise<void> {
    const { engine } = this.opts;
    const dirs = await readdir(engine.store.paths.chatRoot).catch(() => [] as string[]);
    for (const dir of dirs) {
      if (!isSafeId(dir)) continue;
      const meta = await engine.store.loadMeta(dir).catch(() => null);
      if (!meta?.lab) continue;
      engine.markLabSession(meta.id);
      if (now - Date.parse(meta.createdAt) > MAX_AGE_MS) await engine.deleteSession(meta.id).catch(() => {});
    }
  }

  /** The guide from its source file (LF line endings), or the embedded one without a source file. */
  get(): ProseLabInfo {
    const path = this.sourcePath;
    const prose = path && existsSync(path) ? readFileSync(path, "utf8") : EMBEDDED_DISCORD_PROSE;
    return { prose: lf(prose), path, embedded: lf(EMBEDDED_DISCORD_PROSE) };
  }

  /** Write the source file in the line endings it has. */
  async save(prose: string): Promise<ProseLabInfo> {
    const path = this.sourcePath;
    if (!path) {
      throw new Error(
        "This daemon runs compiled, so it has no prose.md to save to. Copy the guide into packages/daemon/src/discord/prose.md instead.",
      );
    }
    const current = existsSync(path) ? readFileSync(path, "utf8") : "";
    const eol = current.includes("\r\n") ? "\r\n" : "\n";
    await writeFileAtomic(path, lf(prose).replace(/\n/g, eol));
    return this.get();
  }

  /** Start a run: a new lab session, seeded with `history`, answering `message`. */
  async run(p: ProseLabRunParams): Promise<ProseLabRunResult> {
    const { engine } = this.opts;
    const resolved = engine.registry.resolveMention(p.model);
    if (!resolved) throw new Error(`${p.model.agent} isn't available.`);
    const unavailable = engine.registry.unavailableReason(resolved.model);
    if (unavailable) throw new Error(unavailable);
    if (p.sessionId && (await engine.store.loadMeta(p.sessionId))) throw new Error("That session id is taken.");
    // The owner, writing on Discord.
    const author: Author = { id: "owner", kind: "owner", name: plainName(p.author?.name, ownerName()), via: "discord" };
    const session = await engine.createSession({ title: "Prose lab", id: p.sessionId, lab: { prose: lf(p.prose) } });
    try {
      await this.seed(session.id, p.history, author, resolved.model);
      const turnId = await this.submit(session.id, p.message, p.model, author);
      return { sessionId: session.id, turnId };
    } catch (err) {
      await engine.deleteSession(session.id).catch(() => {});
      throw err;
    }
  }

  /**
   * The earlier exchanges as finished turns, written as the engine writes them:
   * the built-in loop reads them as its messages, and a vendor agent (with no
   * conversation of its own for this session) gets them replayed in its first
   * prompt, as for any session it joins late.
   */
  private async seed(sessionId: string, history: ProseLabRunParams["history"], author: Author, model: ModelInfo): Promise<void> {
    if (history.length === 0) return;
    const { store } = this.opts.engine;
    const label = `${model.provider}/${model.id}`;
    const { note, tip } = labContextNote(author);
    for (const [i, h] of history.entries()) {
      const at = new Date().toISOString();
      // As the engine sends a Discord message on: its context note, and the tip with the first.
      const agentText = [h.user, formatNote(note), ...(i === 0 ? [formatNote(tip)] : [])].join("\n\n");
      await store.appendLog(sessionId, { type: "user", text: h.user, agentText, mentions: [], author });
      await store.appendLog(sessionId, { type: "assistant", agent: model.agentAlias, model: label, text: h.assistant });
      await store.appendLog(sessionId, { type: "turn", turnId: `lab-seed-${i + 1}`, startedAt: at, finishedAt: at, durationMs: 0, model: label });
    }
    const meta = await store.loadMeta(sessionId);
    if (meta) {
      markTipSent(meta, "discordTipSent", await store.contextWindowId(sessionId));
      await store.saveMeta(meta);
    }
  }

  /** Send the message; resolves with the turn's id once it starts. */
  private async submit(sessionId: string, text: string, model: Mention, author: Author): Promise<string> {
    const { engine } = this.opts;
    let off = (): void => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The run didn't start.")), START_TIMEOUT_MS);
      off = engine.onEvent((e) => {
        if (e.type === "turn.started" && e.sessionId === sessionId && !e.subagentId) resolve(e.turnId);
      });
    });
    started.catch(() => {});
    try {
      const { done } = await engine.submitChat({ sessionId, text, mentions: [model], author });
      done.catch(() => {});
      // A turn that fails before it starts rejects `done`.
      return await Promise.race([started, done.then(() => started)]);
    } finally {
      off();
      clearTimeout(timer);
    }
  }

  /** How the adapter would post a finished run's answer. */
  async preview(sessionId: string, turnId: string): Promise<ProseLabPreview> {
    const { engine } = this.opts;
    const meta = await this.labMeta(sessionId);
    const turn = engine.store.reconstructTurns(await engine.store.readLog(sessionId)).find((t) => t.id === turnId);
    if (!turn?.finishedAt) throw new Error("That run hasn't finished yet.");
    const wait = Date.parse(turn.finishedAt) + (this.opts.settleMs ?? DEFAULT_SETTLE_MS) - Date.now();
    if (wait > 0) await Bun.sleep(wait);

    // The answer as the adapter reads it: the main agent's replies, in order, a vendor agent's text before its tools left out.
    const interim = interimReplyIds(await engine.store.readLog(sessionId));
    const markdown = (await engine.store.listSections(sessionId))
      .filter((s) => !s.subagentId && sectionSeq(s.id) !== null && !interim.has(s.id))
      .sort((a, b) => sectionSeq(a.id)! - sectionSeq(b.id)!)
      .map((s) => s.content.trim())
      .filter(Boolean)
      .join("\n\n");
    const details = await turnTools(engine.store, sessionId, turnId);
    const tools = details?.tools ?? [];
    const durationMs = turn.durationMs ?? details?.durationMs ?? 0;
    const summary: TurnSummary = { sessionId, turnId, durationMs, toolCalls: tools.length, ...(turn.error ? { error: turn.error } : {}) };
    const base = {
      markdown,
      toolCalls: tools.length,
      durationMs,
      summary: turnSummaryLine(durationMs, tools.length),
      tools: tools.map(toolOf),
      ...(turn.error ? { error: turn.error } : {}),
    };

    const lines = markdown && !turn.error ? shortReplyLines(markdown) : null;
    if (lines) return { ...base, kind: "lines", lines, delaysMs: lines.map((l, i) => (i === 0 ? 0 : chunkDelayMs(l.length))) };
    if (!markdown) return { ...base, kind: "v2", messages: turn.error ? [{ components: [errorNote(turn.error)], files: [] }] : [] };

    const rendered = renderAnswer(markdown, { cwd: meta.cwd, denyRoots: this.opts.denyRoots });
    const messages = rendered.messages.map((m) => ({
      components: m.components,
      files: [...m.attachments.map((a) => a.name), ...m.rasterJobs.map((j) => j.name)],
    }));
    if (rendered.overflow) messages[messages.length - 1]?.files.push("response.md");
    const { footer, separate } = placeDetailsFooter(messages, summary);
    if (footer && separate) messages.push({ components: [footer], files: [] });
    return { ...base, kind: "v2", messages: messages.filter((m) => m.components.length > 0 || m.files.length > 0) };
  }

  /** Delete lab sessions; ids that aren't one are left alone. */
  async discard(sessionIds: string[]): Promise<{ discarded: number }> {
    const { engine } = this.opts;
    let discarded = 0;
    for (const id of sessionIds) {
      const meta = isSafeId(id) ? await engine.store.loadMeta(id).catch(() => null) : null;
      if (!meta?.lab) continue;
      await engine.deleteSession(id);
      discarded++;
    }
    return { discarded };
  }

  private async labMeta(sessionId: string): Promise<SessionMeta> {
    const meta = isSafeId(sessionId) ? await this.opts.engine.store.loadMeta(sessionId).catch(() => null) : null;
    if (!meta?.lab) throw new Error("That isn't a prose lab run.");
    return meta;
  }
}

function toolOf(t: ToolRunInfo): ProseLabTool {
  const ms = t.finishedAt ? Date.parse(t.finishedAt) - Date.parse(t.startedAt) : Number.NaN;
  return {
    title: t.title || t.tool,
    status: t.status,
    ...(t.command ? { command: t.command } : {}),
    ...(Number.isFinite(ms) ? { durationMs: ms } : {}),
  };
}
