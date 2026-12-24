// The sandbox core the engine owns: which sessions are sandboxed, one host
// worker per sandboxed session, the network grants, and the kept write
// grants' lifecycle. Implements SandboxControl for the Discord adapter.
//
// How a network ask flows: a sandboxed command connects to a host no rule
// allows -> srt's proxy (in the session's worker) calls its ask callback ->
// the worker sends `ask` to the daemon -> handleAsk: a folder grant for
// (cwd, host, port) allows (and refreshes it), a "just this turn" answer for
// it allows, else the registered NetworkAsker (Discord's card) is asked, with
// no timeout of our own beyond the turn -> `answer` back to the worker ->
// srt allows, or answers the client 403 with the reason.
//
// Grants are answered here on every ask rather than pushed into the worker's
// allowlist (srt `updateConfig`/`registerCommandNetworkLists`): srt asks again
// for each connection (it caches no answers), so the daemon sees every use of
// a folder grant, which is what refreshes its 7-day idle clock, an expired one
// stops at once, and a "turn" answer ends with the turn without telling the
// worker. The cost is one local round trip per new connection to such a host.
//
// Search grants (owner, 2026-12-18): the hosts a `tc web_search` returned in a
// sandboxed session open without an ask until the turn ends, for the daemon's
// own fetches and navigation (checkNetwork) and for the session's commands
// (handleAsk: `curl` to a result host doesn't ask), unless the owner turned
// "Open sites from web results without asking" off. Only the search's own
// results grant (grantSearchResults, fed by the daemon's search backend, never
// by the agent or a fetched page). A name that resolves to this machine or a
// private network is never opened by a search grant: the daemon's fetches vet
// it before checkNetwork, and handleAsk vets it itself before allowing.

import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import hostPath, { basename, delimiter, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { addUntrustedGitRoots } from "../git/git.ts";
import { getSessionChatDir, getSessionTmpDir, resolveCwd } from "../storage/paths.ts";
import { readSettings } from "../storage/settings.ts";
import { createLazyFolder } from "../storage/session-folder.ts";
import type { SessionMeta, SessionStore } from "../storage/session-store.ts";
import type { ShellDirs } from "./agent-paths.ts";
import { DEFAULT_NETWORK_ALLOWLIST, DEFAULT_NETWORK_SUMMARY, onDefaultAllowlist } from "./allowlist.ts";
import { probeAvailability } from "./availability.ts";
import { systemResolver, vetHost, type HostResolver } from "./limits.ts";
import { SandboxGrantsStore, grantFolderKey, type NetworkGrant } from "./grants-store.ts";
import { processTransport, SandboxHost, type SandboxedProc, type WorkerTransport } from "./host.ts";
import type { WorkerPolicy } from "./protocol.ts";
import { pythonPathDirs, SharedPython, SHARED_PYTHON_PACKAGES, PYTHON_VERSION } from "./python.ts";
import { SandboxToolchain } from "./toolchain.ts";
import {
  prepareSandboxRoot,
  sandboxRoot,
  sandboxWorkRoot,
  sessionSandboxDir,
  stageRuntime,
  stageSrtWin,
  type StagedRuntime,
} from "./staging.ts";
import { networkDecision, type NetworkAnswer, type NetworkAsker, type NetworkDecision, type SandboxAvailability, type SandboxControl } from "./types.ts";

/** The path rules of the system a policy is for: macOS/Linux ones on any host, so their policies can be tested on Windows too. */
function pathsOf(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? hostPath : posix;
}

/**
 * The user's own credential and session stores in the home folder: never
 * readable from the sandbox (Windows: denied when srt's profile grant is
 * there; macOS/Linux: inside the denied home, and never re-opened).
 */
export function profileSecretDirs(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const { join } = pathsOf(platform);
  const dirs = [".ssh", ".aws", ".azure", ".gnupg", ".docker", ".kube", ".claude", ".codex", ".netrc", ".git-credentials", ".pypirc", ".mozilla", ".config/gh"].map((d) =>
    join(home, d),
  );
  if (platform === "darwin") dirs.push(join(home, "Library"));
  // srt's Windows grant keeps its own credential exclusions (cargo's, npm's tokens…) and reads
  // tool folders (.cargo\bin) commands need; elsewhere nothing is re-opened beside them.
  if (platform !== "win32") {
    dirs.push(join(home, ".config"), join(home, ".local", "share"), join(home, ".gitconfig"), join(home, ".npmrc"), join(home, ".cargo"));
  } else {
    const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    const roaming = process.env.APPDATA || join(home, "AppData", "Roaming");
    dirs.push(
      join(local, "Google", "Chrome", "User Data"),
      join(local, "Microsoft", "Edge", "User Data"),
      join(local, "BraveSoftware", "Brave-Browser", "User Data"),
      join(local, "Vivaldi", "User Data"),
      join(local, "Chromium", "User Data"),
      join(roaming, "Mozilla", "Firefox"),
      join(roaming, "Opera Software"),
      join(local, "teacode"),
      join(roaming, "teacode"),
      join(roaming, "GitHub CLI"),
    );
  }
  return dirs;
}

/**
 * What sandboxed commands may read (see SandboxService.readPolicy). Pure, so
 * each system's policy is testable anywhere.
 */
export function sandboxReadPolicy(input: {
  platform: NodeJS.Platform;
  home: string;
  /** teacode's own folders: its home, the chat root, the temp root. */
  own: string[];
  /** The session's write roots (its folder, extra folders, sandbox folder). */
  writable: string[];
  /** Other folders commands must read (the shared Python, the toolchain). */
  required: string[];
  /** The PATH commands get. */
  path: string;
  execPath: string;
  profileGrant?: "none" | "granted";
  exists?: (p: string) => boolean;
}): { denyRead: string[]; allowRead?: string[] } {
  const exists = input.exists ?? existsSync;
  const { basename, dirname, isAbsolute, resolve } = pathsOf(input.platform);
  const onWindows = input.platform === "win32";
  const same = onWindows ? samePath : (a: string, b: string) => resolve(a) === resolve(b);
  const inside = onWindows
    ? isInside
    : (child: string, parent: string) => same(child, parent) || resolve(child).startsWith(`${resolve(parent).replace(/\/+$/, "")}/`);
  const home = resolve(input.home);
  const unique = (list: string[]) => list.map((p) => resolve(p)).filter((p, i, all) => all.findIndex((q) => same(q, p)) === i);
  if (onWindows) {
    const granted = input.profileGrant !== "none";
    return {
      denyRead: unique([...input.own, ...profileSecretDirs(home, "win32")])
        .filter((p) => exists(p))
        .filter((p) => !input.writable.some((w) => inside(w, p) || inside(p, w)))
        .filter((p) => granted || !inside(p, home)),
    };
  }
  const sensitive = unique([...input.own, ...profileSecretDirs(home, input.platform)]);
  // The home folder whole, and teacode's folders wherever they are (TEACODE_HOME may be elsewhere).
  const denyRead = unique([home, ...input.own]).filter((p) => exists(p));
  const tools: string[] = [];
  for (const dir of input.path.split(":")) {
    if (!dir.trim() || !isAbsolute(dir)) continue;
    const d = resolve(dir);
    if (!inside(d, home)) continue;
    tools.push(d);
    // A toolchain's own folder (~/.bun, ~/.nvm/versions/node/v22): its libraries sit beside bin.
    if (basename(d) === "bin") tools.push(dirname(d));
  }
  const exeDir = dirname(resolve(input.execPath));
  if (inside(exeDir, home)) tools.push(exeDir);
  // A tool folder is re-opened only when it neither lies in nor holds anything sensitive.
  const safeTool = (d: string) =>
    !same(d, home) && inside(d, home) && !sensitive.some((x) => inside(d, x) || inside(x, d)) && exists(d);
  // One inside a required folder is open already (and listing it would change the policy as tools get ready).
  const allowRead = unique([...input.writable, ...input.required, ...tools.filter(safeTool).filter((d) => !input.required.some((r) => inside(d, r)))]);
  return { denyRead, allowRead };
}

/** Hosts every sandboxed session may reach without asking. */
export { DEFAULT_NETWORK_ALLOWLIST } from "./allowlist.ts";

const AVAILABILITY_TTL_MS = 15_000;
/** A worker with nothing running for this long is stopped (it restarts in about a second when needed). */
const WORKER_IDLE_MS = 10 * 60_000;

/** A sandboxed session, ready to run commands (what ShellManager gets). */
export interface SandboxRunner {
  /** Where command scripts go: readable inside the sandbox (the session's sandbox folder). */
  scriptDir: string;
  /** The session's cwd as the sandbox sees it (its write root). */
  cwd: string;
  /** Variables every command gets (PATH, HOME, TMP, uv's). */
  env: Record<string, string>;
  run(req: { command: string; cwd: string; env: Record<string, string> }): SandboxedProc;
}

export type SandboxPrepared = { ok: true; runner: SandboxRunner } | { ok: false; reason: string };

export interface SandboxServiceDeps {
  store: SessionStore;
  /** The daemon's home (`~/.teacode`): sandbox.db lives here, and sandboxed commands can't read it. */
  home: string;
  isTurnRunning(sessionId: string): boolean;
  /**
   * Stops every running turn of the session (its main agent's and its
   * subagents', as a stop from the user does), resolving once they are
   * stopped. Turning the sandbox off waits on this: a turn started inside the
   * sandbox (a friend's, maybe) never carries on outside it.
   */
  stopTurns?(sessionId: string): Promise<void>;
  /** Fork a session without its vendor agents' native conversations (the fork replays): returns the new id. */
  fork(sessionId: string, opts: { title?: string }): Promise<string>;
  /** The session's meta changed (session.updated). */
  sessionChanged(sessionId: string): void;
  /** The daemon's loopback URL, which `tc` in the sandbox reaches through srt's proxy. */
  daemonUrl(): string | undefined;
  /** The shell commands run in: bash (Git Bash on Windows). Null: none fit. */
  shell(): string | null;
  /** "Open sites from web results without asking" (default: settings.json's `openSearchResults`). */
  openSearchResults?: () => boolean;
  /** Resolves names before a search grant lets a command reach them (default: the system's). */
  resolveHost?: HostResolver;
  /** Test seams. */
  availability?: () => Promise<SandboxAvailability>;
  transport?: (sessionId: string, policy: WorkerPolicy, workerEnv: Record<string, string>) => WorkerTransport;
  stage?: () => Promise<{ srtWin: string | null; runtime: StagedRuntime | null }>;
  forgetRoots?: (roots: string[]) => Promise<void>;
  python?: SharedPython | null;
  /** pandoc, ImageMagick, ripgrep, Remotion and the system's ffmpeg (toolchain.ts). Null: none. */
  tools?: SandboxToolchain | null;
  now?: () => number;
  /** The sandbox root (staging, session folders). Default: sandboxRoot(). */
  root?: string;
  /** Default: `<home>/sandbox.db`. */
  dbPath?: string;
  log?: (msg: string) => void;
}

interface LiveHost {
  host: SandboxHost;
  fingerprint: string;
  cwd: string;
  runner: SandboxRunner;
  lastUsed: number;
}

function samePath(a: string, b: string): boolean {
  return grantFolderKey(a) === grantFolderKey(b);
}

function isInside(child: string, parent: string): boolean {
  const c = grantFolderKey(child);
  const p = grantFolderKey(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep) || (process.platform !== "win32" && c.startsWith(`${p}/`));
}

/** The http(s) hosts (lower case, no trailing dot) and ports of some result URLs, in order, once each. */
export function searchResultHosts(urls: readonly string[]): Array<{ host: string; port: number }> {
  const out = new Map<string, { host: string; port: number }>();
  for (const raw of urls) {
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      continue;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") continue;
    if (u.username || u.password) continue;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (!host) continue;
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    if (!out.has(`${host}:${port}`)) out.set(`${host}:${port}`, { host, port });
  }
  return [...out.values()];
}

/** How to make a video here: what differs from Remotion's own docs. */
export const REMOTION_NOTE =
  "- Remotion videos: write the project (e.g. src/index.ts with registerRoot), then `remotion render src/index.ts <composition-id> out.mp4`; `remotion still` renders one frame, to check a layout before a full render. Don't `npm install` remotion, @remotion/* or react: `remotion` links its own copies into node_modules, and its Chrome is included. The page has no internet: download images and fonts into public/ and use staticFile().";

export class SandboxService implements SandboxControl {
  private asker: NetworkAsker | null = null;
  private grantsDb: SandboxGrantsStore | null = null;
  private readonly hosts = new Map<string, LiveHost>();
  private readonly starting = new Map<string, Promise<SandboxPrepared>>();
  private availabilityCache: { at: number; value: Promise<SandboxAvailability> } | null = null;
  private staged: Promise<{ srtWin: string | null; runtime: StagedRuntime | null }> | null = null;
  /** sessionId -> "host:port" answered "just this turn". */
  /** sessionId -> "host:port" -> who answered "just this turn" (undefined: not known). */
  private readonly turnGrants = new Map<string, Map<string, string | undefined>>();
  /** sessionId -> "host:port" a `tc web_search` returned this turn (see the top of this file). */
  private readonly searchGrants = new Map<string, Set<string>>();
  /** Asks waiting on a person, by "session|host|port" (one card per destination at a time). */
  private readonly pendingAsks = new Map<string, { sessionId: string; inTurn: boolean; promise: Promise<NetworkDecision>; cancel: (reason: string) => void }>();
  private readonly python: SharedPython | null;
  private readonly tools: SandboxToolchain | null;
  private readonly now: () => number;
  private readonly root: string;
  private readonly log: (msg: string) => void;

  constructor(private readonly deps: SandboxServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.root = deps.root ?? sandboxRoot();
    this.python = deps.python === undefined ? new SharedPython(this.root) : deps.python;
    this.tools = deps.tools === undefined ? new SandboxToolchain(this.root) : deps.tools;
    this.log = deps.log ?? ((msg) => console.warn(`[sandbox] ${msg}`));
    // The daemon's own git (branch switcher, Discord /branch) stays hardened in these folders.
    this.dropGitRoots = addUntrustedGitRoots(() => this.writableRoots());
  }

  private readonly dropGitRoots: () => void;

  /**
   * Every folder a sandboxed command can write, or wrote and may have left
   * something in: the sandbox root (session and work folders), the kept
   * write grants of every session, and the live workers' roots.
   */
  writableRoots(): string[] {
    const roots = [this.root];
    for (const live of this.hosts.values()) roots.push(...live.host.policy.filesystem.allowWrite);
    if (this.dbExists()) for (const { root } of this.grants().roots()) roots.push(root);
    return roots;
  }

  // --- SandboxControl --------------------------------------------------------

  availability(): Promise<SandboxAvailability> {
    const cached = this.availabilityCache;
    if (cached && this.now() - cached.at < AVAILABILITY_TTL_MS) return cached.value;
    const value = (this.deps.availability ?? probeAvailability)().catch(
      (err: unknown): SandboxAvailability => ({ ok: false, code: "error", reason: `the sandbox check failed: ${err instanceof Error ? err.message : String(err)}` }),
    );
    this.availabilityCache = { at: this.now(), value };
    return value;
  }

  async isSandboxed(sessionId: string): Promise<boolean> {
    return (await this.deps.store.loadMeta(sessionId).catch(() => null))?.sandbox?.enabled === true;
  }

  async setSandboxed(sessionId: string, on: boolean): Promise<void> {
    const meta = await this.deps.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    if (on) {
      if (meta.sandbox?.enabled) return;
      meta.sandbox = { enabled: true };
      await this.giveOwnFolderIfNeeded(meta);
      await this.deps.store.saveMeta(meta);
    } else {
      if (!meta.sandbox) return;
      // A turn started inside the sandbox stops first: it never continues outside it.
      if (this.deps.isTurnRunning(sessionId)) {
        if (!this.deps.stopTurns) throw new Error("A turn is running in the sandbox: stop it before turning the sandbox off.");
        await this.deps.stopTurns(sessionId);
        if (this.deps.isTurnRunning(sessionId)) throw new Error("The session's turn didn't stop, so its sandbox stays on. Try again in a moment.");
      }
      delete meta.sandbox;
      await this.deps.store.saveMeta(meta);
      await this.release(sessionId, { removeFolder: true });
    }
    this.deps.sessionChanged(sessionId);
  }

  async forkSandboxed(sessionId: string, opts: { title?: string } = {}): Promise<string> {
    const id = await this.deps.fork(sessionId, opts);
    const meta = await this.deps.store.loadMeta(id);
    if (!meta) throw new Error(`The fork of ${sessionId} went missing`);
    // Sandboxed from its first turn, in a folder of its own: the source's
    // folder (often the owner's project) is not the fork's to write.
    meta.sandbox = { enabled: true };
    delete meta.autoCwd;
    meta.cwdPending = false;
    await this.giveOwnFolder(meta);
    await this.deps.store.saveMeta(meta);
    this.deps.sessionChanged(id);
    return id;
  }

  isTurnRunning(sessionId: string): boolean {
    return this.deps.isTurnRunning(sessionId);
  }

  setNetworkAsker(asker: NetworkAsker | null): void {
    this.asker = asker;
  }

  // --- for the engine and ShellManager ----------------------------------------

  /**
   * A sandboxed session's runner, its worker started (or reused) for the
   * session's current folder. Null: the session isn't sandboxed (run as
   * always). `{ ok: false }`: it is, and nothing may run (the reason says
   * why); never a fallback to running unsandboxed.
   */
  async prepare(sessionId: string, opts: { cwd?: string } = {}): Promise<SandboxPrepared | null> {
    const meta = await this.deps.store.loadMeta(sessionId).catch(() => null);
    if (!meta?.sandbox?.enabled) return null;
    const pending = this.starting.get(sessionId);
    if (pending) {
      await pending.catch(() => null);
    }
    const job = this.prepareFor(meta, opts.cwd);
    this.starting.set(sessionId, job);
    try {
      return await job;
    } finally {
      if (this.starting.get(sessionId) === job) this.starting.delete(sessionId);
    }
  }

  /**
   * TODO(S3): the hook vendor adapters call to run a vendor agent's own tools
   * in the session's sandbox (Claude Code wrapped in srt). Until then a
   * vendor's own tools are not sandboxed: only teacode's bash (built in and
   * the MCP bash tool) and `tc` go through here.
   */
  sandboxFor(sessionId: string): Promise<SandboxPrepared | null> {
    return this.prepare(sessionId);
  }

  private async prepareFor(meta: SessionMeta, cwdOverride?: string): Promise<SandboxPrepared> {
    const fail = (reason: string): SandboxPrepared => ({ ok: false, reason: `Not run: ${reason}.` });
    const available = await this.availability();
    if (!available.ok) return fail(available.reason);
    const shell = this.deps.shell();
    if (!shell) return fail("sandboxed sessions need bash (Git for Windows on Windows)");
    const rawCwd = cwdOverride ?? meta.cwd;
    if (!rawCwd || rawCwd.trim() === "~") return fail("this sandboxed session has no folder of its own yet");
    const cwd = resolve(resolveCwd(rawCwd));
    const unsafe = this.unsafeRoot(cwd);
    if (unsafe) return fail(unsafe);
    let staged: { srtWin: string | null; runtime: StagedRuntime | null };
    try {
      staged = await this.stage();
    } catch (err) {
      this.staged = null;
      return fail(`couldn't stage the sandbox's files (${err instanceof Error ? err.message : String(err)})`);
    }
    if (process.platform === "win32" && (!staged.srtWin || !staged.runtime)) return fail("the sandbox's files couldn't be staged");

    const sbxDir = sessionSandboxDir(meta.id, { root: this.root });
    const scriptDir = join(sbxDir, "scripts");
    for (const d of [join(sbxDir, "tmp"), join(sbxDir, "home"), scriptDir, join(sbxDir, "uv-cache")]) {
      await mkdir(d, { recursive: true });
    }
    const writeRoots = (meta.sandbox?.writeRoots ?? []).map((r) => resolve(r));
    for (const r of writeRoots) {
      const bad = this.unsafeRoot(r);
      if (bad) return fail(bad.replace("this session's folder", `the extra write folder ${r}`));
    }
    const env0 = this.commandEnv(sbxDir, staged.runtime, shell);
    const loopback = this.loopbackEntries();
    const policy: WorkerPolicy = {
      network: { allowedDomains: [...DEFAULT_NETWORK_ALLOWLIST, ...loopback], deniedDomains: [] },
      filesystem: {
        ...this.readPolicy([cwd, ...writeRoots, sbxDir], available.profileGrant, env0.PATH ?? ""),
        allowWrite: [cwd, ...writeRoots, sbxDir],
        denyWrite: [],
      },
      ...(staged.srtWin ? { srtWinPath: staged.srtWin } : {}),
      shell,
      // The session's token and Discord capability reach the sandbox as sentinels only (loopback-secrets.ts).
      ...(loopback.length ? { loopbackSecrets: { targets: loopback } } : {}),
    };
    const fingerprint = JSON.stringify(policy);
    const live = this.hosts.get(meta.id);
    if (live && live.host.alive && live.fingerprint === fingerprint) {
      live.lastUsed = this.now();
      return { ok: true, runner: live.runner };
    }
    if (live) {
      // The folder (or the policy) changed: a new worker, and the old folder's
      // kept grant goes once no session needs it.
      this.hosts.delete(meta.id);
      live.host.stop("the sandbox restarted for the session's new folder");
      const dropped = live.host.policy.filesystem.allowWrite.filter((r) => !policy.filesystem.allowWrite.some((n) => samePath(n, r)));
      const forget = dropped.map((r) => this.grants().releaseRoot(r, meta.id)).filter((r): r is string => r !== null);
      if (forget.length) await this.forget(forget);
    }

    const env = () => this.commandEnv(sbxDir, staged.runtime, shell);
    for (const r of policy.filesystem.allowWrite) this.grants().addRoot(r, meta.id);
    const transport = (this.deps.transport ?? ((_id, _p, workerEnv) => processTransport(workerEnv)))(
      meta.id,
      policy,
      this.workerEnv(env().PATH!),
    );
    const sessionId = meta.id;
    const host = new SandboxHost(
      transport,
      policy,
      (dest) => this.handleAsk(sessionId, cwd, dest.host, dest.port),
      () => {
        if (this.hosts.get(sessionId)?.host === host) this.hosts.delete(sessionId);
      },
    );
    const runner: SandboxRunner = {
      scriptDir,
      cwd,
      // Read per command: the shared Python and the tools join PATH once they are set up.
      get env() {
        return env();
      },
      run: (req) => host.run(req),
    };
    this.hosts.set(sessionId, { host, fingerprint, cwd, runner, lastUsed: this.now() });
    this.armIdleSweep();
    try {
      await host.ready();
    } catch (err) {
      if (this.hosts.get(sessionId)?.host === host) this.hosts.delete(sessionId);
      host.stop();
      return fail(`the sandbox couldn't start (${err instanceof Error ? err.message : String(err)})`);
    }
    // Opt-in only: never download the sandbox toolchain or uv Python packages in the background unless the owner enabled them.
    const sbxTools = readSettings(this.deps.home).sandboxTools;
    if (sbxTools?.python === true) {
      void this.python?.ensure().then((s) => {
        if (s.state === "failed") this.log(`shared Python: ${s.reason}`);
      });
    }
    if (sbxTools?.toolchain === true) {
      void this.tools?.ensure((msg) => this.log(`tools: ${msg}`));
    }
    return { ok: true, runner };
  }

  /** Explicitly start setting up the opt-in uv Python environment (and yt-dlp). */
  triggerPythonSetup(): void {
    void this.python?.ensure().then((s) => {
      if (s.state === "failed") this.log(`shared Python: ${s.reason}`);
    });
  }

  /** Explicitly start downloading the opt-in sandbox toolchain (pandoc, ImageMagick, ripgrep, Remotion). */
  triggerToolchainSetup(): void {
    void this.tools?.ensure((msg) => this.log(`tools: ${msg}`));
  }

  /** Current status of optional sandbox tools (without triggering any background downloads). */
  toolsStatus(): {
    pandoc: string;
    imagemagick: string;
    ripgrep: string;
    ffmpeg: string;
    remotion: string;
    python: string;
  } {
    const py = this.python?.state;
    return {
      pandoc: this.tools?.state("pandoc")?.state ?? "absent",
      imagemagick: this.tools?.state("imagemagick")?.state ?? "absent",
      ripgrep: this.tools?.state("ripgrep")?.state ?? "absent",
      ffmpeg: this.tools?.state("ffmpeg")?.state ?? "absent",
      remotion: this.tools?.state("remotion")?.state ?? "absent",
      python: py?.state ?? "absent",
    };
  }

  private stage(): Promise<{ srtWin: string | null; runtime: StagedRuntime | null }> {
    this.staged ??= (async () => {
      if (this.deps.stage) return this.deps.stage();
      if (process.platform !== "win32") return { srtWin: null, runtime: null };
      const [srtWin, runtime] = await Promise.all([stageSrtWin(this.root), stageRuntime(this.root)]);
      return { srtWin, runtime };
    })();
    return this.staged;
  }

  /** Why `dir` can't be a write root, or null when it can. */
  private unsafeRoot(dir: string): string | null {
    const home = resolve(homedir());
    const paths = this.deps.store.paths;
    const guarded = [this.deps.home, paths.chatRoot, paths.tmpRoot, this.root];
    const work = sandboxWorkRoot(this.root);
    const inWork = work !== null && isInside(dir, work) && !samePath(dir, work);
    const root = resolve(dir) === resolve(dirname(resolve(dir)));
    const bad =
      root ||
      isInside(home, dir) ||
      guarded.some((g) => (isInside(dir, g) && !(inWork && samePath(g, this.root))) || isInside(g, dir));
    return bad ? `this session's folder (${dir}) can't be written from the sandbox: give the session a project folder of its own` : null;
  }

  /** The daemon's own loopback port, so `tc` reaches it through srt's proxy. */
  private loopbackEntries(): string[] {
    const url = this.deps.daemonUrl();
    if (!url) return [];
    try {
      const u = new URL(url);
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      const host = u.hostname.startsWith("[") ? u.hostname : u.hostname;
      // The address only, never `localhost`: that name can resolve to ::1, where the daemon
      // doesn't listen and anything else could, and the proxy would hand it the real secret.
      return [`${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`];
    } catch {
      return [];
    }
  }

  /**
   * What sandboxed commands may read.
   *
   * Never: teacode's home (tokens, settings, sandbox.db, other sessions'
   * sandbox folders), the chats and tool logs of every session, and the
   * user's credential stores.
   *
   * Windows: srt-sandbox can't read the user's profile at all unless srt's
   * profile read grant is recorded (`availability().profileGrant`). Without
   * it, in-profile paths need no deny (and each would cost an ACE walk);
   * with it, they all get one, which srt writes on every granted path they
   * cover. A path holding one of the session's own write roots is left out
   * (a deny above it would shadow the grant beneath it).
   *
   * macOS/Linux: commands run as the user, so the whole home folder is denied
   * and only what a command needs is re-opened (srt ranks `allowRead` first):
   * the session's folders, the shared Python, and the tool folders on PATH
   * that hold nothing sensitive.
   */
  private readPolicy(writable: string[], profileGrant: "none" | "granted" | undefined, path: string): { denyRead: string[]; allowRead?: string[] } {
    const paths = this.deps.store.paths;
    return sandboxReadPolicy({
      platform: process.platform,
      home: homedir(),
      own: [this.deps.home, paths.chatRoot, paths.tmpRoot],
      writable,
      required: [...(this.python ? [this.python.installDir] : []), ...(this.tools ? [this.tools.toolsDir] : [])],
      path,
      execPath: process.execPath,
      profileGrant,
    });
  }

  /** Variables every sandboxed command gets, on top of what srt gives it. */
  private commandEnv(sbxDir: string, runtime: StagedRuntime | null, shell: string): Record<string, string> {
    const pathDirs: string[] = [];
    if (runtime) pathDirs.push(runtime.binDir);
    const py = this.python?.state;
    if (py?.state === "ready") pathDirs.push(...pythonPathDirs(py.python));
    if (this.tools) pathDirs.push(...this.tools.pathDirs());
    if (process.platform === "win32") {
      const git = /^(.*\\Git)\\(?:usr\\)?bin\\bash\.exe$/i.exec(shell);
      if (git) pathDirs.push(`${git[1]}\\usr\\bin`, `${git[1]}\\bin`, `${git[1]}\\mingw64\\bin`);
    }
    const profile = resolve(homedir());
    for (const p of (process.env.PATH ?? process.env.Path ?? "").split(delimiter)) {
      if (!p.trim()) continue;
      // The profile's folders aren't readable to the sandbox, and their names say who the user is.
      if (process.platform === "win32" && isInside(p, profile)) continue;
      if (!pathDirs.some((d) => samePath(d, p))) pathDirs.push(p);
    }
    const tmp = join(sbxDir, "tmp");
    const env: Record<string, string> = {
      PATH: pathDirs.join(delimiter),
      HOME: join(sbxDir, "home"),
      TMPDIR: tmp,
      TMP: tmp,
      TEMP: tmp,
      TEACODE_SANDBOXED: "1",
      UV_CACHE_DIR: join(sbxDir, "uv-cache"),
      UV_PYTHON_DOWNLOADS: "never",
      UV_PYTHON_PREFERENCE: "only-managed",
      UV_LINK_MODE: "copy",
      PYTHONUTF8: "1",
    };
    if (this.python) env.UV_PYTHON_INSTALL_DIR = this.python.installDir;
    if (py?.state === "ready") env.UV_PYTHON = py.python;
    if (runtime?.uv) env.UV = runtime.uv;
    return env;
  }

  /**
   * The worker's own environment. Windows: the daemon's, PATH set to the
   * sandbox's (srt-win hands its commands PATH and nothing else). macOS/Linux:
   * a sandboxed command inherits the worker's environment, so only the basics.
   */
  private workerEnv(path: string): Record<string, string> {
    if (process.platform === "win32") {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== "PATH") env[k] = v;
      env.PATH = path;
      return env;
    }
    const env: Record<string, string> = { PATH: path };
    for (const k of ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "SHELL", "TMPDIR"]) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    return env;
  }

  private idleTimer: ReturnType<typeof setInterval> | null = null;

  /** Stops workers that have run nothing for a while (each is a process with srt's proxies). */
  private armIdleSweep(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      for (const [id, live] of this.hosts) {
        if (live.host.runningCount > 0 || this.now() - live.lastUsed < WORKER_IDLE_MS) continue;
        if ([...this.pendingAsks.values()].some((p) => p.sessionId === id)) continue;
        this.hosts.delete(id);
        live.host.stop("the sandbox host stopped after a while unused");
      }
      if (this.hosts.size === 0 && this.idleTimer) {
        clearInterval(this.idleTimer);
        this.idleTimer = null;
      }
    }, 60_000);
    this.idleTimer.unref?.();
  }

  // --- network asks ------------------------------------------------------------

  /** Answers a sandboxed session's network ask (see the top of this file). */
  async handleAsk(sessionId: string, cwd: string, host: string, port: number): Promise<{ allow: true; by?: string } | { allow: false; reason: string }> {
    const h = host.toLowerCase();
    const granted = this.personGranted(sessionId, cwd, h, port);
    if (granted) return { allow: true, ...granted };
    if (this.searchGranted(sessionId, h, port)) {
      // A search grant never opens this machine or a private network (the same refusal fetches get).
      const vetted = await vetHost(h, this.deps.resolveHost ?? systemResolver);
      if (!vetted.ok) return { allow: false, reason: vetted.reason };
      return { allow: true };
    }
    const asker = this.asker;
    if (!asker) return { allow: false, reason: `nobody can approve network access for this session right now (${h})` };
    const key = `${sessionId}|${h}|${port}`;
    let pending = this.pendingAsks.get(key);
    if (!pending) {
      let cancel!: (reason: string) => void;
      const cancelled = new Promise<NetworkDecision>((_res, rej) => {
        cancel = (reason) => rej(new Error(reason));
      });
      const promise = Promise.race([asker({ sessionId, cwd, host: h, port }).then(networkDecision), cancelled]);
      const entry = { sessionId, inTurn: this.deps.isTurnRunning(sessionId), promise, cancel };
      pending = entry;
      this.pendingAsks.set(key, entry);
      void promise.then(
        () => this.pendingAsks.get(key) === entry && this.pendingAsks.delete(key),
        () => this.pendingAsks.get(key) === entry && this.pendingAsks.delete(key),
      );
    }
    let answer: NetworkAnswer;
    let by: string | undefined;
    try {
      ({ answer, by } = await pending.promise);
    } catch (err) {
      return { allow: false, reason: `${h} was not approved: ${err instanceof Error ? err.message : String(err)}` };
    }
    const who = by ? { by } : {};
    if (answer === "folder") {
      try {
        this.grants().add(cwd, h, port, by);
      } catch (err) {
        this.log(`grants store: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { allow: true, ...who };
    }
    if (answer === "turn") {
      let set = this.turnGrants.get(sessionId);
      if (!set) this.turnGrants.set(sessionId, (set = new Map()));
      set.set(`${h}:${port}`, by);
      return { allow: true, ...who };
    }
    return { allow: false, reason: `access to ${h} was denied by the person running this session` };
  }

  /**
   * A destination the daemon would reach for a sandboxed session (its
   * browser, a web fetch): the same policy its commands get. The default
   * allowlist, else its folder grants, "just this turn" answers, and an ask.
   */
  async checkNetwork(
    sessionId: string,
    host: string,
    port: number,
  ): Promise<{ allow: true; via: "default" | "search" | "person"; by?: string } | { allow: false; reason: string }> {
    const h = host.toLowerCase().replace(/\.$/, "");
    if (onDefaultAllowlist(h)) return { allow: true, via: "default" };
    const meta = await this.deps.store.loadMeta(sessionId).catch(() => null);
    if (!meta?.cwd || meta.cwd.trim() === "~") {
      if (this.searchGranted(sessionId, h, port)) return { allow: true, via: "search" };
      return { allow: false, reason: `this sandboxed session has no folder yet, so ${h} can't be approved for it` };
    }
    const cwd = resolve(resolveCwd(meta.cwd));
    // A person's grant first: using a folder grant keeps it alive.
    const granted = this.personGranted(sessionId, cwd, h, port);
    if (granted) return { allow: true, via: "person", ...granted };
    if (this.searchGranted(sessionId, h, port)) return { allow: true, via: "search" };
    const answer = await this.handleAsk(sessionId, cwd, h, port);
    return answer.allow ? { allow: true, via: "person", ...(answer.by ? { by: answer.by } : {}) } : answer;
  }

  /** A person's grant for (cwd, host, port), with who gave it when known; null when there is none. */
  private personGranted(sessionId: string, cwd: string, h: string, port: number): { by?: string } | null {
    try {
      const grant = this.grants().use(cwd, h, port);
      if (grant) return grant.by ? { by: grant.by } : {};
    } catch (err) {
      this.log(`grants store: ${err instanceof Error ? err.message : String(err)}`);
    }
    const turn = this.turnGrants.get(sessionId);
    if (!turn?.has(`${h}:${port}`)) return null;
    const by = turn.get(`${h}:${port}`);
    return by ? { by } : {};
  }

  /** "Open sites from web results without asking" is on (the default). */
  openSearchResults(): boolean {
    if (this.deps.openSearchResults) return this.deps.openSearchResults();
    try {
      return readSettings(this.deps.home).openSearchResults;
    } catch {
      return true;
    }
  }

  private searchGranted(sessionId: string, h: string, port: number): boolean {
    return this.openSearchResults() && this.searchGrants.get(sessionId)?.has(`${h}:${port}`) === true;
  }

  /**
   * The result URLs a `tc web_search` of the session returned (from the
   * daemon's search backend only): their hosts open for the rest of the turn,
   * on the result's own port and on 80 and 443 (http to https redirects); a
   * `www.` host also covers the bare name and the other way round. Returns
   * the hosts granted, or none when the setting is off.
   */
  grantSearchResults(sessionId: string, urls: readonly string[]): string[] {
    const hosts = searchResultHosts(urls);
    if (hosts.length === 0 || !this.openSearchResults()) return [];
    let set = this.searchGrants.get(sessionId);
    if (!set) this.searchGrants.set(sessionId, (set = new Set()));
    for (const { host, port } of hosts) {
      const names = host.startsWith("www.") ? [host, host.slice(4)] : [host, `www.${host}`];
      for (const n of names) for (const p of new Set([port, 80, 443])) set.add(`${n}:${p}`);
    }
    return [...new Set(hosts.map((x) => x.host))];
  }

  /**
   * Where the daemon may read and write by path for a sandboxed session: its
   * folder, its extra write folders, its sandbox folder, and its own chat and
   * temp folders (attachments, browser captures, offloaded tool output).
   */
  /** A sandboxed session's shell folders (HOME, TEMP), for the paths its agent writes (agent-paths.ts). */
  shellDirs(meta: SessionMeta): ShellDirs | undefined {
    if (!meta.sandbox?.enabled) return undefined;
    const dir = sessionSandboxDir(meta.id, { root: this.root });
    return { home: join(dir, "home"), tmp: join(dir, "tmp") };
  }

  sessionRoots(meta: SessionMeta): string[] {
    const paths = this.deps.store.paths;
    const roots: string[] = [];
    if (meta.cwd && meta.cwd.trim() !== "~") roots.push(resolve(resolveCwd(meta.cwd)));
    for (const r of meta.sandbox?.writeRoots ?? []) roots.push(resolve(r));
    roots.push(sessionSandboxDir(meta.id, { root: this.root }));
    roots.push(getSessionChatDir(paths, meta.id), getSessionTmpDir(paths, meta.id));
    return roots;
  }

  /**
   * Copies of a message's attachments where the session's sandbox can read
   * them: they're saved in the user's chat folder, inside their profile, which
   * the sandbox user can't open. Written afresh (not copied with their
   * security) so they take the sandbox folder's access. Maps original → copy;
   * one that can't be copied keeps its original path.
   */
  async readableAttachments(sessionId: string, paths: readonly string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!paths.length) return out;
    const dir = join(sessionSandboxDir(sessionId, { root: this.root }), "attachments");
    await mkdir(dir, { recursive: true });
    for (const src of paths) {
      const copy = join(dir, basename(src));
      try {
        if (!existsSync(copy)) await writeFile(copy, await readFile(src));
        out.set(src, copy);
      } catch {
        // The agent sees the original path, and the sandbox's refusal if it tries it.
      }
    }
    return out;
  }

  /**
   * A turn of the session ended. Once none runs: "just this turn" answers
   * end, and asks made during the turn that nobody answered are denied.
   */
  onTurnEnded(sessionId: string): void {
    if (this.deps.isTurnRunning(sessionId)) return;
    this.turnGrants.delete(sessionId);
    this.searchGrants.delete(sessionId);
    for (const pending of [...this.pendingAsks.values()]) {
      if (pending.sessionId === sessionId && pending.inTurn) pending.cancel("the turn ended before anyone answered");
    }
  }

  // --- lifecycle -----------------------------------------------------------------

  /** The session's folder changed: its worker restarts on the next command (see prepareFor). */
  async onCwdChanged(sessionId: string): Promise<void> {
    const live = this.hosts.get(sessionId);
    if (!live || live.host.runningCount > 0) return;
    const meta = await this.deps.store.loadMeta(sessionId).catch(() => null);
    if (meta?.cwd && samePath(resolve(resolveCwd(meta.cwd)), live.cwd)) return;
    await this.release(sessionId, { removeFolder: false });
  }

  /** The session is gone: its worker stops, its kept write grants go, and so does its sandbox folder. */
  async onSessionDeleted(sessionId: string): Promise<void> {
    await this.release(sessionId, { removeFolder: true });
  }

  /** Stops the session's worker and forgets the write roots no other session claims. */
  private async release(sessionId: string, opts: { removeFolder: boolean }): Promise<void> {
    const live = this.hosts.get(sessionId);
    this.hosts.delete(sessionId);
    live?.host.stop();
    this.turnGrants.delete(sessionId);
    this.searchGrants.delete(sessionId);
    for (const pending of [...this.pendingAsks.values()]) {
      if (pending.sessionId === sessionId) pending.cancel("the session's sandbox stopped");
    }
    if (!this.dbExists()) return;
    const sbxDir = sessionSandboxDir(sessionId, { root: this.root });
    const forget = this.grants().releaseSession(sessionId, (root) => !opts.removeFolder && samePath(root, sbxDir));
    if (!opts.removeFolder) {
      // The session's own sandbox folder stays (and claimed) while the session does.
      this.grants().addRoot(sbxDir, sessionId);
    }
    if (forget.length) await this.forget(forget);
    if (opts.removeFolder) await rm(sbxDir, { recursive: true, force: true }).catch(() => {});
  }

  private async forget(roots: string[]): Promise<void> {
    try {
      if (this.deps.forgetRoots) return await this.deps.forgetRoots(roots);
      if (process.platform !== "win32") return;
      const { srtWin } = await this.stage();
      if (!srtWin) return;
      const proc = Bun.spawn([srtWin, "--srt-win", "acl", "forget", "--json", ...roots], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      const timer = setTimeout(() => proc.kill(), 120_000);
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      clearTimeout(timer);
      if (code !== 0) this.log(`srt-win acl forget exited ${code}: ${(err || out).trim().slice(0, 300)}`);
    } catch (err) {
      this.log(`forgetting write grants failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * At daemon start: grants unused for 7 days go, and so do the kept write
   * grants of sessions that no longer exist or no longer run sandboxed.
   */
  async sweepOnStart(): Promise<void> {
    if (!this.dbExists()) return;
    try {
      const db = this.grants();
      db.sweep();
      const bySession = new Map<string, string[]>();
      for (const { root, sessionId } of db.roots()) {
        const list = bySession.get(sessionId) ?? [];
        list.push(root);
        bySession.set(sessionId, list);
      }
      for (const sessionId of bySession.keys()) {
        const meta = await this.deps.store.loadMeta(sessionId).catch(() => null);
        if (meta?.sandbox?.enabled) continue;
        await this.release(sessionId, { removeFolder: true });
      }
    } catch (err) {
      this.log(`start-up sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async shutdown(): Promise<void> {
    this.dropGitRoots();
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    for (const [id, live] of this.hosts) {
      this.hosts.delete(id);
      live.host.stop("the daemon is shutting down");
    }
    for (const pending of this.pendingAsks.values()) pending.cancel("the daemon is shutting down");
    this.grantsDb?.close();
    this.grantsDb = null;
  }

  /** The note a sandboxed session's agent reads once per context window (see the engine's tips). */
  agentNote(meta: SessionMeta): string {
    const cwd = meta.cwd && meta.cwd !== "~" ? resolve(resolveCwd(meta.cwd)) : "the session's own folder";
    const extra = (meta.sandbox?.writeRoots ?? []).map((r) => `, ${r}`).join("");
    const py = this.python?.state;
    const python =
      !py || py.state === "no-uv"
        ? "- Python packages aren't set up on this device (uv not found)."
        : py.state === "failed"
          ? "- The shared Python couldn't be set up on this device."
          : `- Python ${PYTHON_VERSION} is on PATH with ${SHARED_PYTHON_PACKAGES.join(", ")}. For more: \`uv venv --system-site-packages .venv\`, then \`uv pip install --python .venv <package>\`.`;
    // Only what is ready now (the note is read once per context window).
    const ready = [...(this.tools?.readyLabels() ?? []), ...(py?.state === "ready" ? ["yt-dlp"] : [])];
    const tools = ready.length ? [`- Also on PATH: ${ready.join(", ")}.`] : [];
    if (this.tools?.state("remotion")?.state === "ready") tools.push(REMOTION_NOTE);
    return [
      "This session runs in a sandbox: your shell commands run with restricted access to this computer.",
      `- You can write only in ${cwd}${extra} and $TMP. The rest of the computer is read-only or unreadable (the user's home folder included).`,
      `- Network: ${DEFAULT_NETWORK_SUMMARY}, and teacode itself, are open. Any other host is asked of a person and the command waits for the answer; a refusal comes back as an HTTP 403 with the reason. Don't retry a refused host.`,
      python,
      ...tools,
      `- teacode's own tools keep to the same limits: files they open for you (\`tc tab open\`, captures, images you attach) must be in your folders, web fetches follow the same network rules (http and https only${this.openSearchResults() ? "; the sites a `tc web_search` returned open to `tc web_fetch` without asking until your turn ends" : ""}), \`tc browser\` is off (use web fetch), MCP servers are off, and so is teacode memory (\`tc memory\`). Subagents and \`tc switch\` take only models that run on teacode's tools.`,
      ...(process.platform === "win32"
        ? ["- Tools on Windows' own TLS stack (System32 curl.exe, Invoke-WebRequest, .NET) can't make HTTPS requests here: use Python, Node or Git Bash's curl."]
        : []),
      ...(process.platform === "win32" && meta.cwd && meta.cwd !== "~" && isInside(resolve(resolveCwd(meta.cwd)), homedir())
        ? ["- This folder is inside the user's profile, which the sandbox can't list: tools that resolve real paths (`node script.js`, for one) may fail with EPERM. `node -e`/stdin and Python work."]
        : []),
    ].join("\n");
  }

  // --- helpers ---------------------------------------------------------------------

  private dbPath(): string {
    return this.deps.dbPath ?? join(this.deps.home, "sandbox.db");
  }

  private dbExists(): boolean {
    return this.grantsDb !== null || this.dbPath() === ":memory:" || existsSync(this.dbPath());
  }

  /** sandbox.db, opened on first use (a daemon that never sandboxes never makes it). */
  grants(): SandboxGrantsStore {
    this.grantsDb ??= new SandboxGrantsStore(this.dbPath(), this.now);
    return this.grantsDb;
  }

  /** Every live folder grant (the owner's list in /discord). Nothing when the store was never made. */
  listGrants(): NetworkGrant[] {
    return this.dbExists() ? this.grants().all() : [];
  }

  /** Revokes one folder grant; false when there was none. */
  revokeGrant(cwd: string, host: string, port: number | null): boolean {
    if (!this.dbExists()) return false;
    const had = this.grants().all().some((g) => g.cwd === grantFolderKey(cwd) && g.host === host.trim().toLowerCase().replace(/\.$/, "") && g.port === port);
    this.grants().remove(cwd, host, port);
    return had;
  }

  /** Gives a newly sandboxed session a folder of its own when it has none fit to write. */
  private async giveOwnFolderIfNeeded(meta: SessionMeta): Promise<void> {
    if (!meta.cwdPending && meta.cwd && meta.cwd.trim() !== "~" && !this.unsafeRoot(resolve(resolveCwd(meta.cwd)))) return;
    await this.giveOwnFolder(meta);
  }

  private async giveOwnFolder(meta: SessionMeta): Promise<void> {
    const work = sandboxWorkRoot(this.root);
    if (work) await prepareSandboxRoot(this.root);
    const made = await createLazyFolder(work ?? this.deps.store.sessionsRoot(), meta.id, "");
    meta.cwd = made.path;
    meta.cwdPending = false;
    if (made.created) meta.autoCwd = made.path;
  }

  /** For tests: the session's live worker, if any. */
  liveHost(sessionId: string): SandboxHost | undefined {
    return this.hosts.get(sessionId)?.host;
  }
}
