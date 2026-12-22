import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReflectionCommit, ReflectionPicture, ReflectionSession, ReflectionTimeline, SessionSummary } from "@teacode/protocol";
import { writeFileAtomic } from "../storage/atomic-write.ts";
import { getSessionChatDir } from "../storage/paths.ts";
import type { SessionStore } from "../storage/session-store.ts";
import type { CommitRun } from "./commit-runs.ts";
import { beats, claimedCommits, claimTo, CommitReader, repoRoots, type ClaimedCommit, type LineCounts, type RepoCommit } from "./commits.ts";
import { scanLog, type ScannedLog } from "./log-scan.ts";
import { loggedTokens, sumTokens, type LogSummary, type TokenCount } from "./log-summary.ts";
import { PictureFiles, showablePictures } from "./pictures.ts";

/** Bump when a log is summarised differently: older caches are dropped. */
const CACHE_VERSION = 2;
const CACHE_FILE = "reflection.json";
const SAVE_AFTER_MS = 1_000;
/** Commits whose line counts are kept, the last looked up. */
const COUNTS_KEPT = 5_000;
/** Logs read at once, and sessions looked at at once. */
const SCANS = 4;
const SESSIONS_AT_ONCE = 8;
const PICTURES_PER_SESSION = 6;
/** How far back `pictures` looks for enough of them. */
const PICTURE_SESSIONS = 80;

/** What is kept on disk. */
interface Cache {
  /** By `<session id>/<log's path in its folder>`. */
  logs: Map<string, ScannedLog>;
  /** By commit hash. */
  counts: Map<string, LineCounts>;
}

/** A session's logs added up. The main conversation gives the prompts, time, agents and pictures; its subagents add tokens and commits. */
interface SessionDigest {
  /** The conversation, and before it what `/clear` archived. */
  main: LogSummary[];
  /** The conversation as it stands. */
  current?: LogSummary;
  tokens?: TokenCount;
  runs: CommitRun[];
}

/**
 * The owner's sessions looked back on (`reflection.*`). Nothing happens until a
 * client asks. Each log is then summarised once, in small steps; the summaries
 * are kept in `<home>/reflection.json`, and a log that grew is read on from
 * where its summary ends.
 */
export class ReflectionService {
  private readonly store: SessionStore;
  private readonly cacheFile: string;
  private cache: Promise<Cache> | null = null;
  private readonly scans = new Map<string, Promise<ScannedLog | null>>();
  private readonly scanSlots = new Slots(SCANS);
  private readonly git = new CommitReader();
  private readonly files = new PictureFiles();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(opts: { store: SessionStore; home: string }) {
    this.store = opts.store;
    this.cacheFile = join(opts.home, CACHE_FILE);
  }

  async timeline(opts: { before?: string; limit: number }): Promise<ReflectionTimeline> {
    // What session.list lists, in its order.
    const all = await this.store.listSessions();
    await this.prune(all);
    const before = opts.before ? new Date(opts.before).toISOString() : null;
    const rest = before ? all.filter((s) => s.updatedAt < before) : all;

    const page: Array<{ session: SessionSummary; digest: SessionDigest }> = [];
    let more = false;
    for (let i = 0; i < rest.length && !more; i += SESSIONS_AT_ONCE) {
      const batch = rest.slice(i, i + SESSIONS_AT_ONCE);
      const digests = await Promise.all(batch.map((s) => this.digest(s)));
      for (const [n, session] of batch.entries()) {
        const digest = digests[n]!;
        if (!digest.main.some((m) => m.prompts > 0 || m.turns > 0)) continue;
        // Sessions active at the same moment stay on one page: the next starts strictly before it.
        if (page.length >= opts.limit && session.updatedAt !== page.at(-1)!.session.updatedAt) {
          more = true;
          break;
        }
        page.push({ session, digest });
      }
    }
    const sessions = await mapSlots(page, SESSIONS_AT_ONCE, ({ session, digest }) => this.present(session, digest, all));
    return { sessions, ...(more ? { nextBefore: page.at(-1)!.session.updatedAt } : {}) };
  }

  async pictures(limit: number): Promise<{ pictures: ReflectionPicture[] }> {
    const all = await this.store.listSessions();
    await this.prune(all);
    let found: ReflectionPicture[] = [];
    const recent = all.slice(0, PICTURE_SESSIONS);
    for (let i = 0; i < recent.length; i += SESSIONS_AT_ONCE) {
      // Nothing in a session is newer than the session: enough pictures newer than the rest end the search.
      if (found.length >= limit && found[limit - 1]!.at >= recent[i]!.updatedAt) break;
      const perSession = await Promise.all(
        recent.slice(i, i + SESSIONS_AT_ONCE).map(async (s) => this.sessionPictures(s, await this.digest(s), limit)),
      );
      found = await this.eachOnce([...found, ...perSession.flat()]);
    }
    return { pictures: found.slice(0, limit) };
  }

  /** Drops what is kept about a deleted session. */
  forget(sessionId: string): void {
    void this.loaded().then(({ logs }) => {
      for (const key of [...logs.keys()]) if (sessionOf(key) === sessionId) this.drop(logs, key);
    });
  }

  async stop(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.save();
    }
    await this.saving;
  }

  // --- a session -----------------------------------------------------------------------------

  private async present(session: SessionSummary, digest: SessionDigest, all: SessionSummary[]): Promise<ReflectionSession> {
    const [commits, pictures] = await Promise.all([
      this.commits(session, digest.runs, all),
      this.sessionPictures(session, digest, PICTURES_PER_SESSION),
    ]);
    const agents: ReflectionSession["agents"] = [];
    const add = (a: ReflectionSession["agents"][number]) => {
      if (!agents.some((b) => b.label === a.label && b.provider === a.provider)) agents.push({ label: a.label, provider: a.provider });
    };
    for (const m of digest.main) m.agents.forEach(add);
    // Replies from before authors were kept only say an alias: used where no author names that provider.
    const named = new Set(agents.map((a) => a.provider));
    for (const m of digest.main) m.olderAgents.filter((a) => !named.has(a.provider)).forEach(add);
    return {
      id: session.id,
      title: session.title,
      ...(session.cwd ? { cwd: session.cwd } : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      activeMs: digest.main.reduce((sum, m) => sum + m.activeMs, 0),
      prompts: digest.main.reduce((sum, m) => sum + m.prompts, 0),
      // Only replies nobody counted: nothing to show.
      ...(digest.tokens?.output ? { tokens: digest.tokens } : {}),
      agents,
      commits,
      pictures,
    };
  }

  private sessionPictures(session: SessionSummary, digest: SessionDigest, limit: number): Promise<ReflectionPicture[]> {
    // What `/clear` took out of the transcript stays out here.
    return showablePictures(digest.current?.pictures ?? [], session, this.files, limit);
  }

  /** Newest first, one of each picture (two sessions can hold copies of the same one). */
  private async eachOnce(pictures: ReflectionPicture[]): Promise<ReflectionPicture[]> {
    const seen = new Set<string>();
    const out: ReflectionPicture[] = [];
    for (const pic of pictures.sort((a, b) => b.at.localeCompare(a.at))) {
      const print = await this.files.print(pic.path);
      if (!print || seen.has(print)) continue;
      seen.add(print);
      out.push(pic);
    }
    return out;
  }

  private async commits(session: SessionSummary, runs: CommitRun[], all: SessionSummary[]): Promise<ReflectionCommit[]> {
    if (runs.length === 0) return [];
    const since = Math.min(...runs.map((r) => r.from)) - 60_000;
    const latest = Math.max(...runs.map((r) => r.to));
    const byHash = new Map<string, { root: string; commit: RepoCommit }>();
    for (const root of await repoRoots(runs, session.cwd)) {
      for (const commit of await this.git.history(root, since, latest)) if (!byHash.has(commit.hash)) byHash.set(commit.hash, { root, commit });
    }
    const mine: ClaimedCommit[] = [];
    for (const claimed of claimedCommits(Array.from(byHash.values(), (h) => h.commit), runs)) {
      if (claimed.claim.rank === 1 && (await this.claimedElsewhere(session, claimed, all))) continue;
      mine.push(claimed);
    }
    const rootOf = (c: ClaimedCommit) => byHash.get(c.commit.hash)!.root;
    const { counts } = await this.loaded();
    for (const root of new Set(mine.map((c) => rootOf(c)))) {
      const hashes = mine.filter((c) => rootOf(c) === root).map((c) => c.commit.hash);
      if (await this.git.lineCounts(root, hashes, counts)) this.saveSoon();
    }
    return mine.map(({ commit, at }) => ({ hash: commit.hash, subject: commit.subject, at: new Date(at).toISOString(), ...counts.get(commit.hash) }));
  }

  /** Whether another session that was around then has as good a claim to the commit (then nobody can say whose it is) or a better one. */
  private async claimedElsewhere(session: SessionSummary, { commit, claim }: ClaimedCommit, all: SessionSummary[]): Promise<boolean> {
    const at = new Date(commit.authoredAt).toISOString();
    const others = all.filter((s) => s.id !== session.id && s.createdAt <= at && s.updatedAt >= at);
    for (const other of others) {
      const theirs = claimTo(commit, (await this.digest(other)).runs);
      if (theirs && !beats(claim, theirs)) return true;
    }
    return false;
  }

  // --- its logs ------------------------------------------------------------------------------

  private async digest(session: SessionSummary): Promise<SessionDigest> {
    const dir = getSessionChatDir(this.store.paths, session.id);
    const logs = await conversationLogs(dir);
    const scanned = await Promise.all(
      logs.map(async (rel) => {
        // A side question's log starts with a copy of the conversation it was asked in.
        const btw = /(?:^|\/)(sub-btw-[^/]+)\//.test(rel);
        const since = btw ? await createdAt(join(dir, rel, "..", "meta.json"), session.createdAt) : session.createdAt;
        return { rel, log: await this.scan(`${session.id}/${rel}`, join(dir, rel), since) };
      }),
    );
    const digest: SessionDigest = { main: [], runs: [] };
    for (const { rel, log } of scanned) {
      if (!log) continue;
      if (!/(?:^|\/)sub-/.test(rel)) digest.main.push(log.summary);
      if (rel === "session.jsonl") digest.current = log.summary;
      digest.tokens = sumTokens(digest.tokens, loggedTokens(log.summary));
      digest.runs.push(...log.summary.runs);
    }
    return digest;
  }

  private scan(key: string, path: string, since: string): Promise<ScannedLog | null> {
    const running = this.scans.get(key);
    if (running) return running;
    const scan = (async () => {
      const { logs } = await this.loaded();
      const prev = logs.get(key);
      const log = await this.scanSlots.run(() => scanLog(path, since, this.store.paths.tmpRoot, prev)).catch(() => null);
      if (log && log !== prev) {
        logs.set(key, log);
        this.saveSoon();
      } else if (!log && prev) this.drop(logs, key);
      return log;
    })().finally(() => this.scans.delete(key));
    this.scans.set(key, scan);
    return scan;
  }

  // --- the cache -----------------------------------------------------------------------------

  private loaded(): Promise<Cache> {
    this.cache ??= readFile(this.cacheFile, "utf8")
      .then((raw) => {
        const kept = JSON.parse(raw) as { version?: number; logs: Record<string, ScannedLog>; counts: Record<string, LineCounts> };
        if (kept.version !== CACHE_VERSION) throw new Error("Written by another version");
        return { logs: new Map(Object.entries(kept.logs)), counts: new Map(Object.entries(kept.counts)) };
      })
      .catch(() => ({ logs: new Map(), counts: new Map() }));
    return this.cache;
  }

  /** Forgets sessions deleted some other way (a folder removed while the daemon was off). */
  private async prune(all: SessionSummary[]): Promise<void> {
    const { logs } = await this.loaded();
    const ids = new Set(all.map((s) => s.id));
    for (const key of [...logs.keys()]) if (!ids.has(sessionOf(key))) this.drop(logs, key);
  }

  private drop(logs: Cache["logs"], key: string): void {
    if (logs.delete(key)) this.saveSoon();
  }

  private saveSoon(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, SAVE_AFTER_MS);
    this.saveTimer.unref?.();
  }

  private save(): void {
    this.saving = this.saving.then(async () => {
      const { logs, counts } = await this.loaded();
      const kept = { version: CACHE_VERSION, logs: Object.fromEntries(logs), counts: Object.fromEntries([...counts].slice(-COUNTS_KEPT)) };
      // Only a cache: when it can't be written the logs are read again next time.
      await writeFileAtomic(this.cacheFile, JSON.stringify(kept)).catch(() => {});
    });
  }
}

const sessionOf = (key: string) => key.slice(0, key.indexOf("/"));

/** A session's logs, relative to its folder: `/clear`ed conversations before the current one, subagents' among them. */
async function conversationLogs(dir: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (rel: string): Promise<void> => {
    const entries = await readdir(join(dir, rel), { withFileTypes: true }).catch(() => []);
    const folders = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
    if (folders.includes("archive")) {
      const archives = await readdir(join(dir, rel, "archive"), { withFileTypes: true }).catch(() => []);
      for (const a of archives.filter((e) => e.isDirectory()).map((e) => e.name).sort()) await visit(`${rel}archive/${a}/`);
    }
    for (const name of folders) if (name.startsWith("sub-")) await visit(`${rel}${name}/`);
    if (entries.some((e) => e.isFile() && e.name === "session.jsonl")) out.push(`${rel}session.jsonl`);
  };
  await visit("");
  return out;
}

async function createdAt(metaFile: string, fallback: string): Promise<string> {
  try {
    const meta = JSON.parse(await readFile(metaFile, "utf8")) as { createdAt?: string };
    return meta.createdAt ?? fallback;
  } catch {
    return fallback;
  }
}

/** Runs at most `count` things at once; the rest wait their turn. */
class Slots {
  private readonly waiting: Array<() => void> = [];

  constructor(private count: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.count > 0) this.count--;
    else await new Promise<void>((go) => this.waiting.push(go));
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.count++;
    }
  }
}

async function mapSlots<T, R>(items: readonly T[], count: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const slots = new Slots(count);
  return Promise.all(items.map((item) => slots.run(() => fn(item))));
}
