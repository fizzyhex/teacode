import type { ToolRunInfo } from "@teacode/protocol";

/** One command of a session's that made (or may have made) commits. */
export interface CommitRun {
  id: string;
  /** Unix ms. */
  from: number;
  to: number;
  /** Folders the command names (`cd x`, `git -C x`), as written; the session's own folder is tried too. */
  dirs: string[];
  /** Hashes git printed for it (`[main 1a2b3c4] Subject`), abbreviated. */
  hashes: string[];
  /** Words of the messages the command gives with `-m`, for telling its commits by subject; absent when it gives none. */
  message?: string;
  /** Where the output is, until log-scan.ts has read the hashes out of it. */
  log?: string;
}

/** `git [options] commit|merge|cherry-pick|revert|am`. Not rebase or pull: what those rewrite or fetch was made elsewhere. */
const MAKES_COMMITS = /\bgit(?:\.exe)?["']?(?:\s+(?:-[cC]\s+(?:"[^"\n]*"|'[^'\n]*'|\S+)|--?[\w-]+(?:=\S+)?))*\s+(commit|merge|cherry-pick|revert|am)\b/g;
const NAMES_DIR = /(?:\bgit(?:\.exe)?\s+(?:-c\s+\S+\s+)*-C|(?:^|[\s;&|(])(?:cd|pushd|Set-Location|sl))\s+(?:-\w+\s+)*("[^"\n]+"|'[^'\n]+'|[^\s;&|)"']+)/g;
/** What follows `commit` when the message is in the command: `-m "Subject"`, `-qm`, `-m "$(cat <<'EOF'`; not `-m "$MSG"`. */
const GIVES_MESSAGE = /^(?:\s+--?[\w-]+(?:=\S+)?)*?\s+(?:-[a-zA-Z]*m|--message)(?![\s=]*["']?\$(?!\())/;
const MESSAGE_WORDS = 4000;

/** Letters and digits only: quoting and escaping differ between shells, git and the log. */
export function wordsOf(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

export function commitRunFrom(tool: ToolRunInfo): CommitRun | null {
  const command = tool.command;
  if (!command || !tool.finishedAt) return null;
  const made = [...command.matchAll(MAKES_COMMITS)];
  if (made.length === 0) return null;
  const from = Date.parse(tool.startedAt);
  const to = Date.parse(tool.finishedAt);
  if (!(from <= to)) return null;
  const dirs = [...new Set(Array.from(command.matchAll(NAMES_DIR), (m) => m[1]!.replace(/^["']|["']$/g, "")))];
  const given = made.every((m) => m[1] === "commit" && GIVES_MESSAGE.test(command.slice(m.index + m[0].length)));
  return {
    id: tool.id,
    from,
    to,
    dirs,
    hashes: printedHashes(tool.output ?? ""),
    ...(given ? { message: wordsOf(command.slice(made[0]!.index)).slice(0, MESSAGE_WORDS) } : {}),
    // `output` is only the end of it, and older logs and vendor agents don't have it.
    ...(tool.logPath ? { log: tool.logPath } : {}),
  };
}

/** The commits git says it made: `[main 1a2b3c4] Subject`, `[main (root-commit) 1a2b3c4] …`, `[detached HEAD 1a2b3c4] …`. */
export function printedHashes(output: string): string[] {
  return [...new Set(Array.from(output.matchAll(/^\s*\[[^\]\r\n]{1,200} ([0-9a-f]{7,40})\] /gm), (m) => m[1]!))];
}
