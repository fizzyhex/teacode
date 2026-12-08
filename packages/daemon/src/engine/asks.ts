import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../storage/atomic-write.ts";
import { join } from "node:path";
import {
  askAnswerProblems,
  AskInfoSchema,
  splitAskAnswer,
  type AskAnswers,
  type AskInfo,
  type AskNotes,
  type AskQuestion,
  type DaemonEvent,
} from "@teacode/protocol";
import { getSessionChatDir, isSafeId, toDisplayPath, type StoragePaths } from "../storage/paths.ts";
import { formatNote } from "../context/system-prompt.ts";

/**
 * Questions agents put to the user (`tc ask`, Claude's AskUserQuestion).
 *
 * Each ask is a Markdown file next to the session's responses,
 * `<session>[/sub-<id>]/ask-<id>.md`: front-matter holds the state (one JSON
 * value per key, which is also YAML), the body is a readable copy of the
 * questions and, once given, the answers. Pending asks survive a restart:
 * they are read back from disk when the session is next opened.
 */

/** A file name that is an ask, not a response section. */
export const ASK_FILE_RE = /^ask-([a-z0-9]{4,16})\.md$/;

const ASK_ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
/** How long after a long-poll ends its caller still counts as waiting (the gap before its next poll). */
const WAIT_GRACE_MS = 5_000;

export interface AskServiceHooks {
  emit(event: DaemonEvent): void;
  /**
   * An ask was answered or dismissed. `waited`: someone was blocked on it
   * (a `tc ask` still running, Claude's own question tool) and has the answer.
   */
  onResolved(ask: AskInfo, waited: boolean): void | Promise<void>;
}

export class AskError extends Error {}

export class AskService {
  private readonly sessions = new Map<string, Promise<Map<string, AskInfo>>>();
  private readonly waiters = new Map<string, Set<(ask: AskInfo) => void>>();
  private readonly lastWaitAt = new Map<string, number>();
  /** Sessions whose asks are in memory, for the sync pending count. */
  private readonly loadedNow = new Map<string, Map<string, AskInfo>>();

  constructor(
    private readonly paths: StoragePaths,
    private readonly hooks: AskServiceHooks,
  ) {}

  // ---- Reading -------------------------------------------------------------

  private load(sessionId: string): Promise<Map<string, AskInfo>> {
    let loaded = this.sessions.get(sessionId);
    if (!loaded) {
      loaded = this.readFromDisk(sessionId)
        .catch(() => new Map<string, AskInfo>())
        .then((map) => {
          if (this.sessions.get(sessionId) === loaded) this.loadedNow.set(sessionId, map);
          return map;
        });
      this.sessions.set(sessionId, loaded);
    }
    return loaded;
  }

  private async readFromDisk(sessionId: string): Promise<Map<string, AskInfo>> {
    const map = new Map<string, AskInfo>();
    const root = getSessionChatDir(this.paths, sessionId);
    const dirs: Array<{ dir: string; subagentId?: string }> = [{ dir: root }];
    for (const ent of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (ent.isDirectory() && ent.name.startsWith("sub-") && isSafeId(ent.name.slice(4))) {
        dirs.push({ dir: join(root, ent.name), subagentId: ent.name.slice(4) });
      }
    }
    for (const { dir, subagentId } of dirs) {
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!ASK_FILE_RE.test(name)) continue;
        const file = join(dir, name);
        const ask = parseAskFile(await readFile(file, "utf8").catch(() => ""), {
          sessionId,
          subagentId,
          path: toDisplayPath(this.paths, file),
        });
        if (ask) map.set(ask.id, ask);
      }
    }
    return map;
  }

  /** Every ask of the session and its subagents, oldest first. */
  async list(sessionId: string): Promise<AskInfo[]> {
    const map = await this.load(sessionId);
    return [...map.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(sessionId: string, askId: string): Promise<AskInfo | null> {
    return (await this.load(sessionId)).get(normalizeAskId(askId)) ?? null;
  }

  /** Pending asks among those already loaded (the session's been opened since the daemon started). */
  pendingCount(sessionId: string): number {
    const loaded = this.loadedNow.get(sessionId);
    if (!loaded) return 0;
    let n = 0;
    for (const a of loaded.values()) if (a.status === "pending") n++;
    return n;
  }

  /** Forget a deleted session. */
  drop(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.loadedNow.delete(sessionId);
  }

  absolutePath(ask: Pick<AskInfo, "sessionId" | "subagentId" | "id">): string {
    return join(getSessionChatDir(this.paths, ask.sessionId, ask.subagentId), `ask-${ask.id}.md`);
  }

  // ---- Writing -------------------------------------------------------------

  async create(opts: {
    sessionId: string;
    subagentId?: string;
    questions: AskQuestion[];
    background?: boolean;
    agent?: string;
  }): Promise<AskInfo> {
    const map = await this.load(opts.sessionId);
    let id = newAskId();
    while (map.has(id)) id = newAskId();
    const base = { sessionId: opts.sessionId, subagentId: opts.subagentId || undefined, id };
    const ask: AskInfo = {
      id,
      sessionId: opts.sessionId,
      ...(base.subagentId ? { subagentId: base.subagentId } : {}),
      questions: opts.questions,
      status: "pending",
      background: Boolean(opts.background),
      ...(opts.agent ? { agent: opts.agent } : {}),
      createdAt: new Date().toISOString(),
      path: toDisplayPath(this.paths, this.absolutePath(base)),
    };
    await this.save(ask);
    map.set(id, ask);
    // A blocking `tc ask` polls for its answer right away.
    if (!ask.background) this.lastWaitAt.set(waitKey(ask), Date.now());
    this.hooks.emit({ type: "ask.created", sessionId: ask.sessionId, ask });
    return ask;
  }

  async answer(opts: {
    sessionId: string;
    askId: string;
    answers: AskAnswers;
    notes?: AskNotes;
    by?: string;
  }): Promise<AskInfo> {
    const current = await this.requirePending(opts.sessionId, opts.askId);
    const answers: AskAnswers = {};
    for (const [q, values] of Object.entries(opts.answers)) {
      const cleaned = [...new Set(values.map((v) => v.trim()).filter(Boolean))];
      if (cleaned.length > 0) answers[q] = cleaned;
    }
    const problems = askAnswerProblems(current.questions, answers);
    if (problems.length > 0) throw new AskError(problems.join("\n"));
    const notes: AskNotes = {};
    for (const [q, note] of Object.entries(opts.notes ?? {})) {
      if (note.trim() && current.questions.some((x) => x.question === q)) notes[q] = note.trim();
    }
    const ask: AskInfo = {
      ...current,
      status: "answered",
      answers,
      ...(Object.keys(notes).length > 0 ? { notes } : {}),
      resolvedAt: new Date().toISOString(),
      ...(opts.by ? { resolvedBy: opts.by } : {}),
    };
    await this.resolve(ask, "ask.answered");
    return ask;
  }

  async dismiss(opts: { sessionId: string; askId: string; reason?: string; by?: string }): Promise<AskInfo> {
    const current = await this.requirePending(opts.sessionId, opts.askId);
    const reason = opts.reason?.trim();
    const ask: AskInfo = {
      ...current,
      status: "dismissed",
      resolvedAt: new Date().toISOString(),
      ...(opts.by ? { resolvedBy: opts.by } : {}),
      ...(reason ? { reason } : {}),
    };
    await this.resolve(ask, "ask.updated");
    return ask;
  }

  private async requirePending(sessionId: string, askId: string): Promise<AskInfo> {
    const current = await this.get(sessionId, askId);
    if (!current) throw new AskError(`No question ask-${normalizeAskId(askId)} in this session.`);
    if (current.status !== "pending") throw new AskError(`ask-${current.id} was already ${current.status}.`);
    return current;
  }

  private async resolve(ask: AskInfo, event: "ask.answered" | "ask.updated"): Promise<void> {
    await this.save(ask);
    (await this.load(ask.sessionId)).set(ask.id, ask);
    const key = waitKey(ask);
    const waiting = this.waiters.get(key);
    const waited = Boolean(waiting && waiting.size > 0) || Date.now() - (this.lastWaitAt.get(key) ?? 0) < WAIT_GRACE_MS;
    this.waiters.delete(key);
    this.lastWaitAt.delete(key);
    for (const w of waiting ?? []) w(ask);
    this.hooks.emit({ type: event, sessionId: ask.sessionId, ask });
    await this.hooks.onResolved(ask, waited);
  }

  private async save(ask: AskInfo): Promise<void> {
    const file = this.absolutePath(ask);
    await mkdir(join(file, ".."), { recursive: true });
    // Retried while Windows holds the file (an indexer or antivirus): EPERM on the rename.
    await writeFileAtomic(file, renderAskFile(ask));
  }

  // ---- Waiting -------------------------------------------------------------

  /**
   * The ask once it is no longer pending, or as it stands after `timeoutMs`
   * (callers long-poll) or when `signal` aborts. Null for an unknown ask.
   */
  async wait(sessionId: string, askId: string, timeoutMs: number, signal?: AbortSignal): Promise<AskInfo | null> {
    const current = await this.get(sessionId, askId);
    if (!current || current.status !== "pending") return current;
    const key = waitKey(current);
    return new Promise<AskInfo>((resolve) => {
      let set = this.waiters.get(key);
      if (!set) this.waiters.set(key, (set = new Set()));
      const done = (ask: AskInfo) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        set!.delete(done);
        if (ask.status === "pending") this.lastWaitAt.set(key, Date.now());
        resolve(ask);
      };
      const onAbort = () => done(current);
      const timer = setTimeout(() => done(current), Math.max(0, timeoutMs));
      signal?.addEventListener("abort", onAbort, { once: true });
      set.add(done);
    });
  }
}

function waitKey(ask: Pick<AskInfo, "sessionId" | "id">): string {
  return `${ask.sessionId}:${ask.id}`;
}

function newAskId(): string {
  const bytes = randomBytes(6);
  let id = "";
  for (const b of bytes) id += ASK_ID_ALPHABET[b % ASK_ID_ALPHABET.length];
  return id;
}

/** `ask-k3f9a2` or `k3f9a2` -> `k3f9a2`. */
export function normalizeAskId(raw: string): string {
  return raw.trim().replace(/^ask-/i, "").toLowerCase();
}

// ---------------------------------------------------------------------------
// The .md file
// ---------------------------------------------------------------------------

const FRONT_KEYS = [
  "id",
  "status",
  "background",
  "agent",
  "createdAt",
  "resolvedAt",
  "resolvedBy",
  "reason",
  "questions",
  "answers",
  "notes",
] as const;

export function renderAskFile(ask: AskInfo): string {
  const front = FRONT_KEYS.filter((k) => ask[k] !== undefined).map((k) => `${k}: ${JSON.stringify(ask[k])}`);
  return `---\n${front.join("\n")}\n---\n\n${renderAskMarkdown(ask)}`;
}

function fenceFor(text: string): string {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return fence;
}

/** The readable body: questions, options with previews, then answers once given. */
export function renderAskMarkdown(ask: AskInfo): string {
  const who = ask.agent ? ` from ${ask.agent}` : "";
  const state =
    ask.status === "pending"
      ? "waiting for the user"
      : ask.status === "answered"
        ? `answered${ask.resolvedBy ? ` by ${ask.resolvedBy}` : ""}`
        : `dismissed${ask.resolvedBy ? ` by ${ask.resolvedBy}` : ""}`;
  const out: string[] = [`# ask-${ask.id}: questions${who}`, "", `*${state}*`, ""];
  ask.questions.forEach((q, i) => {
    out.push(`## ${i + 1}. [${q.header}] ${q.question}`, "");
    out.push(q.multiSelect ? "*Pick any.*" : "*Pick one.*", "");
    q.options.forEach((o, oi) => {
      out.push(`${oi + 1}. **${o.label}**${o.description ? `: ${o.description}` : ""}`);
      if (o.preview) {
        const fence = fenceFor(o.preview);
        out.push("", `   ${fence}`, ...o.preview.split(/\r?\n/).map((l) => `   ${l}`), `   ${fence}`, "");
      }
    });
    out.push(`${q.options.length + 1}. **Other**: the user's own answer`, "");
    if (ask.status === "answered") {
      out.push(`**Answer:** ${answerText(q, ask.answers?.[q.question])}`);
      const note = ask.notes?.[q.question];
      if (note) out.push(`**Notes:** ${note}`);
      out.push("");
    }
  });
  if (ask.status === "dismissed") {
    out.push(`**Dismissed** without an answer${ask.reason ? `: ${ask.reason}` : "."}`, "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

function parseAskFile(text: string, where: { sessionId: string; subagentId?: string; path: string }): AskInfo | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const raw: Record<string, unknown> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z]+):\s?(.*)$/.exec(line);
    if (!kv) continue;
    try {
      raw[kv[1]!] = JSON.parse(kv[2]!);
    } catch {
      raw[kv[1]!] = kv[2];
    }
  }
  const parsed = AskInfoSchema.safeParse({
    ...raw,
    sessionId: where.sessionId,
    ...(where.subagentId ? { subagentId: where.subagentId } : {}),
    path: where.path,
  });
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// What the agent reads
// ---------------------------------------------------------------------------

/** One answer as text: `Postgres`, `Auth, Logging`, `Other: "fly.io"`. */
export function answerText(q: AskQuestion, values: string[] | undefined): string {
  const { labels, other } = splitAskAnswer(q, values);
  const parts = [...labels];
  if (other !== undefined) parts.push(`Other: ${JSON.stringify(other)}`);
  return parts.join(", ") || "(none)";
}

/** `tc ask` output once resolved: every question with its answer and notes, keyed by question text. */
export function formatAskResult(ask: AskInfo): string {
  if (ask.status === "pending") return `ask-${ask.id} is still waiting for the user.`;
  if (ask.status === "dismissed") {
    return `ask-${ask.id}: the user dismissed the questions without answering${ask.reason ? `: ${ask.reason}` : "."}`;
  }
  const lines = [`ask-${ask.id}: the user answered.`];
  for (const q of ask.questions) {
    lines.push(`${JSON.stringify(q.question)} = ${answerText(q, ask.answers?.[q.question])}`);
    const note = ask.notes?.[q.question];
    if (note) lines.push(`  notes: ${note.replace(/\s*\n\s*/g, " / ")}`);
  }
  return lines.join("\n");
}

/** One line: `Database: Postgres; Features: Auth, Logging (notes)`. */
export function askSummaryLine(ask: AskInfo): string {
  if (ask.status === "dismissed") return `Dismissed${ask.reason ? `: ${ask.reason}` : " without an answer."}`;
  return ask.questions
    .map((q) => `${q.header}: ${answerText(q, ask.answers?.[q.question])}${ask.notes?.[q.question] ? " (+notes)" : ""}`)
    .join("; ");
}

/** The command that waits for an ask's answers and prints them in full. */
export function askWaitCommand(id: string): string {
  return `tc ask --wait ${id}`;
}

/** The note an agent gets when nobody was waiting on its ask (`--needed-to-continue=false`, or after a restart). */
export function askReadyNote(ask: AskInfo): string {
  const head =
    ask.status === "dismissed"
      ? `ask-${ask.id} was dismissed: ${ask.path}`
      : `Answers to ask-${ask.id} are ready: ${ask.path}`;
  return formatNote(`${head}\n${askSummaryLine(ask)}\nTo print them in full, run: \`${askWaitCommand(ask.id)}\``);
}

/** Claude's AskUserQuestion result: answers keyed by question text, several joined with ", ". */
export function claudeAnswers(ask: AskInfo): Record<string, string> {
  const out: Record<string, string> = {};
  for (const q of ask.questions) {
    const { labels, other } = splitAskAnswer(q, ask.answers?.[q.question]);
    const parts = [...labels, ...(other !== undefined ? [other] : [])];
    const note = ask.notes?.[q.question];
    out[q.question] = `${parts.join(", ")}${note ? ` (notes: ${note})` : ""}`;
  }
  return out;
}
