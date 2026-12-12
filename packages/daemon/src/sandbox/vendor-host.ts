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
// - Codex: not yet. Its own Windows sandbox can deny reads with a permissions
//   profile, but the denies are ACEs it keeps between runs and reconciles with
//   whatever profile ran last (the user's own Codex included): a probe found
//   ~/.teacode readable under a profile that denies it. Not a boundary to give
//   friends; until Codex runs inside srt too, it can't answer here.
//
// Others (ACP agents, Antigravity) have no sandbox teacode can put around
// their tools either: none of these can answer in a sandboxed session
// (sandbox/models.ts; the registry refuses their turns there).

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import type { JsonlChild } from "../models/native/jsonl-process.ts";
import { MCP_BASH_SERVER_PATH } from "../models/native/common.ts";
import { isCompiled } from "../runtime.ts";
import { assertVendorSpawnAllowed } from "../vendor-guard.ts";
import { processTransport, SandboxHost, type SandboxedProc, type SandboxedStdin, type WorkerTransport } from "./host.ts";
import type { WorkerPolicy } from "./protocol.ts";
import type { SandboxService } from "./service.ts";
import { setVendorSandboxCheck } from "./models.ts";
import { fileStamp, sandboxRoot, stageDir, stageRuntime } from "./staging.ts";
import { claudeSecret, REFRESH_MARGIN_MS, type VendorSecret, type VendorSecretResult } from "./vendor-credentials.ts";

/** Where Claude Code's API requests go; its credential is put back for these hosts only. */
export const CLAUDE_API_HOSTS = ["api.anthropic.com"] as const;

/**
 * Hosts a sandboxed Claude Code reports to that nobody should be asked about:
 * its telemetry and error reports (also off by CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).
 */
export const CLAUDE_DENIED_HOSTS = ["statsig.anthropic.com", "statsig.com", "*.statsig.com", "sentry.io", "*.sentry.io"] as const;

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

/** A Claude Code process for a sandboxed session: what the adapter starts it with. */
export interface ClaudeSandboxLaunch {
  /** Changes with the sandbox around it: a live process started under another one is restarted. */
  key: string;
  /** The Claude Code executable the sandbox can read (staged on Windows). */
  binaryPath: string;
  /** CLAUDE_CONFIG_DIR: the session's own, writable in the sandbox. */
  configDir: string;
  /** Where launch files go (MCP config, settings, system prompt): readable in the sandbox. */
  fileDir: string;
  /** How Claude starts teacode's MCP server inside the sandbox (null: as usual). */
  mcpCommand: { command: string; args: string[] } | null;
  /** The token teacode's MCP server sends the daemon (a sandboxed session's own), when one is issued. */
  agentToken?: string;
  /** Environment for the process (no secrets: the credential is srt's sentinel). */
  env: Record<string, string>;
  /** Starts the process inside the sandbox. Never a plain spawn. */
  spawn(argv: string[], opts: { cwd?: string; env: Record<string, string> }): JsonlChild;
  /** Makes sure the sandbox holds a current credential (a turn is about to start). Throws with the reason when there is none. */
  refresh(): Promise<void>;
  /** The process exited: the vendor host goes once no process of the session needs it. */
  release(): void;
}

export type ClaudeSandboxResult = null | { ok: false; reason: string } | { ok: true; launch: ClaudeSandboxLaunch };

/** What the Claude Code adapter asks before it starts a process. */
export interface ClaudeSandboxHook {
  /** Null: the session isn't sandboxed. `ok: false`: it is, and Claude can't run (never unsandboxed). */
  claudeLaunch(sessionId: string, claudeBinary: string): Promise<ClaudeSandboxResult>;
}

/** What the Codex adapter asks before it runs a turn. */
export interface CodexSandboxHook {
  /** Why Codex can't run in the session (it's sandboxed), or null. */
  codexRefusal(sessionId: string): Promise<string | null>;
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
  /** Relay stdin through a file (default: on Windows, where srt-win passes none). */
  inputRelay?: boolean;
  log?: (msg: string) => void;
}

interface VendorWorker {
  host: SandboxHost;
  key: string;
  users: number;
  secret: VendorSecret;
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
      this.mcpStaged ??= (this.deps.stageMcp ?? (() => this.stageMcp()))();
      mcpCommand = await this.mcpStaged.catch((err: unknown) => {
        this.mcpStaged = null;
        throw err;
      });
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
      worker = await this.acquire(sessionId, workerKey, policy, runner.env.PATH ?? "", secret.secret, runner.cwd, claudeBinary);
    } catch (err) {
      return fail(`its sandbox couldn't start (${err instanceof Error ? err.message : String(err)})`);
    }

    const env = { ...runner.env, ...claudeSandboxEnv({ configDir, shell: sessionPolicy.shell }) };
    let released = false;
    const launch: ClaudeSandboxLaunch = {
      key: createHash("sha256").update(`${workerKey}|${binaryPath}`).digest("hex").slice(0, 16),
      binaryPath,
      configDir,
      fileDir,
      mcpCommand,
      // A sentinel the vendor host's proxy swaps for the session's token on its
      // way to the daemon: the MCP config holding it is readable in the sandbox.
      agentToken: this.agentSentinel(worker, sessionId),
      env,
      spawn: (argv, opts) => {
        if (!worker.host.alive) throw new Error("the session's sandbox stopped");
        // `env` replaces nothing srt sets for the sandbox (its proxy, CA bundle, the credential's sentinel).
        const cwd = opts.cwd ?? runner.cwd;
        if (!this.inputRelay) {
          const proc = worker.host.run({ command: execCommand(argv), cwd, env: opts.env, stdin: true });
          return childOf(proc, proc.stdin!);
        }
        // Windows: srt-win gives the sandboxed process no stdin, so its input is a
        // file it can read and not write, followed (`tail -f`) into its stdin.
        const input = newInputFile(this.root);
        const proc = worker.host.run({ command: relayedExecCommand(argv, input.path), cwd, env: opts.env });
        void proc.exited.then(() => input.remove());
        return childOf(proc, input.stdin);
      },
      refresh: async () => {
        const next = await this.claudeSecret(claudeBinary);
        if (!next.ok) throw new Error(next.reason);
        this.pushSecret(worker, next.secret);
      },
      release: () => {
        if (released) return;
        released = true;
        this.releaseWorker(workerKey);
      },
    };
    return { ok: true, launch };
  }

  /** The session's agent token as a sentinel of `worker`'s ("" when there is none: never the real one). */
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
    if (secret.name !== worker.secret.name) {
      // A different kind of credential (an API key appeared): the next process gets a new host.
      this.log("Claude Code's credential changed kind; the sandboxed process keeps its own until it restarts");
      return;
    }
    if (secret.value === worker.secret.value) return;
    worker.secret = secret;
    worker.host.setSecret(secret.name, secret.value);
  }

  /** The session's vendor host for `key`, started (with the secret ahead of its init) or shared. */
  private async acquire(
    sessionId: string,
    key: string,
    policy: WorkerPolicy,
    path: string,
    secret: VendorSecret,
    cwd: string,
    claudeBinary: string,
  ): Promise<VendorWorker> {
    const live = this.workers.get(key);
    if (live && live.host.alive) {
      live.users++;
      this.pushSecret(live, secret);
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
      { [secret.name]: secret.value },
    );
    const worker: VendorWorker = { host, key, users: 1, secret, timer: null };
    this.workers.set(key, worker);
    try {
      await host.ready();
    } catch (err) {
      this.dropWorker(key);
      host.stop();
      throw err;
    }
    worker.timer = setInterval(() => {
      void this.claudeSecret(claudeBinary).then((next) => {
        if (next.ok && (next.secret.expiresAt === undefined || next.secret.expiresAt - Date.now() > REFRESH_MARGIN_MS / 2)) this.pushSecret(worker, next.secret);
      });
    }, SECRET_POLL_MS);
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
    // Older builds' copies go when nothing runs them (a running one can't be deleted: kept till next time).
    for (const entry of safeReaddir(this.root)) {
      if (!entry.startsWith("claude-") || entry === name) continue;
      try {
        rmSync(join(this.root, entry), { recursive: true, force: true });
      } catch {
        // In use by a running process.
      }
    }
    return join(dir, "claude.exe");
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

  async codexRefusal(sessionId: string): Promise<string | null> {
    if (!(await this.deps.sandbox.isSandboxed(sessionId).catch(() => true))) return null;
    return "Codex can't work in a sandboxed session yet (its own sandbox can't keep this computer's secrets from it). Pick another model.";
  }

  // --- which vendors run sandboxed ---------------------------------------------

  /** Registers which vendor agents can answer in a sandboxed session (sandbox/models.ts asks). */
  registerModelCheck(): void {
    setVendorSandboxCheck(vendorRunsSandboxed);
  }
}

/** Claude Code only: it runs whole inside srt. Codex and ACP agents would run their tools outside the sandbox. */
export function vendorRunsSandboxed(model: Pick<ModelInfo, "transport">): boolean {
  return model.transport === "claude-code";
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
