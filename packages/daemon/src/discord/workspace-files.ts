// What `/workspace` may list and read, by the rules /files gives share-link
// guests (server/web.ts serveSessionFile; __tests__/guest-files.test.ts):
//  - The owner: anything under the session's folder (outside it is refused,
//    as is a symlink or junction that leads out of it), though never the
//    daemon's own home (tokens, settings) nor teacode's transcripts and
//    scratch folders (~/.chat, ~/.tmp): not listed, entered or read.
//  - A guest (chat or drive): only inside the session's folder, and only a
//    folder that stands for a project (not a drive root or the home folder).
//    Names like keys, credentials and secrets (under every name Windows gives
//    them), the daemon's home, and anything reached through a symlink, junction
//    or a hard link from outside are refused, always. Unlike /files there is no
//    media exception: a picture outside the folder is refused too.
// Each read checks the file it opened, and the bytes returned are read from it.

import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalPath, guestDeniedName, isInside, samePath, sessionWorkspace, withCanonical } from "../server/web.ts";
import { hardLinkNames } from "../server/hard-links.ts";
import { getDefaultStoragePaths, resolveCwd } from "../storage/paths.ts";

export interface Workspace {
  /** The folder as written (what paths are checked and shown against). */
  root: string;
  /** As the filesystem knows it. */
  real: string;
  guest: boolean;
  /** Never read from (as written and canonical). */
  denyRoots: string[];
}

export interface DirEntry {
  name: string;
  dir: boolean;
}

export type Refusal = "outside" | "denied" | "missing" | "not-a-folder" | "not-a-file";

export const REFUSAL_TEXT: Record<Refusal, string> = {
  outside: "-# That's outside the session's folder.",
  denied: "-# That one isn't available here.",
  missing: "-# Nothing there.",
  "not-a-folder": "-# That isn't a folder.",
  "not-a-file": "-# That isn't a file.",
};

/** The folder `/workspace` works in for this session and viewer; a string says why there is none. */
export function workspaceOf(cwd: string | undefined, guest: boolean, denyRoots: readonly string[]): Workspace | string {
  // Every session's transcripts and scratch files, besides the daemon's home.
  const { chatRoot, tmpRoot } = getDefaultStoragePaths();
  const deny = [...denyRoots, chatRoot, tmpRoot].flatMap((root) => withCanonical(resolve(root)));
  if (guest) {
    const ws = sessionWorkspace(cwd);
    if (!ws) return "-# This session has no project folder to browse.";
    return { root: ws.lexical, real: ws.real, guest, denyRoots: deny };
  }
  const root = resolve(resolveCwd(cwd));
  try {
    if (!statSync(root).isDirectory()) return "-# The session's folder is gone.";
    return { root, real: canonicalPath(root), guest, denyRoots: deny };
  } catch {
    return "-# The session's folder is gone.";
  }
}

/** A path typed (or picked) by the user, made absolute in the workspace; null when it leaves it. */
export function resolveIn(ws: Workspace, input: string | undefined): string | null {
  const t = (input ?? "").trim();
  if (!t || t === ".") return ws.root;
  let abs: string;
  if (t === "~" || t.startsWith("~/") || t.startsWith("~\\")) abs = join(homedir(), t.slice(1));
  else if (isAbsolute(t)) abs = resolve(t);
  else abs = resolve(ws.root, t);
  return isInside(abs, ws.root) ? abs : null;
}

/** The path as shown: relative to the workspace, with `/`. */
export function shownPath(ws: Workspace, abs: string): string {
  const rel = relative(ws.root, abs);
  return rel ? rel.split(sep).join("/") : "";
}

function refusedName(ws: Workspace, abs: string, canonical = false): boolean {
  if (ws.denyRoots.some((root) => isInside(abs, root))) return true;
  // The whole path, as /files checks it.
  return ws.guest && guestDeniedName(abs, canonical);
}

/** Whether `abs` is a folder the viewer may list (null) or why not. */
export function checkDir(ws: Workspace, abs: string): Refusal | null {
  if (!isInside(abs, ws.root)) return "outside";
  if (refusedName(ws, abs)) return "denied";
  try {
    if (ws.guest && abs !== ws.root && lstatSync(abs).isSymbolicLink()) return "denied";
    if (!statSync(abs).isDirectory()) return "not-a-folder";
    if (ws.guest) {
      // No symlink or junction anywhere along it.
      if (!samePath(realpathSync(abs), abs)) return "denied";
    }
    // Where it really is: inside the folder, and not a denied root reached some other way.
    const real = canonicalPath(abs);
    if (!isInside(real, ws.real) || refusedName(ws, real, true)) return "denied";
    return null;
  } catch {
    return "missing";
  }
}

/** A folder's entries the viewer may see: folders first, then files, by name. */
export async function listDir(ws: Workspace, abs: string): Promise<DirEntry[]> {
  const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
  const out: DirEntry[] = [];
  for (const e of entries) {
    const path = join(abs, e.name);
    if (refusedName(ws, path)) continue;
    let dir = e.isDirectory();
    if (e.isSymbolicLink()) {
      // A guest never follows a link; the owner does while it stays in the folder (and out of denied roots).
      if (ws.guest) continue;
      try {
        const st = statSync(path);
        if (!st.isDirectory() && !st.isFile()) continue;
        const real = canonicalPath(path);
        if (!isInside(real, ws.real) || refusedName(ws, real, true)) continue;
        dir = st.isDirectory();
      } catch {
        continue;
      }
    } else if (!dir && !e.isFile()) continue;
    out.push({ name: e.name, dir });
  }
  const byName = (a: DirEntry, b: DirEntry) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  return out.sort((a, b) => (a.dir === b.dir ? byName(a, b) : a.dir ? -1 : 1));
}

export interface FileRead {
  name: string;
  /** The whole file's size. */
  size: number;
  /** Its first `max` bytes (all of it when it's smaller). */
  bytes: Uint8Array;
}

/** Read a file the viewer may open: up to `max` bytes of it. */
export async function readFileChecked(ws: Workspace, abs: string, max: number): Promise<FileRead | Refusal> {
  if (!isInside(abs, ws.root)) return "outside";
  if (refusedName(ws, abs)) return "denied";
  let fd: number;
  try {
    if (ws.guest && lstatSync(abs).isSymbolicLink()) return "denied";
    fd = openSync(abs, "r");
  } catch {
    return "missing";
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return st.isDirectory() ? "not-a-file" : "missing";
    if (ws.guest) {
      if (!samePath(realpathSync(abs), abs)) return "denied";
      // Its canonical name, and proof that the name is still this open file.
      const real = canonicalPath(abs);
      const named = statSync(real, { bigint: true });
      if (named.ino !== st.ino || named.dev !== st.dev) return "missing";
      if (!isInside(real, ws.real) || refusedName(ws, real, true)) return "denied";
      // A hard link is the same file as its other names: every one of them must be in the folder.
      if (st.nlink > 1n) {
        const names = await hardLinkNames(real);
        if (!names?.every((n) => isInside(n, ws.real) && !refusedName(ws, n, true))) return "denied";
      }
    } else {
      // The owner too: what it really is must be in the folder, and not in a denied root.
      const real = canonicalPathOr(abs);
      if (!isInside(real, ws.real) || refusedName(ws, real, true)) return "denied";
    }
    const size = Number(st.size);
    const want = Math.min(size, max);
    const bytes = new Uint8Array(want);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, bytes, got, want - got, got);
      if (n <= 0) break;
      got += n;
    }
    return { name: basename(abs), size, bytes: got === want ? bytes : bytes.subarray(0, got) };
  } catch {
    return "missing";
  } finally {
    closeSync(fd);
  }
}

function canonicalPathOr(path: string): string {
  try {
    return canonicalPath(path);
  } catch {
    return path;
  }
}

/** Paths in the workspace that continue `query` (folders, or files and folders), for autocomplete. */
export async function childPaths(ws: Workspace, query: string, want: "dir" | "file", limit = 25): Promise<string[]> {
  const q = query.replace(/\\/g, "/").replace(/^\.\//, "");
  const cut = q.lastIndexOf("/");
  const parentRel = cut >= 0 ? q.slice(0, cut) : "";
  const prefix = (cut >= 0 ? q.slice(cut + 1) : q).toLowerCase();
  const parent = resolveIn(ws, parentRel);
  if (!parent || checkDir(ws, parent)) return [];
  const entries = await listDir(ws, parent);
  return entries
    .filter((e) => e.name.toLowerCase().startsWith(prefix) && (prefix.startsWith(".") || !e.name.startsWith(".")))
    // Files are offered with the folders that lead to them.
    .filter((e) => want !== "dir" || e.dir)
    .slice(0, limit)
    .map((e) => (parentRel ? `${parentRel}/` : "") + e.name + (e.dir && want !== "dir" ? "/" : ""));
}
