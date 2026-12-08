// `files.stat`: whether the files a session's transcript names are there, for
// path chips on remote clients (owner devices only; see METHOD_RULES). Only
// paths the transcript itself names are looked at; anything else reads as
// missing without touching the disk. Network shares never get this far
// (fileLinkPath refuses them).

import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { FilesStatResult } from "@teacode/protocol";
import { fileLinkPath, isAbsoluteFilePath } from "@teacode/protocol/file-links";
import { resolveCwd } from "../storage/paths.ts";
import { transcriptFilePaths, type SessionFileTranscript } from "./web.ts";

/** The git repository holding `dir`: the nearest folder up with a `.git`. */
export function repoRootOf(dir: string): string | null {
  let at = resolve(dir);
  for (;;) {
    if (existsSync(join(at, ".git"))) return at;
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
}

export function statTranscriptFiles(transcript: SessionFileTranscript, paths: string[]): FilesStatResult {
  const home = homedir();
  const cwd = transcript.cwd?.trim() ? resolveCwd(transcript.cwd) : null;
  const named = new Set(transcriptFilePaths(transcript));
  const entries = paths.map((path) => {
    const p = fileLinkPath(path);
    if (!p || !named.has(p)) return { path, exists: false, dir: false };
    let abs: string;
    if (p === "~" || p.startsWith("~/")) abs = resolve(home, p.slice(2));
    else if (isAbsoluteFilePath(p)) abs = resolve(p);
    // Relative names resolve where the session's shell runs: its folder, or home when it has none.
    else abs = resolve(resolveCwd(transcript.cwd), p);
    try {
      const st = statSync(abs);
      return { path, absolutePath: abs, exists: true, dir: st.isDirectory() };
    } catch {
      return { path, absolutePath: abs, exists: false, dir: false };
    }
  });
  return { home, cwd, repoRoot: cwd ? repoRootOf(cwd) : null, entries };
}
