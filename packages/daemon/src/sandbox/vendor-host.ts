// Vendor agents in a sandboxed session (S3). A vendor agent runs its own
// tools (file edits, its shell) in its own process, so teacode's routing of
// bash through the session's worker doesn't contain them. Two ways:
//
// - Claude Code (no sandbox of its own on Windows) runs WHOLE inside srt: its
//   process is a long-lived command of a "vendor host", a second worker for
//   the session with the session's filesystem and network policy plus two
//   things the session worker doesn't do: TLS termination in srt's proxy, and
//   a masked credential. Claude Code sees only a sentinel in
//   CLAUDE_CODE_OAUTH_TOKEN (or ANTHROPIC_API_KEY); the worker holds the real
//   value, which the daemon reads from the user's own sign-in, and srt's proxy
//   puts it back in requests to api.anthropic.com over verified TLS only. Its
//   config folder (CLAUDE_CONFIG_DIR) is the session's own, inside the
//   sandbox's writable folder; the user's ~/.claude stays unreadable.
//   Windows: claude.exe is copied to the sandbox root (srt-sandbox can't read
//   the user's profile), and so is what runs teacode's MCP server.
//
// - Codex runs WHOLE inside srt too, the same way: `codex app-server` is a
//   long-lived command of the session's Codex vendor host, with its own
//   CODEX_HOME in the sandbox's writable folder (never the user's ~/.codex)
//   and its own sandbox OFF (danger-full-access, approvals never): srt is the
//   boundary, and Codex's Windows sandbox is no boundary (its deny ACLs are
//   kept and reconciled away between runs; its domain list isn't enforced).
//   Its sign-in comes over the app-server protocol (`account/login/start`,
//   `chatgptAuthTokens`), as sentinels shaped like the real tokens; srt's
//   proxy puts the real ones back on Codex's API paths only
//   (vendor-secrets.ts). Its refresh token never leaves the user's file: when
//   Codex's token is near expiry (or the API refuses it, and Codex asks
//   through `account/chatgptAuthTokens/refresh`), the daemon has the user's
//   own Codex renew it outside the sandbox and the worker gets the new one.
//   Windows: codex.exe and rg.exe are copied to the sandbox root.
//
// Sentinels (the MCP server's daemon token, Codex's sign-in) are minted per
// turn and revoked when the turn ends. A vendor process lives across turns, so
// its MCP server reads its token from a file it re-reads on every call
// (TEACODE_DAEMON_TOKEN_FILE), rewritten with each turn's sentinel; Codex is
// logged in again with each turn's sign-in sentinels.
//
// Others (ACP agents, Antigravity) have no sandbox teacode can put around
// their tools either: none of these can answer in a sandboxed session
// (sandbox/models.ts; the registry refuses their turns there).

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";
import { JsonRpcPeer, type JsonlChild } from "../models/native/jsonl-process.ts";
import { MCP_BASH_SERVER_PATH } from "../models/native/common.ts";
import { isCompiled } from "../runtime.ts";
import { assertVendorSpawnAllowed } from "../vendor-guard.ts";
import { processTransport, SandboxHost, type SandboxedProc, type SandboxedStdin, type WorkerTransport } from "./host.ts";
import type { WorkerPolicy } from "./protocol.ts";
import type { SandboxService } from "./service.ts";
import { setVendorSandboxCheck } from "./models.ts";
import { fileStamp, sandboxRoot, stageDir, stageRuntime } from "./staging.ts";
import {
  claudeSecret,
  codexSecret,
  REFRESH_MARGIN_MS,
  type CodexCredential,
  type CodexCredentialResult,
  type VendorSecret,
  type VendorSecretResult,
} from "./vendor-credentials.ts";
import { apiKeySentinel, chatgptAccessSentinel, type VendorSecretTarget } from "./vendor-secrets.ts";

/** Where Claude Code's API requests go; its credential is put back for these hosts only. */
export const CLAUDE_API_HOSTS = ["api.anthropic.com"] as const;

/**
 * Hosts a sandboxed Claude Code reports to that nobody should be asked about:
 * its telemetry and error reports (also off by CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).
 */
export const CLAUDE_DENIED_HOSTS = ["statsig.anthropic.com", "statsig.com", "*.statsig.com", "sentry.io", "*.sentry.io"] as const;

/**
 * Where a sandboxed Codex's sign-in is put back, and on which paths: its
 * model API (responses, its websocket, compaction, the model list) and its
 * usage limits. Nothing else of the ChatGPT backend (the user's
 * conversations, connectors, cloud tasks) ever gets the user's token.
 */
export const CODEX_SECRET_TARGETS: VendorSecretTarget[] = [
  {
    host: "chatgpt.com",
    paths: ["/backend-api/codex/responses", "/backend-api/codex/models", "/backend-api/codex/usage", "/backend-api/wham/usage", "/backend-api/wham/accounts/check"],
  },
  { host: "api.openai.com", paths: ["/v1/responses", "/v1/models"] },
];

/** The hosts a sandboxed Codex reaches without asking (its API). */
export const CODEX_API_HOSTS = ["chatgpt.com", "api.openai.com"] as const;

/**
 * Hosts a sandboxed Codex never reaches: its sign-in server (it never renews
 * its own sign-in in the sandbox: it has no refresh token) and telemetry.
 */
export const CODEX_DENIED_HOSTS = ["auth.openai.com", "ab.chatgpt.com", "statsigapi.net", "*.statsigapi.net", "statsig.com", "*.statsig.com", "sentry.io", "*.sentry.io"] as const;

/** Claude Code's environment inside the sandbox, besides the session's (PATH, HOME, TMP). */
export function claudeSandboxEnv(opts: { configDir: string; shell: string }): Record<string, string> {
  return {
    CLAUDE_CONFIG_DIR: opts.configDir,
    // No telemetry, error reports, auto-updates or release notes: nothing but the API.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    ...(process.platform === "win32"
      ? {
          // Claude Code's Bash tool needs Git Bash; the sandbox's PATH may not say where.
          CLAUDE_CODE_GIT_BASH_PATH: opts.shell,
          // Claude's arguments pass through bash to a Windows program: no MSYS path rewriting.
          MSYS2_ARG_CONV_EXCL: "*",
          MSYS_NO_PATHCONV: "1",
        }
      : {}),
  };
}

/** One argument for `bash -c`. */
export function bashQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The bash command that execs `argv` (Windows paths with forward slashes: Git Bash runs them as given). */
export function execCommand(argv: string[]): string {
  const [exe, ...args] = argv;
  const program = process.platform === "win32" ? exe!.replace(/\\/g, "/") : exe!;
  return `exec ${[program, ...args].map(bashQuote).join(" ")}`;
}

/** What every sandboxed vendor process's launch has: one turn's claim on the session's vendor host. */
export interface VendorTurnLaunch {
  /** Changes with the sandbox around it: a live process started under another one is restarted. */
  key: string;
  /** The vendor's executable the sandbox can read (staged on Windows). */
  binaryPath: string;
  /** Where launch files go (MCP config, token files, system prompt): readable in the sandbox. */
  fileDir: string;
  /** How the vendor starts teacode's MCP server inside the sandbox (null: as usual). */
  mcpCommand: { command: string; args: string[] } | null;
  /** This turn's sentinel for the session's token, when one is issued (dead once the turn ends). */
  agentToken?: string;
  /** Environment for the process (no secrets). */
  env: Record<string, string>;
  /** Starts the process inside the sandbox. Never a plain spawn. */
  spawn(argv: string[], opts: { cwd?: string; env: Record<string, string> }): JsonlChild;
  /**
   * Writes this turn's token sentinel to `path` (a live process's token file)
   * or to a new file in `fileDir`, and returns the path: what the MCP server
   * reads (TEACODE_DAEMON_TOKEN_FILE).
   */
  bindTokenFile(path?: string): string;
  /** The turn is over: its sentinels stop working. Idempotent. */
  endTurn(): void;
  /** The process exited, or a live one carries on: this claim on the vendor host goes. */
  release(): void;
}

/** A Claude Code process for a sandboxed session: what the adapter starts it with. */
export interface ClaudeSandboxLaunch extends VendorTurnLaunch {
  /** CLAUDE_CONFIG_DIR: the session's own, writable in the sandbox. */
  configDir: string;
  /** Makes sure the sandbox holds a current credential (a turn is about to start). Throws with the reason when there is none. */
  refresh(): Promise<void>;
}

export type ClaudeSandboxResult = null | { ok: false; reason: string } | { ok: true; launch: ClaudeSandboxLaunch };

/** What the Claude Code adapter asks before it starts a process. */
export interface ClaudeSandboxHook {
  /** Null: the session isn't sandboxed. `ok: false`: it is, and Claude can't run (never unsandboxed). */
  claudeLaunch(sessionId: string, claudeBinary: string): Promise<ClaudeSandboxResult>;
}

/** How a sandboxed Codex is logged in (`account/login/start` params): sentinels only. */
export type CodexSandboxAuth =
  | { type: "chatgptAuthTokens"; accessToken: string; chatgptAccountId: string; chatgptPlanType: string | null }
  | { type: "apiKey"; apiKey: string };

/** A Codex app-server for a sandboxed session, and one turn's claim on it. */
export interface CodexSandboxLaunch extends VendorTurnLaunch {
  /** CODEX_HOME: the session's own, writable in the sandbox (config.toml seeded). */
  codexHome: string;
  /** This turn's sign-in, as the app-server is given it. */
  auth: CodexSandboxAuth;
  /**
   * Makes sure the worker holds a current sign-in. `force`: the API refused
   * it (Codex asked to refresh): renew it even when it isn't near expiry.
   * Throws with the reason when there is none.
   */
  refresh(force?: boolean): Promise<void>;
}

export type CodexSandboxResult = null | { ok: false; reason: string } | { ok: true; launch: CodexSandboxLaunch };

/** What the Codex adapter asks before it runs a turn. */
export interface CodexSandboxHook {
  /** Null: the session isn't sandboxed. `ok: false`: it is, and Codex can't run (never unsandboxed). */
  codexLaunch(sessionId: string, codexBinary: string): Promise<CodexSandboxResult>;
}

/** Codex's files as staged for the sandbox. */
export interface StagedCodex {
  /** codex.exe (or the binary as given, where nothing is staged). */
  binaryPath: string;
  /** Folders for the front of PATH (rg's). */
  pathDirs: string[];
}

export interface VendorSandboxDeps {
  sandbox: Pick<SandboxService, "prepare" | "liveHost" | "handleAsk" | "isSandboxed">;
  root?: string;
  /** The per-session token teacode's MCP server sends from inside the sandbox (S2). */
  agentToken?: (sessionId: string) => string | undefined;
  /** Test seams. */
  transport?: (policy: WorkerPolicy, workerEnv: Record<string, string>) => WorkerTransport;
  claudeSecret?: () => Promise<VendorSecretResult>;
  stageClaude?: (binary: string) => Promise<string>;
  stageMcp?: () => Promise<{ command: string; args: string[] } | null>;
  /** How Claude Code renews its own sign-in (outside the sandbox). */
  renewClaude?: (binary: string) => Promise<void>;
  codexSecret?: (force: boolean) => Promise<CodexCredentialResult>;
  stageCodex?: (binary: string) => Promise<StagedCodex>;
  /** How Codex renews its own sign-in (outside the sandbox). */
  renewCodex?: (binary: string) => Promise<void>;
  /** Relay stdin through a file (default: on Windows, where srt-win passes none). */
  inputRelay?: boolean;
  log?: (msg: string) => void;
}

/** Which part of Codex's sign-in a vendor sentinel stands for. */
type CodexField = "access" | "apiKey";

interface VendorWorker {
  host: SandboxHost;
  key: string;
  users: number;
  /** Claude Code's masked credential (srt's own env-var masking). */
  secret?: VendorSecret;
  /** Codex's sign-in, and the live sentinels standing for its parts. */
  codex?: { credential: CodexCredential; sentinels: Map<string, CodexField> };
  timer: ReturnType<typeof setInterval> | null;
}

/** How often a live vendor host re-reads the credential (a refreshed token goes in before the old one expires). */
const SECRET_POLL_MS = 5 * 60_000;

export class VendorSandboxes implements ClaudeSandboxHook, CodexSandboxHook {
  private readonly workers = new Map<string, VendorWorker>();
  private readonly root: string;
  private readonly log: (msg: string) => void;
  /** Whether a sandboxed process's stdin is relayed through a file (srt-win passes none). */
  private readonly inputRelay: boolean;
  private mcpStaged: Promise<{ command: string; args: string[] } | null> | null = null;

  constructor(private readonly deps: VendorSandboxDeps) {
    this.root = deps.root ?? sandboxRoot();
    this.log = deps.log ?? ((msg) => console.warn(`[sandbox] ${msg}`));
    this.inputRelay = deps.inputRelay ?? process.platform === "win32";
  }

  // --- Claude Code ------------------------------------------------------------

  async claudeLaunch(sessionId: string, claudeBinary: string): Promise<ClaudeSandboxResult> {
    const fail = (reason: string) => ({ ok: false as const, reason: `Claude Code can't run in this sandboxed session: ${reason}.` });
    const prepared = await this.deps.sandbox.prepare(sessionId);
    if (prepared === null) return null;
    if (!prepared.ok) return { ok: false, reason: prepared.reason };
    const sessionPolicy = this.deps.sandbox.liveHost(sessionId)?.policy;
    if (!sessionPolicy) return fail("its sandbox stopped while starting");
    if (process.platform === "win32" && extname(claudeBinary).toLowerCase() !== ".exe") {
      return fail(`it needs Claude Code's native install (claude.exe), not ${basename(claudeBinary)}`);
    }

    const secret = await this.claudeSecret(claudeBinary);
    if (!secret.ok) return fail(secret.reason);

    let binaryPath: string;
    let mcpCommand: { command: string; args: string[] } | null;
    try {
      binaryPath = await (this.deps.stageClaude ?? ((b) => this.stageClaude(b)))(claudeBinary);
      mcpCommand = await this.stagedMcp();
    } catch (err) {
      return fail(`its files couldn't be staged (${err instanceof Error ? err.message : String(err)})`);
    }

    const runner = prepared.runner;
    const sbxDir = dirname(runner.scriptDir);
    const configDir = join(sbxDir, "claude");
    const fileDir = join(sbxDir, "launch");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(fileDir, { recursive: true });
    // Claude Code's own state file, so a first run skips onboarding.
    const stateFile = join(configDir, ".claude.json");
    if (!existsSync(stateFile)) writeFileSync(stateFile, JSON.stringify({ hasCompletedOnboarding: true }), "utf8");

    const policy: WorkerPolicy = {
      ...sessionPolicy,
      network: {
        allowedDomains: [...new Set([...sessionPolicy.network.allowedDomains, ...CLAUDE_API_HOSTS])],
        deniedDomains: [...new Set([...sessionPolicy.network.deniedDomains, ...CLAUDE_DENIED_HOSTS])],
      },
      tlsTerminate: true,
      credentials: { envVars: [{ name: secret.secret.name, injectHosts: [...CLAUDE_API_HOSTS] }] },
    };
    const workerKey = `${sessionId}|claude|${JSON.stringify(policy)}`;
    let worker: VendorWorker;
    try {
      worker = await this.acquire(sessionId, workerKey, policy, runner.env.PATH ?? "", runner.cwd, { [secret.secret.name]: secret.secret.value }, (w) => {
        w.secret = secret.secret;
        return () =>
          void this.claudeSecret(claudeBinary).then((next) => {
            if (next.ok && (next.secret.expiresAt === undefined || next.secret.expiresAt - Date.now() > REFRESH_MARGIN_MS / 2)) this.pushSecret(w, next.secret);
          });
      });
    } catch (err) {
      return fail(`its sandbox couldn't start (${err instanceof Error ? err.message : String(err)})`);
    }
    this.pushSecret(worker, secret.secret);

    const turn = this.turnClaim(worker, workerKey, sessionId, fileDir);
    const env = { ...runner.env, ...claudeSandboxEnv({ configDir, shell: sessionPolicy.shell }) };
    const launch: ClaudeSandboxLaunch = {
      key: createHash("sha256").update(`${workerKey}|${binaryPath}`).digest("hex").slice(0, 16),
      binaryPath,
      configDir,
      fileDir,
      mcpCommand,
      ...turn,
      env,
      spawn: (argv, opts) => this.spawnIn(worker, argv, opts.cwd ?? runner.cwd, opts.env),
      refresh: async () => {
        const next = await this.claudeSecret(claudeBinary);
        if (!next.ok) throw new Error(next.reason);
        this.pushSecret(worker, next.secret);
      },
    };
    return { ok: true, launch };
  }

  /**
   * One turn's claim on `worker`: its own sentinel for the session's token
   * (minted here, revoked by endTurn), the token file binding, and release.
   */
  private turnClaim(
    worker: VendorWorker,
    workerKey: string,
    sessionId: string,
    fileDir: string,
    onEnd?: () => void,
  ): Pick<VendorTurnLaunch, "agentToken" | "bindTokenFile" | "endTurn" | "release"> {
    const agentToken = this.agentSentinel(worker, sessionId);
    let ended = false;
    let released = false;
    const files: string[] = [];
    return {
      agentToken,
      bindTokenFile: (path) => {
        const file = path ?? join(fileDir, `token-${randomBytes(12).toString("hex")}`);
        // Atomic: the MCP server never reads half a token. Empty once the turn is over.
        writePrivateFileAtomic(file, ended ? "" : (agentToken ?? ""));
        files.push(file);
        return file;
      },
      endTurn: () => {
        if (ended) return;
        ended = true;
        if (agentToken) worker.host.revokeLoopbackSentinel(agentToken);
        // The files keep a dead sentinel at most; blank them so nothing reads one.
        for (const f of files) {
          try {
            writePrivateFileAtomic(f, "");
          } catch {
            // Its folder went with the session.
          }
        }
        onEnd?.();
      },
      release: () => {
        if (released) return;
        released = true;
        this.releaseWorker(workerKey);
      },
    };
  }

  /** Starts `argv` in `worker`'s sandbox (stdin relayed through a file on Windows). */
  private spawnIn(worker: VendorWorker, argv: string[], cwd: string, env: Record<string, string>): JsonlChild {
    if (!worker.host.alive) throw new Error("the session's sandbox stopped");
    // `env` replaces nothing srt sets for the sandbox (its proxy, CA bundle, the credential's sentinel).
    if (!this.inputRelay) {
      const proc = worker.host.run({ command: execCommand(argv), cwd, env, stdin: true });
      return childOf(proc, proc.stdin!);
    }
    // Windows: srt-win gives the sandboxed process no stdin, so its input is a
    // file it can read and not write, followed (`tail -f`) into its stdin.
    const input = newInputFile(this.root);
    const proc = worker.host.run({ command: relayedExecCommand(argv, input.path), cwd, env });
    void proc.exited.then(() => input.remove());
    return childOf(proc, input.stdin);
  }

  private async stagedMcp(): Promise<{ command: string; args: string[] } | null> {
    this.mcpStaged ??= (this.deps.stageMcp ?? (() => this.stageMcp()))();
    return this.mcpStaged.catch((err: unknown) => {
      this.mcpStaged = null;
      throw err;
    });
  }

  /** A sentinel of `worker`'s for the session's token ("" when there is none: never the real one). */
  private agentSentinel(worker: VendorWorker, sessionId: string): string {
    const token = this.deps.agentToken?.(sessionId);
    if (!token) return "";
    return worker.host.loopbackSentinel(token) ?? "";
  }

  private claudeSecret(binary: string): Promise<VendorSecretResult> {
    if (this.deps.claudeSecret) return this.deps.claudeSecret();
    return claudeSecret({ renew: () => (this.deps.renewClaude ?? renewClaudeSignIn)(binary) });
  }

  private pushSecret(worker: VendorWorker, secret: VendorSecret): void {
    if (!worker.secret) return;
    if (secret.name !== worker.secret.name) {
      // A different kind of credential (an API key appeared): the next process gets a new host.
      this.log("Claude Code's credential changed kind; the sandboxed process keeps its own until it restarts");
      return;
    }
    if (secret.value === worker.secret.value) return;
    worker.secret = secret;
    worker.host.setSecret(secret.name, secret.value);
  }

  /**
   * The session's vendor host for `key`, started (with `secrets` ahead of its
   * init) or shared. `setup` runs once for a new one and returns what its
   * timer polls (a refreshed sign-in going in before the old one expires).
   */
  private async acquire(
    sessionId: string,
    key: string,
    policy: WorkerPolicy,
    path: string,
    cwd: string,
    secrets: Record<string, string>,
    setup: (worker: VendorWorker) => () => void,
  ): Promise<VendorWorker> {
    const live = this.workers.get(key);
    if (live && live.host.alive) {
      live.users++;
      return live;
    }
    const transport = (this.deps.transport ?? ((_p, workerEnv) => processTransport(workerEnv)))(policy, vendorWorkerEnv(path));
    const host = new SandboxHost(
      transport,
      policy,
      (dest) => this.deps.sandbox.handleAsk(sessionId, cwd, dest.host, dest.port),
      () => {
        const w = this.workers.get(key);
        if (w?.host === host) this.dropWorker(key);
      },
      secrets,
    );
    const worker: VendorWorker = { host, key, users: 1, timer: null };
    this.workers.set(key, worker);
    const poll = setup(worker);
    try {
      await host.ready();
    } catch (err) {
      this.dropWorker(key);
      host.stop();
      throw err;
    }
    worker.timer = setInterval(poll, SECRET_POLL_MS);
    worker.timer.unref?.();
    return worker;
  }

  private releaseWorker(key: string): void {
    const w = this.workers.get(key);
    if (!w) return;
    w.users--;
    if (w.users > 0) return;
    this.dropWorker(key);
    w.host.stop("the vendor agent's sandbox stopped with it");
  }

  private dropWorker(key: string): void {
    const w = this.workers.get(key);
    if (!w) return;
    if (w.timer) clearInterval(w.timer);
    this.workers.delete(key);
  }

  /** Every vendor host stops (daemon shutdown). */
  shutdown(): void {
    for (const [key, w] of [...this.workers]) {
      this.dropWorker(key);
      w.host.stop("the daemon is shutting down");
    }
  }

  /** For tests: the live vendor hosts. */
  liveWorkers(): SandboxHost[] {
    return [...this.workers.values()].map((w) => w.host);
  }

  /** Windows: claude.exe copied where srt-sandbox can read and run it (one copy per build). */
  private async stageClaude(binary: string): Promise<string> {
    if (process.platform !== "win32") return binary;
    const name = `claude-${createHash("sha256").update(`${resolve(binary)}\u0000${fileStamp(binary)}`).digest("hex").slice(0, 12)}`;
    const dir = await stageDir(this.root, name, async (d) => {
      await Bun.write(join(d, "claude.exe"), Bun.file(binary));
    });
    this.dropOldStaged("claude-", name);
    return join(dir, "claude.exe");
  }

  /** Older builds' copies go when nothing runs them (a running one can't be deleted: kept till next time). */
  private dropOldStaged(prefix: string, keep: string): void {
    for (const entry of safeReaddir(this.root)) {
      if (!entry.startsWith(prefix) || entry === keep) continue;
      try {
        rmSync(join(this.root, entry), { recursive: true, force: true });
      } catch {
        // In use by a running process.
      }
    }
  }

  /** Windows: teacode's MCP server, run from the staged runtime (the daemon's own exe can't be read in the sandbox). */
  private async stageMcp(): Promise<{ command: string; args: string[] } | null> {
    if (process.platform !== "win32") return null;
    const runtime = await stageRuntime(this.root);
    if (!runtime.exe) throw new Error("the staged runtime has no executable");
    if (isCompiled()) return { command: runtime.exe, args: ["mcp-bash"] };
    const out = await Bun.build({ entrypoints: [MCP_BASH_SERVER_PATH], target: "bun" });
    const code = out.success && out.outputs[0] ? await out.outputs[0].text() : null;
    if (!code) throw new Error("couldn't bundle teacode's MCP server");
    const name = `mcp-${createHash("sha256").update(code).digest("hex").slice(0, 12)}`;
    const dir = await stageDir(this.root, name, async (d) => writeFileSync(join(d, "mcp-bash.js"), code, "utf8"));
    return { command: runtime.exe, args: [join(dir, "mcp-bash.js")] };
  }

  // --- Codex ------------------------------------------------------------------

  async codexLaunch(sessionId: string, codexBinary: string): Promise<CodexSandboxResult> {
    const fail = (reason: string) => ({ ok: false as const, reason: `Codex can't run in this sandboxed session: ${reason}.` });
    const prepared = await this.deps.sandbox.prepare(sessionId);
    if (prepared === null) return null;
    if (!prepared.ok) return { ok: false, reason: prepared.reason };
    const sessionPolicy = this.deps.sandbox.liveHost(sessionId)?.policy;
    if (!sessionPolicy) return fail("its sandbox stopped while starting");

    const cred = await this.codexSecret(codexBinary, false);
    if (!cred.ok) return fail(cred.reason);

    let staged: StagedCodex;
    let mcpCommand: { command: string; args: string[] } | null;
    try {
      staged = await (this.deps.stageCodex ?? ((b) => this.stageCodex(b)))(codexBinary);
      mcpCommand = await this.stagedMcp();
    } catch (err) {
      return fail(`its files couldn't be staged (${err instanceof Error ? err.message : String(err)})`);
    }

    const runner = prepared.runner;
    const sbxDir = dirname(runner.scriptDir);
    const codexHome = join(sbxDir, "codex");
    const fileDir = join(sbxDir, "launch");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(fileDir, { recursive: true });
    // Nothing of a sign-in in Codex's own folder: it gets one per turn over its protocol.
    rmSync(join(codexHome, "auth.json"), { force: true });
    writeFileSync(join(codexHome, "config.toml"), codexSandboxConfig(), "utf8");

    const policy: WorkerPolicy = {
      ...sessionPolicy,
      network: {
        allowedDomains: [...new Set([...sessionPolicy.network.allowedDomains, ...CODEX_API_HOSTS])],
        deniedDomains: [...new Set([...sessionPolicy.network.deniedDomains, ...CODEX_DENIED_HOSTS])],
      },
      tlsTerminate: true,
      vendorSecrets: { targets: CODEX_SECRET_TARGETS },
    };
    const workerKey = `${sessionId}|codex|${JSON.stringify(policy)}`;
    let worker: VendorWorker;
    try {
      worker = await this.acquire(sessionId, workerKey, policy, runner.env.PATH ?? "", runner.cwd, {}, (w) => {
        w.codex = { credential: cred.credential, sentinels: new Map() };
        return () =>
          void this.codexSecret(codexBinary, false).then((next) => {
            if (next.ok) this.pushCodexCredential(w, next.credential);
          });
      });
    } catch (err) {
      return fail(`its sandbox couldn't start (${err instanceof Error ? err.message : String(err)})`);
    }
    this.pushCodexCredential(worker, cred.credential);

    // This turn's sign-in sentinels, live until it ends.
    const sentinels = new Map<string, CodexField>();
    const register = (sentinel: string, field: CodexField) => {
      sentinels.set(sentinel, field);
      worker.codex!.sentinels.set(sentinel, field);
      const value = codexField(worker.codex!.credential, field);
      if (value === null || !worker.host.setVendorSecret(sentinel, value)) throw new Error("its sandbox can't hold the sign-in");
    };
    let auth: CodexSandboxAuth;
    try {
      const c = worker.codex!.credential;
      if (c.kind === "chatgpt") {
        // The account id is the real one: Codex matches it against the
        // workspaces the backend lists for the token (an identifier, not a
        // credential). The token is a sentinel.
        const access = chatgptAccessSentinel({ accountId: c.accountId, planType: c.planType, expiresAt: c.expiresAt });
        register(access, "access");
        auth = { type: "chatgptAuthTokens", accessToken: access, chatgptAccountId: c.accountId, chatgptPlanType: c.planType ?? null };
      } else {
        const key = apiKeySentinel();
        register(key, "apiKey");
        auth = { type: "apiKey", apiKey: key };
      }
    } catch (err) {
      this.releaseWorker(workerKey);
      return fail(err instanceof Error ? err.message : String(err));
    }
    const turn = this.turnClaim(worker, workerKey, sessionId, fileDir, () => {
      for (const s of sentinels.keys()) {
        worker.codex?.sentinels.delete(s);
        worker.host.setVendorSecret(s, null);
      }
    });

    const env: Record<string, string> = {
      ...runner.env,
      ...codexSandboxEnv({ codexHome }),
      PATH: [...staged.pathDirs, runner.env.PATH ?? ""].filter(Boolean).join(process.platform === "win32" ? ";" : ":"),
    };
    // A day's bucket in the key: a long-lived app-server is restarted (between turns) once a day.
    const day = Math.floor(Date.now() / 86_400_000);
    const launch: CodexSandboxLaunch = {
      key: createHash("sha256").update(`${workerKey}|${staged.binaryPath}|${day}`).digest("hex").slice(0, 16),
      binaryPath: staged.binaryPath,
      codexHome,
      fileDir,
      mcpCommand,
      auth,
      ...turn,
      env,
      spawn: (argv, opts) => this.spawnIn(worker, argv, opts.cwd ?? runner.cwd, opts.env),
      refresh: async (force = false) => {
        const next = await this.codexSecret(codexBinary, force);
        if (!next.ok) throw new Error(next.reason);
        this.pushCodexCredential(worker, next.credential);
      },
    };
    return { ok: true, launch };
  }

  private codexSecret(binary: string, force: boolean): Promise<CodexCredentialResult> {
    if (this.deps.codexSecret) return this.deps.codexSecret(force);
    return codexSecret({ force, renew: () => (this.deps.renewCodex ?? renewCodexSignIn)(binary) });
  }

  /** A new real sign-in for the worker: every live sentinel stands for it from now on. */
  private pushCodexCredential(worker: VendorWorker, credential: CodexCredential): void {
    const state = worker.codex;
    if (!state) return;
    if (credential.kind !== state.credential.kind) {
      this.log("Codex's sign-in changed kind; the sandboxed Codex keeps its own until it restarts");
      return;
    }
    const same = JSON.stringify(credential) === JSON.stringify(state.credential);
    state.credential = credential;
    if (same) return;
    for (const [sentinel, field] of state.sentinels) {
      const value = codexField(credential, field);
      if (value !== null) worker.host.setVendorSecret(sentinel, value);
    }
  }

  /** Windows: codex.exe (and rg.exe, its file search) copied where srt-sandbox can read and run them. */
  private async stageCodex(binary: string): Promise<StagedCodex> {
    if (process.platform !== "win32") return { binaryPath: binary, pathDirs: [] };
    const exe = codexNativeBinary(binary);
    if (!exe) throw new Error(`no native codex.exe found for ${basename(binary)}`);
    const rg = join(dirname(dirname(exe)), "codex-path", "rg.exe");
    const hasRg = existsSync(rg);
    const name = `codex-${createHash("sha256").update(`${resolve(exe)}\u0000${fileStamp(exe)}`).digest("hex").slice(0, 12)}`;
    // Not Codex's Windows sandbox helpers: it runs with its own sandbox off here.
    const dir = await stageDir(this.root, name, async (d) => {
      mkdirSync(join(d, "bin"), { recursive: true });
      await Bun.write(join(d, "bin", "codex.exe"), Bun.file(exe));
      if (hasRg) {
        mkdirSync(join(d, "codex-path"), { recursive: true });
        await Bun.write(join(d, "codex-path", "rg.exe"), Bun.file(rg));
      }
    });
    this.dropOldStaged("codex-", name);
    return { binaryPath: join(dir, "bin", "codex.exe"), pathDirs: existsSync(join(dir, "codex-path")) ? [join(dir, "codex-path")] : [] };
  }

  // --- which vendors run sandboxed ---------------------------------------------

  /** Registers which vendor agents can answer in a sandboxed session (sandbox/models.ts asks). */
  registerModelCheck(): void {
    setVendorSandboxCheck(vendorRunsSandboxed);
  }
}

/** The value of one part of Codex's sign-in, or null when it has no such part. */
function codexField(c: CodexCredential, field: CodexField): string | null {
  if (c.kind === "chatgpt") return field === "access" ? c.accessToken : null;
  return field === "apiKey" ? c.apiKey : null;
}

/** Claude Code and Codex: they run whole inside srt. ACP agents would run their tools outside the sandbox. */
export function vendorRunsSandboxed(model: Pick<ModelInfo, "transport">): boolean {
  return model.transport === "claude-code" || model.transport === "codex-app-server";
}

/**
 * Codex's native executable for what teacode found on PATH: codex.exe itself,
 * or the npm shim's platform package (nested or hoisted). Null when none.
 */
export function codexNativeBinary(binary: string): string | null {
  if (basename(binary).toLowerCase() === "codex.exe") return existsSync(binary) ? binary : null;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const triple = arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const pkg = `codex-win32-${arch}`;
  const npmDir = dirname(binary);
  const candidates = [
    join(npmDir, "node_modules", "@openai", "codex", "node_modules", "@openai", pkg, "vendor", triple, "bin", "codex.exe"),
    join(npmDir, "node_modules", "@openai", pkg, "vendor", triple, "bin", "codex.exe"),
    join(npmDir, "node_modules", "@openai", "codex", "vendor", triple, "bin", "codex.exe"),
    join(npmDir, "node_modules", "@openai", "codex", "vendor", triple, "codex", "codex.exe"),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

/** Codex's environment inside the sandbox, besides the session's. */
export function codexSandboxEnv(opts: { codexHome: string }): Record<string, string> {
  return {
    CODEX_HOME: opts.codexHome,
  };
}

/** TOML basic string. */
function tomlString(s: string): string {
  return JSON.stringify(s);
}

/**
 * The config.toml a sandboxed Codex starts with: approvals never and its own
 * sandbox off (srt is the boundary), no updates, analytics, feedback uploads,
 * ChatGPT apps/connectors, plugins, browser or computer use (the user's
 * ChatGPT account stays out of reach), sign-ins in a file (never the system
 * keyring). teacode's MCP server comes per thread (codex.ts).
 */
export function codexSandboxConfig(): string {
  const features = [
    "apps",
    "plugins",
    "remote_plugin",
    "plugin_sharing",
    "browser_use",
    "browser_use_external",
    "browser_use_full_cdp_access",
    "in_app_browser",
    "computer_use",
    "daemon_auto_start",
    "daemon_updates",
    "in_app_updates",
    "tool_suggest",
    "skill_mcp_dependency_install",
    "image_generation",
  ];
  return [
    "# Written by teacode for a sandboxed session. Rewritten each turn.",
    `approval_policy = ${tomlString("never")}`,
    `sandbox_mode = ${tomlString("danger-full-access")}`,
    "check_for_update_on_startup = false",
    `cli_auth_credentials_store = ${tomlString("file")}`,
    "",
    "[analytics]",
    "enabled = false",
    "",
    "[feedback]",
    "enabled = false",
    "",
    "[features]",
    ...features.map((f) => `${f} = false`),
    "",
  ].join("\n");
}

/**
 * Variables a sandboxed Codex hands teacode's MCP server (Codex passes MCP
 * servers only a few of its own): the proxy srt routes the daemon's loopback
 * through, and the sandbox's own folders.
 */
export const CODEX_MCP_ENV_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"] as const;

/**
 * Has the user's own Codex renew its sign-in, outside the sandbox: its
 * app-server, `account/read` with `refreshToken`. Bounded; best effort.
 */
export async function renewCodexSignIn(binary: string): Promise<void> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  let peer: JsonRpcPeer | null = null;
  const timer = setTimeout(() => peer?.kill(), 30_000);
  try {
    peer = new JsonRpcPeer({
      argv: [binary, "app-server"],
      env,
      includeJsonrpcField: false,
      onNotification: () => {},
      onRequest: async () => ({}),
    });
    await peer.request("initialize", { clientInfo: { name: "teacode", title: "TeaCode", version: "0.1.0" }, capabilities: { experimentalApi: true } }, 20_000);
    peer.notify("initialized");
    await peer.request("account/read", { refreshToken: true }, 20_000);
  } catch {
    // The caller re-reads the file and says what's wrong.
  } finally {
    clearTimeout(timer);
    peer?.kill();
  }
}

/** A vendor host's own environment (as the session worker's: srt-win hands commands PATH and nothing else of it). */
export function vendorWorkerEnv(path: string): Record<string, string> {
  if (process.platform === "win32") {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && k.toUpperCase() !== "PATH") env[k] = v;
    env.PATH = path;
    // The credential is the worker's by a `secret` message only, never inherited.
    for (const k of Object.keys(env)) if (/^(ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|CODEX_API_KEY)$/i.test(k)) delete env[k];
    return env;
  }
  const env: Record<string, string> = { PATH: path };
  for (const k of ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "SHELL", "TMPDIR"]) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/**
 * Has Claude Code renew its own sign-in, outside the sandbox: `claude auth
 * status` loads (and renews when due) the stored login. Bounded; best effort.
 */
export async function renewClaudeSignIn(binary: string): Promise<void> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^CLAUDE_CODE_|^CLAUDECODE$/.test(k)) env[k] = v;
  assertVendorSpawnAllowed([binary, "auth", "status"]);
  const proc = Bun.spawn([binary, "auth", "status"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env, windowsHide: true });
  const timer = setTimeout(() => proc.kill(), 30_000);
  await proc.exited.catch(() => null);
  clearTimeout(timer);
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Wires vendor agents into sandboxed sessions (the engine calls this once):
 * the Claude Code and Codex adapters get the hooks, sandbox/models.ts learns
 * which vendors can run sandboxed, and the registry refuses the rest's turns.
 */
export function attachVendorSandboxes(opts: {
  sandbox: SandboxService;
  registry: {
    providers?: { setVendorSandbox(hooks: (ClaudeSandboxHook & CodexSandboxHook) | null): void } | null;
    setSandboxCheck(check: ((sessionId: string) => Promise<boolean>) | null): void;
  };
  agentToken?: (sessionId: string) => string | undefined;
}): VendorSandboxes {
  const vendors = new VendorSandboxes({ sandbox: opts.sandbox, agentToken: opts.agentToken });
  vendors.registerModelCheck();
  opts.registry.providers?.setVendorSandbox(vendors);
  opts.registry.setSandboxCheck((sessionId) => opts.sandbox.isSandboxed(sessionId));
  return vendors;
}

/** The end of a relayed input (never a JSON line). */
const INPUT_EOF = "__TEACODE_STDIN_EOF__";

/**
 * Windows: the bash command that runs `argv` with `inputFile` followed into
 * its stdin; the line INPUT_EOF ends it (sed's `Q` drops that line and quits,
 * so the process reads end of input). The `tail` ends with the process (and
 * srt-win's job takes anything left).
 */
export function relayedExecCommand(argv: string[], inputFile: string): string {
  const file = bashQuote(inputFile.replace(/\\/g, "/"));
  // Each stage exec'd, so no waiting shell holds the process's input open once
  // sed quits; `--pid=$$`: tail stops once the process (exec'd in this shell's place) is gone.
  return `${execCommand(argv)} < <(exec sed -u '/^${INPUT_EOF}$/Q' < <(exec tail -n +1 -s 0.1 --pid=$$ -f ${file} 2>/dev/null))`;
}

/** A relayed process's input file: the daemon appends, the sandbox only reads. */
export function newInputFile(root: string): { path: string; stdin: SandboxedStdin; remove(): void } {
  const dir = join(root, "io");
  prepareIoDir(dir);
  const path = join(dir, `${randomBytes(16).toString("hex")}.jsonl`);
  writeFileSync(path, "");
  let ended = false;
  return {
    path,
    stdin: {
      write(data) {
        const text = typeof data === "string" ? data : new TextDecoder().decode(data);
        if (!ended) appendFileSync(path, text);
        return Buffer.byteLength(text);
      },
      flush() {},
      end() {
        if (ended) return;
        ended = true;
        try {
          appendFileSync(path, `${INPUT_EOF}\n`);
        } catch {
          // Already removed
        }
      },
    },
    remove() {
      ended = true;
      rmSync(path, { force: true });
    },
  };
}

const ioPrepared = new Set<string>();

/**
 * `<root>\io`: its files readable by the sandbox (by path, which is random),
 * the folder itself not listable, and nothing in it writable but by this user.
 */
function prepareIoDir(dir: string): void {
  if (ioPrepared.has(dir)) return;
  mkdirSync(dir, { recursive: true });
  ioPrepared.add(dir);
  if (process.platform !== "win32" || process.env.TEACODE_SANDBOX_ROOT) return;
  const icacls = join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
  const users = "*S-1-5-32-545";
  const run = (args: string[]) => Bun.spawnSync([icacls, dir, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).exitCode;
  run(["/inheritance:d"]);
  run(["/remove:g", users, "*S-1-3-0"]);
  // Files only (inherit-only): read them, never list the folder or write.
  run(["/grant", `${users}:(OI)(IO)(R)`]);
}

function childOf(proc: SandboxedProc, stdin: SandboxedStdin): JsonlChild {
  return {
    get pid() {
      return proc.pid || undefined;
    },
    stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    exited: proc.exited,
    kill: () => proc.kill(),
  };
}
