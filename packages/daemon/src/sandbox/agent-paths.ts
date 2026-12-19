// The paths an agent writes, as the daemon must read them. An agent names files
// the way its shell sees them, and a path written into text (a markdown image,
// a link) never passes through Git Bash's argument conversion:
//  - in a sandboxed session `~` is the sandbox's home (HOME), not the user's;
//  - on Windows `/tmp` is Git Bash's: the shell's TEMP (the sandbox's tmp in a
//    sandboxed session, the user's temp folder otherwise);
//  - on Windows `/c/…` is `C:/…`.
// Anything else passes through. Whether the file may then be read or uploaded
// is decided after, by the usual rules (a sandboxed session's own folders only).

import { tmpdir } from "node:os";
import { join } from "node:path";
import { msysToWindowsPath } from "../tools/file-tools.ts";

/** A sandboxed session's shell folders: its HOME and TEMP. */
export interface ShellDirs {
  home: string;
  tmp: string;
}

export function hostPath(path: string, dirs: ShellDirs | undefined, platform: string = process.platform): string {
  const p = path.trim();
  if (dirs && (p === "~" || p.startsWith("~/"))) return join(dirs.home, p.slice(2));
  if (platform === "win32") {
    const tmp = /^\/tmp(?:\/(.*))?$/.exec(p);
    if (tmp) return join(dirs?.tmp ?? tmpdir(), tmp[1] ?? "");
    return msysToWindowsPath(p, platform);
  }
  return p;
}
