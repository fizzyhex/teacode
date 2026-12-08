import type { FileRef, MediaKind } from "./protocol.ts";

/**
 * Per-session composer drafts, as the desktop app keeps them: leaving a session
 * and coming back finds the composer as it was. Text (in its canonical form, so
 * mention pills rehydrate as pills) and `@file` refs also live in localStorage,
 * which a reload keeps; staged attachments stay in memory.
 */

/** A staged attachment, as the composer holds it. */
export interface DraftAttachment {
  id: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  base64: string;
  originalFilename: string;
  previewUrl?: string;
}

export interface ComposerDraft {
  /** Canonical text: each model/agent pill is its handle. */
  text: string;
  fileRefs: FileRef[];
  attachments: DraftAttachment[];
}

/** The part of localStorage the drafts use (tests pass a fake). */
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DRAFTS_STORAGE_KEY = "teacode.pwa.drafts.v1";
/** Drafts kept in storage; the least recently edited go first. */
const MAX_STORED = 60;

interface StoredDraft {
  text: string;
  fileRefs: FileRef[];
  at: number;
}

function isEmpty(d: ComposerDraft): boolean {
  return d.text.trim() === "" && d.attachments.length === 0;
}

export class DraftStore {
  private memory = new Map<string, ComposerDraft>();

  constructor(private readonly storage: () => DraftStorage | null) {}

  private readStored(): Record<string, StoredDraft> {
    try {
      const raw = this.storage()?.getItem(DRAFTS_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, StoredDraft> = {};
      for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
        const d = v as Partial<StoredDraft> | null;
        if (!d || typeof d.text !== "string") continue;
        out[id] = {
          text: d.text,
          fileRefs: Array.isArray(d.fileRefs) ? d.fileRefs : [],
          at: typeof d.at === "number" ? d.at : 0,
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  /** Re-read on every write: another tab may have saved drafts of its own since. */
  private writeStored(id: string, entry: StoredDraft | null): void {
    try {
      const store = this.storage();
      if (!store) return;
      const all = this.readStored();
      if (entry) all[id] = entry;
      else delete all[id];
      const ids = Object.keys(all);
      if (ids.length > MAX_STORED) {
        ids.sort((a, b) => all[b]!.at - all[a]!.at);
        for (const drop of ids.slice(MAX_STORED)) delete all[drop];
      }
      store.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(all));
    } catch {
      // Ignore quota/private mode errors: the draft still lives in memory.
    }
  }

  /** The session's draft, or null when it has none. */
  load(sessionId: string): ComposerDraft | null {
    const mem = this.memory.get(sessionId);
    const stored = this.readStored()[sessionId];
    // Another tab's newer text wins; this tab's attachments (memory only) ride along.
    if (stored) {
      return { text: stored.text, fileRefs: stored.fileRefs, attachments: mem?.attachments ?? [] };
    }
    if (!mem) return null;
    // Text this tab saved but storage no longer has was cleared elsewhere (another tab deleted the session).
    if (this.storage() && mem.text.trim() !== "") return null;
    return mem;
  }

  /** Saves the composer as it is (an empty one drops the draft). */
  save(sessionId: string, draft: ComposerDraft): void {
    if (isEmpty(draft)) {
      this.clear(sessionId);
      return;
    }
    this.memory.set(sessionId, draft);
    if (draft.text.trim() === "") this.writeStored(sessionId, null);
    else this.writeStored(sessionId, { text: draft.text, fileRefs: draft.fileRefs, at: Date.now() });
  }

  /** Forgets the draft (its message was sent, or its session is gone). */
  clear(sessionId: string): void {
    const had = this.memory.get(sessionId);
    this.memory.delete(sessionId);
    for (const a of had?.attachments ?? []) {
      if (a.previewUrl) {
        try {
          URL.revokeObjectURL(a.previewUrl);
        } catch {
          // Not a browser: nothing to release.
        }
      }
    }
    this.writeStored(sessionId, null);
  }

  /** Whether the session has a draft at all. */
  has(sessionId: string): boolean {
    return this.load(sessionId) !== null;
  }
}

/** The page's drafts, backed by localStorage. */
export const drafts = new DraftStore(() => (typeof window === "undefined" ? null : window.localStorage));
