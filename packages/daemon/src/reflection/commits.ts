import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ReflectionCommit } from "@teacode/protocol";
import { isNonLocalPath } from "@teacode/protocol/file-links";
import { readGitHistory } from "../git/git.ts";
import { repoRootOf } from "../server/file-stat.ts";
import { resolveCwd } from "../storage/paths.ts";
import { wordsOf, type CommitRun } from "./commit-runs.ts";

// Which commits a session made. Several sessions (and the user, and other
// tools) commit to the same repository at the same time, so being made while a
// session was busy proves nothing. A commit is a session's when one of the
// session's own commands made it:
//  1. git printed its hash for that command, or
//  2. it was authored while that command ran, and the command gives its subject, or
//  3. it was authored while that command ran and the command gives no message to
//     compare (`-F file`, a merge), and no other session has a better claim.
// The author time is kept through amends and rebases, so 2 still finds a commit
// whose printed hash is gone. Only commits a branch or tag still holds count.

export interface RepoCommit {
  hash: string;
  subject: string;
  /** Unix ms, whole seconds. */
  authoredAt: number;
  committedAt: number;
}

/** How good a session's claim to a commit is: `rank` 3 to 1 as above, then the shorter command. */
export interface Claim {
  rank: 1 | 2 | 3;
  widthMs: number;
}

/** Git keeps whole seconds. */
const SLACK_MS = 1000;

export function claimTo(commit: RepoCommit, runs: readonly CommitRun[]): Claim | null {
  let best: Claim | null = null;
  for (const run of runs) {
    let rank: Claim["rank"] | 0 = 0;
    if (run.hashes.some((h) => commit.hash.startsWith(h))) rank = 3;
    else if (commit.authoredAt >= run.from - SLACK_MS && commit.authoredAt <= run.to + SLACK_MS) {
      const subject = wordsOf(commit.subject);
      if (run.message === undefined) rank = 1;
      else if (subject && run.message.includes(subject)) rank = 2;
    }
    if (rank === 0) continue;
    const claim = { rank, widthMs: run.to - run.from };
    if (!best || beats(claim, best)) best = claim;
  }
  return best;
}

export function beats(a: Claim, b: Claim): boolean {
  return a.rank > b.rank || (a.rank === b.rank && a.widthMs < b.widthMs);
}

export interface ClaimedCommit {
  commit: RepoCommit;
  claim: Claim;
  /** When the session made it (Unix ms). */
  at: number;
}

/** The commits `runs` made, newest first, each once however many branches hold a copy of it. */
export function claimedCommits(commits: readonly RepoCommit[], runs: readonly CommitRun[]): ClaimedCommit[] {
  const best = new Map<string, ClaimedCommit>();
  for (const commit of commits) {
    const claim = claimTo(commit, runs);
    if (!claim) continue;
    const key = `${commit.authoredAt} ${commit.subject}`;
    const known = best.get(key);
    if (known && claim.rank <= known.claim.rank) continue;
    // A later rebase moves the commit time, a cherry-pick keeps the original's author time.
    const authored = runs.some((r) => commit.authoredAt >= r.from - SLACK_MS && commit.authoredAt <= r.to + SLACK_MS);
    best.set(key, { commit, claim, at: authored ? commit.authoredAt : commit.committedAt });
  }
  return [...best.values()].sort((a, b) => b.at - a.at);
}

/** The repositories the runs may have committed to: folders they name, and the session's own. */
export async function repoRoots(runs: readonly CommitRun[], cwd: string | undefined): Promise<string[]> {
  if (runs.length === 0) return [];
  const base = resolveCwd(cwd);
  const roots = new Set<string>();
  for (const dir of new Set([base, ...runs.flatMap((r) => r.dirs.map((d) => namedFolder(d, base)))])) {
    if (!dir || isNonLocalPath(dir)) continue;
    const there = await stat(dir).then((s) => s.isDirectory(), () => false);
    const root = there ? repoRootOf(dir) : null;
    if (root) roots.add(root);
  }
  return [...roots];
}

/** A folder as a command names it (`~/x`, Git Bash's `/c/x`, relative); null when only the shell knows (`$DIR`). */
function namedFolder(dir: string, base: string): string | null {
  if (/[$`%*]/.test(dir) || isNonLocalPath(dir)) return null;
  if (dir === "~" || /^~[\\/]/.test(dir)) return resolve(homedir(), dir.slice(2));
  const drive = process.platform === "win32" ? /^\/([a-zA-Z])(\/.*)?$/.exec(dir) : null;
  if (drive) return `${drive[1]!.toUpperCase()}:${drive[2] ?? "/"}`;
  return isAbsolute(dir) ? resolve(dir) : resolve(base, dir);
}

const SEP = "\u001f";
const TIMEOUT_MS = 5_000;
const MAX_COMMITS = 20_000;
/** How long a repository's history is taken as read. */
const FRESH_MS = 20_000;
/** Hashes per git call: well under Windows' command line limit. */
const STATS_BATCH = 200;

export type LineCounts = Pick<ReflectionCommit, "additions" | "deletions">;

/** Reads repositories' histories, keeping what it read for a moment. */
export class CommitReader {
  private readonly histories = new Map<string, { since: number; readAt: number; commits: Promise<RepoCommit[]> }>();

  /**
   * Commits on any branch or tag of the repository at `root`, committed since
   * `since`; none when git can't say. `latest` is the end of the last command
   * asked about: a history read before it may lack what it made. (Unix ms.)
   */
  history(root: string, since: number, latest: number): Promise<RepoCommit[]> {
    const now = Date.now();
    for (const [key, h] of this.histories) if (now - h.readAt >= FRESH_MS) this.histories.delete(key);
    const known = this.histories.get(root);
    if (known && known.since <= since && known.readAt > latest) return known.commits;
    const commits = readHistory(root, since);
    this.histories.set(root, { since, readAt: now, commits });
    return commits;
  }

  /**
   * Adds the lines each commit added and deleted to `counts` (nothing for a
   * merge), but for those it has: git takes about 10 ms for each, and a commit
   * never changes. Any git can't say stay out. True when it added some.
   */
  async lineCounts(root: string, hashes: readonly string[], counts: Map<string, LineCounts>): Promise<boolean> {
    const missing = hashes.filter((h) => !counts.has(h));
    for (let i = 0; i < missing.length; i += STATS_BATCH) {
      const out = await readGitHistory(
        root,
        ["log", "--no-walk=unsorted", "--no-show-signature", "--no-ext-diff", "--no-textconv", "--shortstat", `--format=${SEP}%H`, ...missing.slice(i, i + STATS_BATCH), "--"],
        TIMEOUT_MS,
      );
      for (const part of (out ?? "").split(SEP).slice(1)) {
        const hash = part.slice(0, part.search(/\s|$/));
        const changed = /files? changed/.test(part);
        counts.set(hash, changed ? { additions: Number(/(\d+) insertion/.exec(part)?.[1] ?? 0), deletions: Number(/(\d+) deletion/.exec(part)?.[1] ?? 0) } : {});
      }
    }
    return missing.some((h) => counts.has(h));
  }
}

async function readHistory(root: string, since: number): Promise<RepoCommit[]> {
  const out = await readGitHistory(
    root,
    [
      "log", "--branches", "--tags", "--remotes", "HEAD", "--no-show-signature", `--max-count=${MAX_COMMITS}`,
      `--since=@${Math.floor(since / 1000)}`, `--format=%H${SEP}%at${SEP}%ct${SEP}%s`, "--",
    ],
    TIMEOUT_MS,
  );
  const commits: RepoCommit[] = [];
  for (const line of (out ?? "").split("\n")) {
    const [hash, authored, committed, ...subject] = line.split(SEP);
    if (!hash || !committed) continue;
    commits.push({ hash, authoredAt: Number(authored) * 1000, committedAt: Number(committed) * 1000, subject: subject.join(SEP).trim() });
  }
  return commits;
}
