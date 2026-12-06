import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  Author,
  FileRef,
  MediaAttachmentInput,
  Mention,
  QueueMode,
  QueueState,
  QueuedMessage,
} from "@teacode/protocol";
import { getSessionChatDir, type StoragePaths } from "../storage/paths.ts";
import { writePrivateFileAtomic } from "../auth/tokens.ts";

/** What `chat.send` carries besides its routing (session, subagent, mode). */
export interface ChatSendPayload {
  text: string;
  mentions?: Mention[];
  attachments?: MediaAttachmentInput[];
  files?: FileRef[];
  editedFiles?: string[];
  cwd?: string | null;
}

/** A queued message as persisted: the full send payload, so it survives restarts. */
export interface QueuedSend {
  id: string;
  mode: QueueMode;
  author: Author;
  createdAt: string;
  payload: ChatSendPayload;
}

interface QueueRecord {
  subagentId?: string;
  paused: boolean;
  items: QueuedSend[];
}

interface QueueFile {
  queues: QueueRecord[];
}

export function queueKey(sessionId: string, subagentId?: string): string {
  return subagentId ? `${sessionId}:${subagentId}` : sessionId;
}

export function toQueuedMessage(item: QueuedSend): QueuedMessage {
  return {
    id: item.id,
    text: item.payload.text,
    mode: item.mode,
    author: item.author,
    createdAt: item.createdAt,
    attachmentCount: item.payload.attachments?.length ?? 0,
    fileCount: item.payload.files?.length ?? 0,
  };
}

/**
 * Per-session (and per-subagent) message queues. All mutations are synchronous
 * once a session is loaded, so a check-then-take never races with another
 * caller; persistence happens after, serialized per session.
 */
export class ChatQueues {
  private readonly sessions = new Map<string, Map<string, QueueRecord>>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(
    private readonly paths: StoragePaths,
    private readonly onChange: (sessionId: string, state: QueueState) => void,
  ) {}

  private filePath(sessionId: string): string {
    return join(getSessionChatDir(this.paths, sessionId), "queue.json");
  }

  /** Load a session's queues from disk once. Restored queues with items start paused. */
  ensureLoaded(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId)) return Promise.resolve();
    let pending = this.loading.get(sessionId);
    if (!pending) {
      pending = (async () => {
        const map = new Map<string, QueueRecord>();
        try {
          const raw = JSON.parse(await readFile(this.filePath(sessionId), "utf8")) as Partial<QueueFile>;
          for (const q of raw.queues ?? []) {
            if (!q || !Array.isArray(q.items)) continue;
            const items = q.items.filter((i) => i && typeof i.id === "string" && i.payload);
            // Never auto-run after a restart: whoever is around decides.
            map.set(q.subagentId ?? "", { subagentId: q.subagentId, paused: items.length > 0 || Boolean(q.paused), items });
          }
        } catch {
          // No queue yet.
        }
        if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, map);
        this.loading.delete(sessionId);
      })();
      this.loading.set(sessionId, pending);
    }
    return pending;
  }

  private record(sessionId: string, subagentId?: string): QueueRecord {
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

  private peek(sessionId: string, subagentId?: string): QueueRecord | undefined {
    return this.sessions.get(sessionId)?.get(subagentId ?? "");
  }

  state(sessionId: string, subagentId?: string): QueueState {
    const rec = this.peek(sessionId, subagentId);
    return {
      subagentId,
      items: (rec?.items ?? []).map(toQueuedMessage),
      paused: rec?.paused ?? false,
    };
  }

  /** Every non-empty or paused queue of a session. */
  states(sessionId: string): QueueState[] {
    const map = this.sessions.get(sessionId);
    if (!map) return [];
    const out: QueueState[] = [];
    for (const rec of map.values()) {
      if (rec.items.length > 0 || rec.paused) out.push(this.state(sessionId, rec.subagentId));
    }
    return out;
  }

  size(sessionId: string, subagentId?: string): number {
    return this.peek(sessionId, subagentId)?.items.length ?? 0;
  }

  isPaused(sessionId: string, subagentId?: string): boolean {
    return this.peek(sessionId, subagentId)?.paused ?? false;
  }

  get(sessionId: string, subagentId: string | undefined, itemId: string): QueuedSend | undefined {
    return this.peek(sessionId, subagentId)?.items.find((i) => i.id === itemId);
  }

  enqueue(
    sessionId: string,
    subagentId: string | undefined,
    mode: QueueMode,
    author: Author,
    payload: ChatSendPayload,
  ): QueuedSend {
    const item: QueuedSend = {
      id: `q-${randomUUID().slice(0, 8)}`,
      mode,
      author,
      createdAt: new Date().toISOString(),
      payload,
    };
    this.record(sessionId, subagentId).items.push(item);
    this.changed(sessionId, subagentId);
    return item;
  }

  setPaused(sessionId: string, subagentId: string | undefined, paused: boolean): void {
    const rec = this.peek(sessionId, subagentId);
    if (!rec || rec.paused === paused) return;
    rec.paused = paused;
    this.changed(sessionId, subagentId);
  }

  /** Remove and return every steer item, oldest first. */
  takeSteers(sessionId: string, subagentId?: string): QueuedSend[] {
    const rec = this.peek(sessionId, subagentId);
    if (!rec || !rec.items.some((i) => i.mode === "steer")) return [];
    const steers = rec.items.filter((i) => i.mode === "steer");
    rec.items = rec.items.filter((i) => i.mode !== "steer");
    this.changed(sessionId, subagentId);
    return steers;
  }

  /**
   * Remove and return what the next turn should run: all waiting steer items
   * (merged into one turn), else the first queued item. Nothing while paused.
   */
  takeNext(sessionId: string, subagentId?: string): QueuedSend[] {
    const rec = this.peek(sessionId, subagentId);
    if (!rec || rec.paused || rec.items.length === 0) return [];
    const steers = this.takeSteers(sessionId, subagentId);
    if (steers.length > 0) return steers;
    const next = rec.items.shift()!;
    this.changed(sessionId, subagentId);
    return [next];
  }

  update(
    sessionId: string,
    subagentId: string | undefined,
    itemId: string,
    patch: { text?: string; mode?: QueueMode },
  ): QueuedSend | null {
    const item = this.get(sessionId, subagentId, itemId);
    if (!item) return null;
    if (patch.text !== undefined) item.payload = { ...item.payload, text: patch.text };
    if (patch.mode !== undefined) item.mode = patch.mode;
    this.changed(sessionId, subagentId);
    return item;
  }

  remove(sessionId: string, subagentId: string | undefined, itemId: string): boolean {
    const rec = this.peek(sessionId, subagentId);
    if (!rec) return false;
    const before = rec.items.length;
    rec.items = rec.items.filter((i) => i.id !== itemId);
    if (rec.items.length === before) return false;
    // A paused queue with nothing in it has nothing left to hold back.
    if (rec.items.length === 0) rec.paused = false;
    this.changed(sessionId, subagentId);
    return true;
  }

  move(sessionId: string, subagentId: string | undefined, itemId: string, index: number): boolean {
    const rec = this.peek(sessionId, subagentId);
    if (!rec) return false;
    const from = rec.items.findIndex((i) => i.id === itemId);
    if (from < 0) return false;
    const [item] = rec.items.splice(from, 1);
    rec.items.splice(Math.min(index, rec.items.length), 0, item!);
    this.changed(sessionId, subagentId);
    return true;
  }

  /** Remove every item `authorId` wrote, in all of the session's queues. Returns how many. */
  removeByAuthor(sessionId: string, authorId: string): number {
    const map = this.sessions.get(sessionId);
    if (!map) return 0;
    let removed = 0;
    for (const rec of map.values()) {
      const keep = rec.items.filter((i) => i.author.id !== authorId);
      if (keep.length === rec.items.length) continue;
      removed += rec.items.length - keep.length;
      rec.items = keep;
      if (keep.length === 0) rec.paused = false;
      this.changed(sessionId, rec.subagentId);
    }
    return removed;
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
      const queues = [...map.values()].filter((q) => q.items.length > 0 || q.paused);
      try {
        writePrivateFileAtomic(this.filePath(sessionId), `${JSON.stringify({ queues } satisfies QueueFile)}\n`);
      } catch {
        // The session directory may have been deleted; the in-memory queue still works.
      }
    });
    this.writes.set(sessionId, next);
  }
}
