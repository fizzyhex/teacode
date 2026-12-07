import type { Dirent } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

/**
 * `@file` search for remote clients (the phone app), which can't walk the
 * owner's disk themselves. Results stay inside one folder: the walk never
 * follows links, skips hidden and dependency folders, and is capped.
 */

export interface FileSearchHit {
  /** Relative to the searched folder, with forward slashes. */
  path: string;
  kind: "file" | "dir";
  /** The same entry as an absolute path, for `chat.send` `files`. */
  absolutePath: string;
}

/** Folders never worth searching for a mention (matches the desktop composer). */
const SKIP_DIRS = new Set([
  "node_modules", "target", "dist", "build", "out", "coverage", "vendor", "__pycache__", "venv", "Library", "Temp",
]);
const MAX_ENTRIES = 40_000;
const MAX_DEPTH = 12;
/** A folder this big is generated or data, not something to mention from. */
const MAX_DIR_ENTRIES = 5_000;
const STALE_MS = 30_000;

interface Entry {
  rel: string;
  kind: "file" | "dir";
}

function isInside(child: string, parent: string): boolean {
  const c = process.platform === "win32" ? child.toLowerCase() : child;
  const p = process.platform === "win32" ? parent.toLowerCase() : parent;
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

async function walk(root: string): Promise<Entry[]> {
  const out: Entry[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.length > MAX_DIR_ENTRIES) continue;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      // Hidden entries (.git, .env…) and links are never offered.
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
      const abs = join(dir, e.name);
      const rel = relative(root, abs).replaceAll("\\", "/");
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        // Junctions and other reparse points can pass as plain folders: resolve and contain.
        const real = await realpath(abs).catch(() => null);
        if (!real || !isInside(real, root)) continue;
        out.push({ rel, kind: "dir" });
        if (depth + 1 < MAX_DEPTH) queue.push({ dir: abs, depth: depth + 1 });
      } else if (e.isFile()) {
        out.push({ rel, kind: "file" });
      }
      if (out.length >= MAX_ENTRIES) return out;
    }
  }
  return out;
}

/** How well `query` names `rel`: higher is better, 0 is no match (same scale as the desktop). */
export function fileScore(query: string, rel: string): number {
  const q = query.toLowerCase();
  const relL = rel.toLowerCase();
  const name = relL.slice(relL.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const subseq = (hay: string) => {
    let i = 0;
    for (const ch of hay) {
      if (ch === q[i]) i++;
      if (i === q.length) return true;
    }
    return i === q.length;
  };
  if (name === q || stem === q) return 100;
  if (name.startsWith(q)) return 80;
  if (name.includes(q)) return 60;
  if (relL.includes(q)) return 40;
  if (subseq(name)) return 20;
  if (q.includes("/") && subseq(relL)) return 10;
  return 0;
}

export class FileSearchIndex {
  private cache = new Map<string, { builtAt: number; entries: Promise<Entry[]> }>();

  constructor(private readonly now: () => number = Date.now) {}

  private entries(realRoot: string): Promise<Entry[]> {
    const hit = this.cache.get(realRoot);
    if (hit && this.now() - hit.builtAt < STALE_MS) return hit.entries;
    const entries = walk(realRoot);
    this.cache.set(realRoot, { builtAt: this.now(), entries });
    // Keep only a few folders around.
    if (this.cache.size > 8) this.cache.delete(this.cache.keys().next().value!);
    return entries;
  }

  /**
   * Entries under `root` matching `query`, best first. An empty query lists
   * the top level. Returns nothing when `root` isn't a readable folder.
   */
  async search(root: string, query: string, limit = 20): Promise<FileSearchHit[]> {
    let realRoot: string;
    try {
      realRoot = await realpath(resolve(root));
    } catch {
      return [];
    }
    const entries = await this.entries(realRoot);
    const q = query.trim().replaceAll("\\", "/");
    let picked: Entry[];
    if (!q) {
      picked = entries
        .filter((e) => !e.rel.includes("/"))
        .sort((a, b) => (a.kind === b.kind ? a.rel.localeCompare(b.rel) : a.kind === "dir" ? -1 : 1));
    } else {
      picked = entries
        .map((e) => ({ e, score: fileScore(q, e.rel) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.e.rel.length - b.e.rel.length || a.e.rel.localeCompare(b.e.rel))
        .map((x) => x.e);
    }
    const base = resolve(root);
    const hits: FileSearchHit[] = [];
    for (const e of picked) {
      const absolutePath = join(base, ...e.rel.split("/"));
      // The walk never leaves the folder; check anyway.
      if (!isInside(resolve(realRoot, e.rel), realRoot)) continue;
      hits.push({ path: e.rel, kind: e.kind, absolutePath });
      if (hits.length >= limit) break;
    }
    return hits;
  }
}
