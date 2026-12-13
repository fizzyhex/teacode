import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * teacode's memory on disk, under `<TEACODE_HOME>/memory/`:
 *
 *   global/                 the user's own: who they are, how they want agents to work
 *     MEMORY.md             the index (generated: one line per memory)
 *     <name>.md             one memory: frontmatter (name, description, metadata.type) + body
 *   projects/<key>/         one folder per project (a git repository, worktrees included, or a folder)
 *     MEMORY.md, <name>.md
 *
 * The file name is always `<name>.md` and MEMORY.md is rebuilt from the files
 * after every change, so the index can't drift from what's stored.
 */

export type MemoryScope = "global" | "project";

/**
 * The memory types and where each is kept unless --project/--global says
 * otherwise. A new type is one entry here (and its line in the help); the
 * order is the order in listings and the index.
 */
export const MEMORY_TYPE_SCOPES = {
  feedback: "global",
  user: "global",
  project: "project",
  reference: "project",
} as const satisfies Record<string, MemoryScope>;
export type MemoryType = keyof typeof MEMORY_TYPE_SCOPES;
export const MEMORY_TYPES = Object.keys(MEMORY_TYPE_SCOPES) as readonly MemoryType[];

export interface MemoryRecord {
  name: string;
  description: string;
  type: MemoryType;
  body: string;
  scope: MemoryScope;
  file: string;
}

export interface ProjectScope {
  dir: string;
  /** The project's folder (a repository's main worktree). */
  root: string;
  /** Its folder name, as notes show it. */
  label: string;
}

export interface MemoryScopes {
  global: string;
  project: ProjectScope | null;
}

export const INDEX_FILE = "MEMORY.md";
/** Longest description an index line shows (the file keeps all of it). */
export const INDEX_DESCRIPTION_MAX = 150;
/** Most of the index the context-window note carries. */
export const INDEX_NOTE_MAX_CHARS = 6000;

export function memoryRoot(home: string): string {
  return join(home, "memory");
}

const cmpPath = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

function isInside(child: string, parent: string): boolean {
  const c = cmpPath(child);
  const p = cmpPath(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * The project a folder belongs to: the repository it is in (a worktree counts
 * as its main repository, so they share memory), else the folder itself.
 * None for the home folder and for teacode's own per-session folders (each
 * new chat gets one under the sessions root: they are not projects).
 */
export function projectRootOf(cwd: string, opts: { sessionsRoot?: string } = {}): string | null {
  const start = resolve(cwd);
  let dir = start;
  for (;;) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      try {
        if (statSync(dotGit).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
          if (m) {
            const gitdir = resolve(dir, m[1]!.trim());
            const wt = /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?$/.exec(gitdir);
            if (wt) return resolve(wt[1]!);
          }
        }
      } catch {
        // Unreadable: the folder holding it is the repository.
      }
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (cmpPath(start) === cmpPath(homedir())) return null;
  if (opts.sessionsRoot && isInside(start, opts.sessionsRoot)) return null;
  if (dirname(start) === start) return null;
  return start;
}

/** A project's folder name under `projects/`: its path with every run of other characters as `-` (as Claude Code names its project folders). */
export function projectKey(root: string): string {
  const abs = process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);
  return abs.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 120) || "root";
}

export function scopesFor(home: string, cwd: string | undefined, opts: { sessionsRoot?: string } = {}): MemoryScopes {
  const root = memoryRoot(home);
  const projectRoot = cwd ? projectRootOf(cwd, opts) : null;
  return {
    global: join(root, "global"),
    project: projectRoot
      ? { dir: join(root, "projects", projectKey(projectRoot)), root: projectRoot, label: basename(projectRoot) || projectRoot }
      : null,
  };
}

// ---------------------------------------------------------------------------
// One memory file
// ---------------------------------------------------------------------------

export interface ParsedMemoryFile {
  name?: string;
  description?: string;
  type?: string;
  body: string;
  /** False when the text had no frontmatter block. */
  frontmatter: boolean;
  /** `type` sat at the top level instead of under `metadata:`; a description spread over several lines. */
  irregular: string[];
}

function unquote(v: string): string {
  const t = v.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return String(JSON.parse(t));
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

/** Reads a memory file (or a whole file the agent passed on stdin): frontmatter fields, then the body. */
export function parseMemoryFile(raw: string): ParsedMemoryFile {
  const text = raw.replace(/\r\n/g, "\n").replace(/^﻿/, "");
  const irregular: string[] = [];
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!m) return { body: text.trim(), frontmatter: false, irregular };
  const lines = m[1]!.split("\n");
  const fields: Record<string, string> = {};
  let inMetadata = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indented = /^\s/.test(line);
    const kv = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    let value = kv[2]!;
    if (!indented) inMetadata = key === "metadata" && !value.trim();
    if (key === "metadata" && !value.trim()) continue;
    if (/^[|>][+-]?\s*$/.test(value.trim())) {
      // A block scalar: its indented lines, as one line.
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) {
        parts.push(lines[++i]!.trim());
      }
      value = parts.filter(Boolean).join(" ");
      if (key === "description") irregular.push("description on several lines");
    }
    if (key === "type" && !(indented && inMetadata)) irregular.push("type outside metadata");
    if (!(key in fields)) fields[key] = unquote(value);
  }
  return {
    name: fields.name,
    description: fields.description,
    type: fields.type,
    body: text.slice(m[0].length).trim(),
    frontmatter: true,
    irregular,
  };
}

/** A YAML scalar that reads back as `v`: plain when safe, else a JSON (double-quoted YAML) string. */
function yamlScalar(v: string): string {
  const plainSafe = /^[A-Za-z0-9(][^\n]*$/.test(v) && !/: |\s#|:$/.test(v) && !/^(true|false|null|yes|no|~)$/i.test(v);
  return plainSafe ? v : JSON.stringify(v);
}

export function formatMemoryFile(r: { name: string; description: string; type: MemoryType; body: string }): string {
  const body = r.body.trim();
  return `---\nname: ${r.name}\ndescription: ${yamlScalar(r.description)}\nmetadata:\n  type: ${r.type}\n---\n${body ? `\n${body}\n` : ""}`;
}

// ---------------------------------------------------------------------------
// A scope's folder
// ---------------------------------------------------------------------------

function isMemoryType(t: string | undefined): t is MemoryType {
  return (MEMORY_TYPES as readonly string[]).includes(t ?? "");
}

/** Every memory in one scope folder, by type then name. Files that don't parse still list (type `project`, name from the file). */
export function readScope(dir: string, scope: MemoryScope): MemoryRecord[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: MemoryRecord[] = [];
  for (const f of names) {
    if (!f.toLowerCase().endsWith(".md") || f === INDEX_FILE) continue;
    const file = join(dir, f);
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const p = parseMemoryFile(raw);
    const name = f.slice(0, -3);
    const type = p.type?.toLowerCase();
    out.push({
      name,
      description: (p.description ?? "").replace(/\s+/g, " ").trim() || firstLine(p.body),
      type: isMemoryType(type) ? type : "project",
      body: p.body,
      scope,
      file,
    });
  }
  return out.sort(byTypeThenName);
}

function byTypeThenName(a: MemoryRecord, b: MemoryRecord): number {
  const t = MEMORY_TYPES.indexOf(a.type) - MEMORY_TYPES.indexOf(b.type);
  return t !== 0 ? t : a.name.localeCompare(b.name);
}

/** The first line of a body with its Markdown marks taken off, cut to an index line's length. */
export function firstLine(body: string): string {
  const line = body
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+\.|#+)\s+/, "").replace(/\*\*|__|`/g, "").trim())
    .find((l) => l.length > 0);
  return line ? clip(line, INDEX_DESCRIPTION_MAX) : "";
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** MEMORY.md for these memories: `- [name](name.md) — description`, one per line. */
export function formatIndex(records: MemoryRecord[]): string {
  if (records.length === 0) return "";
  return `${records.map((r) => `- [${r.name}](${r.name}.md) — ${clip(r.description, INDEX_DESCRIPTION_MAX)}`).join("\n")}\n`;
}

/** Rewrites a scope's MEMORY.md from its files (only when it changed); removes it, and an empty folder, when none are left. */
export function rebuildIndex(dir: string, scope: MemoryScope): void {
  const records = readScope(dir, scope);
  const indexPath = join(dir, INDEX_FILE);
  if (records.length === 0) {
    rmSync(indexPath, { force: true });
    try {
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
    } catch {
      // Gone already.
    }
    return;
  }
  const next = formatIndex(records);
  let current: string | null = null;
  try {
    current = readFileSync(indexPath, "utf8");
  } catch {
    // None yet.
  }
  if (current !== next) writeAtomicSync(indexPath, next);
}

export function writeAtomicSync(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, data, "utf8");
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Both scopes' memories (project first: it is the more specific). */
export function readAll(scopes: MemoryScopes): MemoryRecord[] {
  return [...(scopes.project ? readScope(scopes.project.dir, "project") : []), ...readScope(scopes.global, "global")];
}

export function dirOf(scopes: MemoryScopes, scope: MemoryScope): string | null {
  return scope === "global" ? scopes.global : (scopes.project?.dir ?? null);
}

/** `rel` as the memory folder shows it to the user (forward slashes). */
export function displayMemoryPath(home: string, file: string): string {
  const rel = relative(memoryRoot(home), file);
  return !rel.startsWith("..") && !isAbsolute(rel) ? `memory/${rel.split(sep).join("/")}` : file;
}
