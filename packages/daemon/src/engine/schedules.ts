import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  Author,
  FileRef,
  MediaAttachmentInput,
  Mention,
  ScheduledMessage,
  ScheduleState,
  ScheduleTrigger,
} from "@teacode/protocol";
import { getSessionChatDir, isSafeId, type StoragePaths } from "../storage/paths.ts";
import { writePrivateFileAtomic } from "../auth/tokens.ts";

/** What `chat.send` carries besides its routing (session, subagent, schedule). */
export interface ChatSendPayload {
  text: string;
  mentions?: Mention[];
  attachments?: MediaAttachmentInput[];
  files?: FileRef[];
  editedFiles?: string[];
  cwd?: string | null;
}

/** A scheduled message as persisted: the full send payload, so it survives restarts. */
export interface ScheduledSend {
  id: string;
  author: Author;
  createdAt: string;
  trigger: ScheduleTrigger;
  fireAt?: string;
  state: "waiting" | "missed";
  payload: ChatSendPayload;
  /** usageReset: whose limits to watch, fixed when scheduled (the trigger may omit the agent). */
  usageAgent?: Mention;
}

interface ScheduleRecord {
  subagentId?: string;
  paused: boolean;
  items: ScheduledSend[];
}

interface ScheduleFile {
  schedules: ScheduleRecord[];
}

/** The phase-1 queue file, read once to carry its items over as turnEnd schedules. */
interface LegacyQueueFile {
  queues?: Array<{
    subagentId?: string;
    items?: Array<{ id?: string; author?: Author; createdAt?: string; payload?: ChatSendPayload }>;
  }>;
}

export function scheduleKey(sessionId: string, subagentId?: string): string {
  return subagentId ? `${sessionId}:${subagentId}` : sessionId;
}

export function toScheduledMessage(item: ScheduledSend): ScheduledMessage {
  return {
    id: item.id,
    text: item.payload.text,
    author: item.author,
    createdAt: item.createdAt,
    trigger: item.trigger,
    fireAt: item.fireAt,
    state: item.state,
    attachmentCount: item.payload.attachments?.length ?? 0,
    fileCount: item.payload.files?.length ?? 0,
  };
}

/** turnEnd items first in run order, then the rest by fireAt (unknown last). */
function ordered(items: ScheduledSend[]): ScheduledSend[] {
  const turnEnd = items.filter((i) => i.trigger.kind === "turnEnd");
  const timed = items
    .filter((i) => i.trigger.kind !== "turnEnd")
    .sort((a, b) => (a.fireAt ? Date.parse(a.fireAt) : Infinity) - (b.fireAt ? Date.parse(b.fireAt) : Infinity));
  return [...turnEnd, ...timed];
}

/**
 * Scheduled messages per session (and per subagent). Mutations are synchronous
 * once a session is loaded, so check-then-take never races; writes follow,
 * serialized per session. The engine owns the one timer that fires them.
 */
export class Schedules {
  private readonly sessions = new Map<string, Map<string, ScheduleRecord>>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(
    private readonly paths: StoragePaths,
    private readonly onChange: (sessionId: string, state: ScheduleState) => void,
    private readonly now: () => number = Date.now,
  ) {}

  private filePath(sessionId: string): string {
    return join(getSessionChatDir(this.paths, sessionId), "schedule.json");
  }

  /** Load every session's schedules (daemon start), so time triggers fire without anyone opening them. */
  async loadAll(): Promise<void> {
    const dirs = await readdir(this.paths.chatRoot, { withFileTypes: true }).catch(() => []);
    await Promise.all(dirs.filter((d) => d.isDirectory() && isSafeId(d.name)).map((d) => this.ensureLoaded(d.name)));
  }

  /**
   * Load a session's schedules once. After a restart nothing fires on its own:
   * turnEnd items come back paused, and time triggers that passed while the
   * daemon was off become missed.
   */
  ensureLoaded(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return Promise.resolve();
    let pending = this.loading.get(sessionId);
    if (!pending) {
      pending = this.load(sessionId).finally(() => this.loading.delete(sessionId));
      this.loading.set(sessionId, pending);
    }
    return pending;
  }

  private async load(sessionId: string): Promise<void> {
    const map = new Map<string, ScheduleRecord>();
    let migrated = false;
    try {
      const raw = JSON.parse(await readFile(this.filePath(sessionId), "utf8")) as Partial<ScheduleFile>;
      for (const rec of raw.schedules ?? []) {
        if (!rec || !Array.isArray(rec.items)) continue;
        const items = rec.items.filter((i) => i && typeof i.id === "string" && i.payload && i.trigger && i.author);
        map.set(rec.subagentId ?? "", { subagentId: rec.subagentId, paused: Boolean(rec.paused), items });
      }
    } catch {
      migrated = await this.migrateQueue(sessionId, map);
    }
    const now = this.now();
    let changed = migrated;
    for (const rec of map.values()) {
      if (rec.items.some((i) => i.trigger.kind === "turnEnd") && !rec.paused) {
        rec.paused = true;
        changed = true;
      }
      for (const item of rec.items) {
        if (item.state === "waiting" && item.trigger.kind !== "turnEnd" && item.fireAt && Date.parse(item.fireAt) <= now) {
          item.state = "missed";
          changed = true;
        }
      }
    }
    if (this.sessions.has(sessionId)) return;
    this.sessions.set(sessionId, map);
    if (changed) this.persist(sessionId);
  }

  /** Phase-1 queue.json → turnEnd items (paused), then the old file goes. */
  private async migrateQueue(sessionId: string, map: Map<string, ScheduleRecord>): Promise<boolean> {
    const legacyPath = join(getSessionChatDir(this.paths, sessionId), "queue.json");
    let raw: LegacyQueueFile;
    try {
      raw = JSON.parse(await readFile(legacyPath, "utf8")) as LegacyQueueFile;
    } catch {
      return false;
    }
    for (const q of raw.queues ?? []) {
      const items: ScheduledSend[] = [];
      for (const i of q.items ?? []) {
        if (!i?.payload || !i.author) continue;
        items.push({
          id: typeof i.id === "string" ? i.id : `s-${randomUUID().slice(0, 8)}`,
          author: i.author,
          createdAt: i.createdAt ?? new Date(this.now()).toISOString(),
          trigger: { kind: "turnEnd" },
          state: "waiting",
          payload: i.payload,
        });
      }
      if (items.length > 0) map.set(q.subagentId ?? "", { subagentId: q.subagentId, paused: true, items });
    }
    await rm(legacyPath, { force: true }).catch(() => {});
    return true;
  }

  private record(sessionId: string, subagentId?: string): ScheduleRecord {
    let map = this.sessions.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessions.set(sessionId, map);
    }
    const key = subagentId ?? "";
    let rec = map.get(key);
    if (!rec) {
      rec = { subagentId, paused: false, items: [] };
      map.set(key, rec);
    }
    return rec;
  }

  private peek(sessionId: string, subagentId?: string): ScheduleRecord | undefined {
    return this.sessions.get(sessionId)?.get(subagentId ?? "");
  }

  state(sessionId: string, subagentId?: string): ScheduleState {
    const rec = this.peek(sessionId, subagentId);
    return {
      subagentId,
      items: ordered(rec?.items ?? []).map(toScheduledMessage),
      paused: rec?.paused ?? false,
    };
  }

  /** Every non-empty or paused schedule of a session. */
  states(sessionId: string): ScheduleState[] {
    const map = this.sessions.get(sessionId);
    if (!map) return [];
    return [...map.values()]
      .filter((rec) => rec.items.length > 0 || rec.paused)
      .map((rec) => this.state(sessionId, rec.subagentId));
  }

  /** Every loaded item (for the scheduler). */
  *all(): Iterable<{ sessionId: string; subagentId?: string; item: ScheduledSend }> {
    for (const [sessionId, map] of this.sessions) {
      for (const rec of map.values()) {
        for (const item of rec.items) yield { sessionId, subagentId: rec.subagentId, item };
      }
    }
  }

  get(sessionId: string, subagentId: string | undefined, itemId: string): ScheduledSend | undefined {
    return this.peek(sessionId, subagentId)?.items.find((i) => i.id === itemId);
  }

  hasTurnEnd(sessionId: string, subagentId?: string): boolean {
    return this.peek(sessionId, subagentId)?.items.some((i) => i.trigger.kind === "turnEnd") ?? false;
  }

  isPaused(sessionId: string, subagentId?: string): boolean {
    return this.peek(sessionId, subagentId)?.paused ?? false;
  }

  add(
    sessionId: string,
    subagentId: string | undefined,
    fields: Pick<ScheduledSend, "author" | "trigger" | "payload" | "fireAt" | "usageAgent">,
  ): ScheduledSend {
    const item: ScheduledSend = {
      id: `s-${randomUUID().slice(0, 8)}`,
      createdAt: new Date(this.now()).toISOString(),
      state: "waiting",
      ...fields,
    };
    this.record(sessionId, subagentId).items.push(item);
    this.changed(sessionId, subagentId);
    return item;
  }

  /** Pause only holds turnEnd items, so there is nothing to pause without one. */
  setPaused(sessionId: string, subagentId: string | undefined, paused: boolean): void {
    const rec = paused ? this.record(sessionId, subagentId) : this.peek(sessionId, subagentId);
    if (!rec || rec.paused === paused) return;
    if (paused && !rec.items.some((i) => i.trigger.kind === "turnEnd")) return;
    rec.paused = paused;
    this.changed(sessionId, subagentId);
  }

  /** Remove and return the next turnEnd item, unless paused. */
  takeNextTurnEnd(sessionId: string, subagentId?: string): ScheduledSend | undefined {
    const rec = this.peek(sessionId, subagentId);
    if (!rec || rec.paused) return undefined;
    const idx = rec.items.findIndex((i) => i.trigger.kind === "turnEnd");
    if (idx < 0) return undefined;
    const [item] = rec.items.splice(idx, 1);
    this.changed(sessionId, subagentId);
    return item;
  }

  /** Remove and return one item (it is about to be sent), so it can never fire twice. */
  take(sessionId: string, subagentId: string | undefined, itemId: string): ScheduledSend | undefined {
    const rec = this.peek(sessionId, subagentId);
    const idx = rec?.items.findIndex((i) => i.id === itemId) ?? -1;
    if (!rec || idx < 0) return undefined;
    const [item] = rec.items.splice(idx, 1);
    this.afterRemoval(rec);
    this.changed(sessionId, subagentId);
    return item;
  }

  update(
    sessionId: string,
    subagentId: string | undefined,
    itemId: string,
    patch: { text?: string; trigger?: ScheduleTrigger; fireAt?: string; usageAgent?: Mention },
  ): ScheduledSend | undefined {
    const rec = this.peek(sessionId, subagentId);
    const item = rec?.items.find((i) => i.id === itemId);
    if (!rec || !item) return undefined;
    if (patch.text !== undefined) item.payload = { ...item.payload, text: patch.text };
    if (patch.trigger) {
      const becameTurnEnd = patch.trigger.kind === "turnEnd" && item.trigger.kind !== "turnEnd";
      item.trigger = patch.trigger;
      item.fireAt = patch.fireAt;
      item.usageAgent = patch.usageAgent;
      // Rescheduling is how a missed item comes back.
      item.state = "waiting";
      if (becameTurnEnd) {
        // Joins the end of the line.
        rec.items.splice(rec.items.indexOf(item), 1);
        rec.items.push(item);
      }
      this.afterRemoval(rec);
    }
    this.changed(sessionId, subagentId);
    return item;
  }

  /** Once known (usageReset), the time it fires. */
  setFireAt(sessionId: string, subagentId: string | undefined, itemId: string, fireAt: string): void {
    const item = this.get(sessionId, subagentId, itemId);
    if (!item || item.fireAt === fireAt) return;
    item.fireAt = fireAt;
    this.changed(sessionId, subagentId);
  }

  remove(sessionId: string, subagentId: string | undefined, itemId: string): boolean {
    return this.take(sessionId, subagentId, itemId) !== undefined;
  }

  /** Reorder turnEnd items: `index` among them (0 = next to fire). */
  move(sessionId: string, subagentId: string | undefined, itemId: string, index: number): boolean {
    const rec = this.peek(sessionId, subagentId);
    if (!rec) return false;
    const turnEnd = rec.items.filter((i) => i.trigger.kind === "turnEnd");
    const from = turnEnd.findIndex((i) => i.id === itemId);
    if (from < 0) return false;
    const [item] = turnEnd.splice(from, 1);
    turnEnd.splice(Math.min(index, turnEnd.length), 0, item!);
    rec.items = [...turnEnd, ...rec.items.filter((i) => i.trigger.kind !== "turnEnd")];
    this.changed(sessionId, subagentId);
    return true;
  }

  /** Remove every item `authorId` wrote, in all of the session's schedules. Returns how many. */
  removeByAuthor(sessionId: string, authorId: string): number {
    const map = this.sessions.get(sessionId);
    if (!map) return 0;
    let removed = 0;
    for (const rec of map.values()) {
      const keep = rec.items.filter((i) => i.author.id !== authorId);
      if (keep.length === rec.items.length) continue;
      removed += rec.items.length - keep.length;
      rec.items = keep;
      this.afterRemoval(rec);
      this.changed(sessionId, rec.subagentId);
    }
    return removed;
  }

  /** A pause with no turnEnd item left has nothing to hold back. */
  private afterRemoval(rec: ScheduleRecord): void {
    if (rec.paused && !rec.items.some((i) => i.trigger.kind === "turnEnd")) rec.paused = false;
  }

  dropSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Resolves once every pending write for the session has landed. */
  async flush(sessionId: string): Promise<void> {
    await this.writes.get(sessionId);
  }

  private changed(sessionId: string, subagentId?: string): void {
    this.onChange(sessionId, this.state(sessionId, subagentId));
    this.persist(sessionId);
  }

  private persist(sessionId: string): void {
    const prev = this.writes.get(sessionId) ?? Promise.resolve();
    const next = prev.then(() => {
      const map = this.sessions.get(sessionId);
      if (!map) return;
      const schedules = [...map.values()].filter((r) => r.items.length > 0 || r.paused);
      try {
        writePrivateFileAtomic(this.filePath(sessionId), `${JSON.stringify({ schedules } satisfies ScheduleFile)}\n`);
      } catch {
        // The session directory may have been deleted; the in-memory schedule still works.
      }
    });
    this.writes.set(sessionId, next);
  }
}
