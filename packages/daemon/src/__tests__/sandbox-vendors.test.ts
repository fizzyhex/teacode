// Vendor agents in sandboxed sessions (S3), with fakes: Claude Code and Codex
// are started through the session's vendor host (never a plain spawn), see
// only sentinel credentials and their own config folders, and nothing they
// can read holds the real token; sentinels live for one turn; ACP agents and
// Antigravity are refused there. sandbox-codex-live.test.ts runs Codex for real.
// sandbox-claude-live.test.ts runs the real thing (TEACODE_SRT_LIVE=1).

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { chatModels, guestModels } from "../discord/commands/models.ts";
import type { SessionEngine } from "../engine/session-engine.ts";
import { ClaudeCodeAdapter } from "../models/native/claude-code.ts";
import { CodexAppServerAdapter } from "../models/native/codex.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { StreamChunk, StreamRequest } from "../models/types.ts";
import { getProviderSpec } from "../providers/catalog.ts";
import type { AskCallback, SandboxBackend } from "../sandbox/backend.ts";
import { SandboxHost, type WorkerTransport } from "../sandbox/host.ts";
import { canRunSandboxed, setVendorSandboxCheck } from "../sandbox/models.ts";
import type { DaemonToWorker, WorkerPolicy, WorkerToDaemon } from "../sandbox/protocol.ts";
import type { SandboxPrepared } from "../sandbox/service.ts";
import { loopbackFilter, LoopbackSecrets } from "../sandbox/loopback-secrets.ts";
import { claudeSecret, codexSecret, readClaudeCredentialsFile, readCodexAuthFile } from "../sandbox/vendor-credentials.ts";
import { vendorSecretDecision, VendorSecrets } from "../sandbox/vendor-secrets.ts";
import {
  CLAUDE_API_HOSTS,
  CODEX_SECRET_TARGETS,
  type CodexSandboxHook,
  newInputFile,
  relayedExecCommand,
  VendorSandboxes,
  vendorRunsSandboxed,
  type ClaudeSandboxHook,
  type ClaudeSandboxLaunch,
} from "../sandbox/vendor-host.ts";
import { SandboxWorkerCore } from "../sandbox/worker-core.ts";
import { resolveBashExecutable } from "../tools/shell.ts";

const scratch = mkdtempSync(join(tmpdir(), "teacode-sbx-vendors-"));
afterAll(async () => {
  for (let i = 0; ; i++) {
    try {
      rmSync(scratch, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i >= 30) throw err;
      await Bun.sleep(100);
    }
  }
});

const REAL = "sk-ant-oat01-REAL-SECRET-0123456789";
const bash = resolveBashExecutable();

/** "Sandboxes" by running the command as plain bash; records what srt would get. */
class FakeBackend implements SandboxBackend {
  policies: WorkerPolicy[] = [];
  wrapped: { command: string; env: Record<string, string> }[] = [];
  secrets: { name: string; value: string; initialized: boolean }[] = [];
  private initialized = false;
  async initialize(policy: WorkerPolicy, _ask: AskCallback): Promise<void> {
    this.policies.push(policy);
    this.initialized = true;
  }
  async wrap(command: string, opts: { cwd: string; env: Record<string, string> }) {
    this.wrapped.push({ command, env: opts.env });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    return { argv: [this.policies.at(-1)!.shell, "-c", command], env: { ...env, ...opts.env } };
  }
  async reset(): Promise<void> {}
  setSecret(name: string, value: string): void {
    this.secrets.push({ name, value, initialized: this.initialized });
  }
}

function inProcessTransport(backend: SandboxBackend, sent: DaemonToWorker[] = []): WorkerTransport {
  const msgCbs: ((m: WorkerToDaemon) => void)[] = [];
  const exitCbs: ((r: string) => void)[] = [];
  const core = new SandboxWorkerCore(backend, (m) => queueMicrotask(() => msgCbs.forEach((cb) => cb(m))));
  let closed = false;
  return {
    send: (m: DaemonToWorker) => {
      sent.push(m);
      queueMicrotask(() => !closed && core.handle(m));
    },
    onMessage: (cb) => void msgCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      void core.shutdown();
      exitCbs.forEach((cb) => cb("closed"));
    },
  };
}

const sessionPolicy = (shell: string, cwd: string): WorkerPolicy => ({
  network: { allowedDomains: ["pypi.org", "127.0.0.1:4790"], deniedDomains: [] },
  filesystem: { denyRead: [join(scratch, "home")], allowWrite: [cwd], denyWrite: [] },
  shell,
  loopbackSecrets: { targets: ["127.0.0.1:4790"] },
});

/** A SandboxService stand-in: one sandboxed session, or none. */
function fakeService(opts: { sandboxed: boolean; fail?: string; shell: string }) {
  const sbxDir = join(scratch, `sbx-${Math.random().toString(36).slice(2)}`);
  const cwd = join(sbxDir, "work");
  mkdirSync(join(sbxDir, "scripts"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const policy = sessionPolicy(opts.shell, cwd);
  const prepared: SandboxPrepared = opts.fail
    ? { ok: false, reason: opts.fail }
    : { ok: true, runner: { scriptDir: join(sbxDir, "scripts"), cwd, env: { PATH: process.env.PATH ?? "", HOME: join(sbxDir, "home"), TEACODE_SANDBOXED: "1" }, run: () => { throw new Error("unused"); } } };
  return {
    sbxDir,
    cwd,
    service: {
      prepare: async () => (opts.sandboxed ? prepared : null),
      liveHost: () => ({ policy }) as unknown as SandboxHost,
      handleAsk: async () => ({ allow: false as const, reason: "no" }),
      isSandboxed: async () => opts.sandboxed,
    },
  };
}

describe("vendor host for Claude Code", () => {
  test.skipIf(bash.kind !== "bash")("the worker gets the real token (ahead of init), the process only srt's sentinel name; policy adds TLS termination and the API host", async () => {
    const backend = new FakeBackend();
    const sent: DaemonToWorker[] = [];
    const svc = fakeService({ sandboxed: true, shell: bash.kind === "bash" ? bash.binary : "bash" });
    const vendors = new VendorSandboxes({
      sandbox: svc.service,
      transport: () => inProcessTransport(backend, sent),
      claudeSecret: async () => ({ ok: true, secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: REAL } }),
      stageClaude: async (b) => b,
      stageMcp: async () => null,
      inputRelay: false,
      agentToken: () => "tcs_session",
    });
    const res = await vendors.claudeLaunch("s1", join(scratch, "claude.exe"));
    if (!res?.ok) throw new Error(JSON.stringify(res));
    const policy = backend.policies[0]!;
    expect(policy.tlsTerminate).toBe(true);
    expect(policy.credentials).toEqual({ envVars: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", injectHosts: [...CLAUDE_API_HOSTS] }] });
    expect(policy.network.allowedDomains).toEqual(expect.arrayContaining(["pypi.org", "127.0.0.1:4790", "api.anthropic.com"]));
    expect(policy.network.deniedDomains).toContain("statsig.anthropic.com");
    expect(policy.filesystem).toEqual(sessionPolicy(policy.shell, svc.cwd).filesystem);
    // The secret went to the worker before its init, and nowhere else.
    expect(sent[0]).toEqual({ t: "secret", name: "CLAUDE_CODE_OAUTH_TOKEN", value: REAL });
    expect(sent[1]?.t).toBe("init");
    expect(backend.secrets).toEqual([{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: REAL, initialized: false }]);
    const launch = res.launch;
    expect(launch.configDir).toBe(join(svc.sbxDir, "claude"));
    expect(launch.env.CLAUDE_CONFIG_DIR).toBe(launch.configDir);
    expect(launch.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    // The MCP config the sandbox reads gets a sentinel; the worker's proxy alone holds the token.
    expect(launch.agentToken).toMatch(/^tcsentinel_[0-9a-f]{40}$/);
    expect(sent).toContainEqual({ t: "loopback-secret", sentinel: launch.agentToken!, value: "tcs_session" } as DaemonToWorker);
    expect(JSON.stringify(launch.env)).not.toContain(REAL);

    // A process through it: stdin streamed in, output streamed back, no secret in its command or env.
    const proc = launch.spawn([bash.kind === "bash" ? bash.binary : "bash", "-c", "read line; echo got:$line; echo cfg:$CLAUDE_CONFIG_DIR"], { env: launch.env });
    proc.stdin.write("hello\n");
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain("got:hello");
    expect(out).toContain(`cfg:${launch.configDir}`);
    const run = sent.find((m): m is Extract<DaemonToWorker, { t: "run" }> => m.t === "run")!;
    expect(run.stdin).toBe(true);
    expect(JSON.stringify(run)).not.toContain(REAL);
    expect(backend.wrapped.every((w) => !JSON.stringify(w).includes(REAL))).toBe(true);
    // No file the sandbox can read of the session's holds it.
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? files(join(dir, name)) : [join(dir, name)]));
    const leaks = files(svc.sbxDir).filter((p) => readFileSync(p, "utf8").includes(REAL));
    expect(leaks).toEqual([]);

    // A refreshed token reaches the running worker; the same one isn't resent.
    let next = REAL;
    (vendors as unknown as { deps: { claudeSecret: () => Promise<unknown> } }).deps.claudeSecret = async () => ({ ok: true, secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: next } });
    await launch.refresh();
    next = `${REAL}-2`;
    await launch.refresh();
    await Bun.sleep(10);
    expect(backend.secrets.map((s) => s.value)).toEqual([REAL, `${REAL}-2`]);

    // Shared by the session's processes; stops with the last.
    const second = await vendors.claudeLaunch("s1", join(scratch, "claude.exe"));
    if (!second?.ok) throw new Error("second");
    expect(vendors.liveWorkers()).toHaveLength(1);
    launch.release();
    expect(vendors.liveWorkers()).toHaveLength(1);
    second.launch.release();
    expect(vendors.liveWorkers()).toHaveLength(0);
  });

  test("not sandboxed: null (Claude runs as always); sandbox unavailable or no credential: the reason, no worker", async () => {
    const shell = bash.kind === "bash" ? bash.binary : "bash";
    const mk = (svc: ReturnType<typeof fakeService>, secret = true) =>
      new VendorSandboxes({
        sandbox: svc.service,
        transport: () => {
          throw new Error("no worker may start");
        },
        claudeSecret: async () => (secret ? { ok: true, secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: REAL } } : { ok: false, reason: "Claude Code isn't signed in" }),
        stageClaude: async (b) => b,
        stageMcp: async () => null,
      });
    expect(await mk(fakeService({ sandboxed: false, shell })).claudeLaunch("s", "claude.exe")).toBeNull();
    expect(await mk(fakeService({ sandboxed: true, shell, fail: "Not run: srt isn't installed." })).claudeLaunch("s", "claude.exe")).toEqual({
      ok: false,
      reason: "Not run: srt isn't installed.",
    });
    const noCred = await mk(fakeService({ sandboxed: true, shell }), false).claudeLaunch("s", "claude.exe");
    expect(noCred).toEqual({ ok: false, reason: expect.stringContaining("isn't signed in") });
    if (process.platform === "win32") {
      const shim = await mk(fakeService({ sandboxed: true, shell })).claudeLaunch("s", "C:\\npm\\claude.cmd");
      expect(shim).toEqual({ ok: false, reason: expect.stringContaining("native install") });
    }
  });

  test.skipIf(bash.kind !== "bash")("Windows input relay: lines appended to the file reach the process; the end line closes its stdin", async () => {
    const input = newInputFile(join(scratch, "relay"));
    const proc = Bun.spawn([bash.kind === "bash" ? bash.binary : "bash", "-c", relayedExecCommand(["cat"], input.path)], { stdout: "pipe", stderr: "pipe" });
    input.stdin.write('{"type":"user"}\n');
    await Bun.sleep(300);
    input.stdin.write("second\n");
    input.stdin.end();
    const timer = setTimeout(() => proc.kill(), 15_000);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    expect(out).toBe('{"type":"user"}\nsecond\n');
    input.remove();
  }, 20_000);
});

describe("Claude Code credentials", () => {
  test("API key, then a long-lived token, then the sign-in file; renewed through Claude Code near expiry; expired fails", async () => {
    const dir = join(scratch, "claude-home");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, ".credentials.json");
    const now = 1_000_000_000_000;
    const write = (token: string, expiresAt: number) => writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "r", expiresAt } }));
    expect(await claudeSecret({ env: { ANTHROPIC_API_KEY: "k", CLAUDE_CONFIG_DIR: dir } })).toEqual({ ok: true, secret: { name: "ANTHROPIC_API_KEY", value: "k" } });
    expect(await claudeSecret({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CONFIG_DIR: dir } })).toEqual({ ok: true, secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "t" } });
    write("fresh", now + 3600_000);
    expect(await claudeSecret({ env: { CLAUDE_CONFIG_DIR: dir }, now: () => now })).toEqual({
      ok: true,
      secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "fresh", expiresAt: now + 3600_000 },
    });
    // About to expire: Claude Code renews it (it rotates its own refresh token).
    write("old", now + 60_000);
    let renewed = 0;
    const renew = async () => {
      renewed++;
      write("renewed", now + 8 * 3600_000);
    };
    const r = await claudeSecret({ env: { CLAUDE_CONFIG_DIR: dir }, now: () => now, renew });
    expect(renewed).toBe(1);
    expect(r.ok && r.secret.value).toBe("renewed");
    write("dead", now - 1);
    expect(await claudeSecret({ env: { CLAUDE_CONFIG_DIR: dir }, now: () => now, renew: async () => {} })).toEqual({ ok: false, reason: expect.stringContaining("expired") });
    expect(readClaudeCredentialsFile(join(dir, "missing.json"))).toEqual({ ok: false, reason: expect.stringContaining("isn't signed in") });
  });
});

// --- the adapters ----------------------------------------------------------------

let mockClaude: string | undefined;
function mockClaudeBinary(): string {
  if (mockClaude) return mockClaude;
  const fixture = resolve(import.meta.dir, "fixtures/mock-claude-code.ts");
  const exe = join(scratch, process.platform === "win32" ? "mock-claude.exe" : "mock-claude");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", fixture, "--outfile", exe]);
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  return (mockClaude = exe);
}

const claudeModel = (): ModelInfo => ({
  id: "default",
  provider: "claude-code",
  transport: "claude-code",
  displayName: "Claude",
  agentAlias: "ClaudeCode",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: true,
});

function request(model: ModelInfo, cwd: string, sessionId = "sess-1"): StreamRequest {
  return { sessionKey: sessionId, sessionId, model, systemPrompt: "", messages: [{ role: "user", content: "hi" }], tools: [], reasoning: "none", cwd };
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of stream) out.push(c);
  return out;
}

/** A sandbox hook whose "sandbox" spawns the process plainly, recording what it was given. */
function recordingHook(opts: { sandboxed: () => boolean; fail?: string; key?: () => string; agentToken?: string }) {
  const spawned: { argv: string[]; env: Record<string, string> }[] = [];
  const dir = join(scratch, `hook-${Math.random().toString(36).slice(2)}`);
  let released = 0;
  let ended = 0;
  const hook: ClaudeSandboxHook = {
    async claudeLaunch(_sessionId, binary) {
      if (!opts.sandboxed()) return null;
      if (opts.fail) return { ok: false, reason: opts.fail };
      mkdirSync(join(dir, "launch"), { recursive: true });
      mkdirSync(join(dir, "claude"), { recursive: true });
      const launch: ClaudeSandboxLaunch = {
        key: opts.key?.() ?? "k1",
        binaryPath: binary,
        configDir: join(dir, "claude"),
        fileDir: join(dir, "launch"),
        mcpCommand: { command: "C:/staged/bun.exe", args: ["C:/staged/mcp-bash.js"] },
        agentToken: "agentToken" in opts ? opts.agentToken : "tcs_session",
        env: { CLAUDE_CONFIG_DIR: join(dir, "claude"), TEACODE_SANDBOXED: "1" },
        spawn(argv, o) {
          spawned.push({ argv, env: o.env });
          const p = Bun.spawn(argv, { cwd: o.cwd, env: { ...o.env, SystemRoot: process.env.SystemRoot ?? "" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
          return { pid: p.pid, stdin: p.stdin, stdout: p.stdout, stderr: p.stderr, exited: p.exited, kill: () => p.kill() };
        },
        refresh: async () => {},
        bindTokenFile: (path) => {
          const file = path ?? join(dir, "launch", `token-${Math.random().toString(36).slice(2)}`);
          writeFileSync(file, launch.agentToken ?? "");
          return file;
        },
        endTurn: () => void ended++,
        release: () => void released++,
      };
      return { ok: true, launch };
    },
  };
  return { hook, spawned, dir, released: () => released, ended: () => ended };
}

describe("Claude Code adapter in a sandboxed session", () => {
  test("sandboxed: started through the sandbox, own config dir, launch files in the sandbox's folder, no daemon env; unsandboxed: as before", async () => {
    const bin = mockClaudeBinary();
    let sandboxed = true;
    const rec = recordingHook({ sandboxed: () => sandboxed });
    const adapter = new ClaudeCodeAdapter(getProviderSpec("claude-code")!, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b1.json")));
    adapter.setSandbox(rec.hook);
    adapter.setDaemonHttpUrl("http://127.0.0.1:4790", "daemon-agent-token");
    const cwd = mkdtempSync(join(scratch, "cwd-"));
    process.env.TEACODE_DAEMON_SECRET_PROBE = REAL;
    try {
      const chunks = await collect(adapter.stream(request(claudeModel(), cwd)));
      expect(chunks.filter((c) => c.type === "error")).toEqual([]);
      expect(rec.spawned).toHaveLength(1);
      const { argv, env } = rec.spawned[0]!;
      expect(argv[0]).toBe(bin);
      expect(env.CLAUDE_CONFIG_DIR).toBe(join(rec.dir, "claude"));
      expect(env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT).toBe("0");
      // Nothing of the daemon's own environment.
      expect(env.TEACODE_DAEMON_SECRET_PROBE).toBeUndefined();
      expect(JSON.stringify({ argv, env })).not.toContain(REAL);
      // MCP config and system prompt in the sandbox's folder; the MCP server is the staged one, with the session's token.
      const mcpFile = argv[argv.indexOf("--mcp-config") + 1]!;
      expect(mcpFile.startsWith(join(rec.dir, "launch"))).toBe(true);
      const mcp = JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.teacode;
      expect(mcp.command).toBe("C:/staged/bun.exe");
      // The token is read from a file each call (it changes per turn), never in the config.
      expect(mcp.env.TEACODE_DAEMON_TOKEN).toBeUndefined();
      expect(readFileSync(mcp.env.TEACODE_DAEMON_TOKEN_FILE, "utf8")).toBe("tcs_session");
      expect(rec.ended()).toBe(1);
      expect(argv[argv.indexOf("--append-system-prompt-file") + 1]!.startsWith(join(rec.dir, "launch"))).toBe(true);

      // The same sandbox: the live process carries on (its claim released for the turn's extra one).
      await collect(adapter.stream(request(claudeModel(), cwd)));
      expect(rec.spawned).toHaveLength(1);
      expect(rec.released()).toBe(1);
      expect(rec.ended()).toBe(2);

      // Sandbox turned off: a process started inside it doesn't carry on outside, and the new one is a plain spawn.
      sandboxed = false;
      const plain = await collect(adapter.stream(request(claudeModel(), cwd)));
      expect(plain.filter((c) => c.type === "error")).toEqual([]);
      expect(rec.spawned).toHaveLength(1);
      const report = JSON.parse(plain.map((c) => (c.type === "text_delta" ? c.delta : "")).join("")) as { pid: number };
      expect(report.pid).toBeGreaterThan(0);
    } finally {
      delete process.env.TEACODE_DAEMON_SECRET_PROBE;
      adapter.shutdown();
    }
  }, 60_000);

  test("sandboxed and it can't run there: the turn fails with the reason, nothing is started", async () => {
    const bin = mockClaudeBinary();
    const rec = recordingHook({ sandboxed: () => true, fail: "Not run: srt isn't installed." });
    const adapter = new ClaudeCodeAdapter(getProviderSpec("claude-code")!, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b2.json")));
    adapter.setSandbox(rec.hook);
    const chunks = await collect(adapter.stream(request(claudeModel(), mkdtempSync(join(scratch, "cwd-")))));
    expect(chunks).toEqual([{ type: "error", message: "Not run: srt isn't installed." }]);
    expect(rec.spawned).toHaveLength(0);
    adapter.shutdown();
  }, 60_000);
});

/**
 * A sandbox hook that behaves like the vendor host's turn claims: each launch
 * mints its own token sentinel, live until its endTurn, which also blanks the
 * token files it wrote.
 */
function sentinelHook() {
  const dir = join(scratch, `hook-${Math.random().toString(36).slice(2)}`);
  const live = new Set<string>();
  let minted = 0;
  const hook: ClaudeSandboxHook = {
    async claudeLaunch(_sessionId, binary) {
      mkdirSync(join(dir, "launch"), { recursive: true });
      mkdirSync(join(dir, "claude"), { recursive: true });
      const sentinel = `tcs_sentinel_${++minted}`;
      live.add(sentinel);
      let ended = false;
      const files: string[] = [];
      const launch: ClaudeSandboxLaunch = {
        key: "k1",
        binaryPath: binary,
        configDir: join(dir, "claude"),
        fileDir: join(dir, "launch"),
        mcpCommand: { command: "C:/staged/bun.exe", args: ["C:/staged/mcp-bash.js"] },
        agentToken: sentinel,
        env: { CLAUDE_CONFIG_DIR: join(dir, "claude"), TEACODE_SANDBOXED: "1" },
        spawn(argv, o) {
          const p = Bun.spawn(argv, { cwd: o.cwd, env: { ...o.env, SystemRoot: process.env.SystemRoot ?? "" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
          return { pid: p.pid, stdin: p.stdin, stdout: p.stdout, stderr: p.stderr, exited: p.exited, kill: () => p.kill() };
        },
        refresh: async () => {},
        bindTokenFile: (path) => {
          const file = path ?? join(dir, "launch", `token-${Math.random().toString(36).slice(2)}`);
          writeFileSync(file, ended ? "" : sentinel);
          files.push(file);
          return file;
        },
        endTurn: () => {
          if (ended) return;
          ended = true;
          live.delete(sentinel);
          for (const f of files) writeFileSync(f, "");
        },
        release: () => {},
      };
      return { ok: true, launch };
    },
  };
  return { hook, live };
}

describe("Claude Code in a sandboxed session: background work keeps the turn's credentials", () => {
  test("a turn Claude starts by itself after a background task still authenticates; revoked once it is over", async () => {
    const bin = mockClaudeBinary();
    const rec = sentinelHook();
    const adapter = new ClaudeCodeAdapter(getProviderSpec("claude-code")!, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b-wake.json")));
    adapter.setSandbox(rec.hook);
    adapter.setDaemonHttpUrl("http://127.0.0.1:4790", "daemon-agent-token");
    const selfTurns: unknown[] = [];
    adapter.onVendorEvent((e) => {
      if (e.type === "self_turn") selfTurns.push(e);
    });
    const cwd = mkdtempSync(join(scratch, "cwd-"));
    const req = (text: string): StreamRequest => ({ ...request(claudeModel(), cwd, "sess-wake"), messages: [{ role: "user", content: text }] });
    const text = (chunks: StreamChunk[]) => chunks.map((c) => (c.type === "text_delta" ? c.delta : "")).join("");
    const until = async (check: () => boolean, what: string) => {
      const deadline = Date.now() + 15_000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await Bun.sleep(10);
      }
    };
    try {
      const first = await collect(adapter.stream(req("BG_BASH:300 SHOW_TOKEN")));
      expect(first.filter((c) => c.type === "error")).toEqual([]);
      expect(text(first)).toContain("WAITING");
      // The turn is over, its command isn't: the sentinel stays live.
      await Bun.sleep(20);
      expect([...rec.live]).toEqual(["tcs_sentinel_1"]);

      // The task ends; Claude answers by itself and its MCP server still holds a live token.
      await until(() => selfTurns.length === 1, "the turn Claude starts by itself");
      const woken = await collect(adapter.stream({ ...req(""), attach: true }));
      expect(text(woken)).toContain("GOT bg-finished TOKEN=tcs_sentinel_1");

      // Nothing runs any more: revoked, and the token file is blank.
      await until(() => rec.live.size === 0, "the sentinel revoked");

      // A plain turn on the same process: its own sentinel, revoked as it ends.
      const plain = await collect(adapter.stream(req("hi")));
      expect(plain.filter((c) => c.type === "error")).toEqual([]);
      await Bun.sleep(20);
      expect(rec.live.size).toBe(0);
    } finally {
      adapter.shutdown();
    }
  }, 60_000);

  test("a background task stopped by the user: no turn follows, revoked at once; the process exiting revokes too", async () => {
    const bin = mockClaudeBinary();
    const rec = sentinelHook();
    const adapter = new ClaudeCodeAdapter(getProviderSpec("claude-code")!, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b-wake2.json")));
    adapter.setSandbox(rec.hook);
    adapter.setDaemonHttpUrl("http://127.0.0.1:4790", "daemon-agent-token");
    const cwd = mkdtempSync(join(scratch, "cwd-"));
    const req = (content: string): StreamRequest => ({ ...request(claudeModel(), cwd, "sess-wake2"), messages: [{ role: "user", content }] });
    const until = async (check: () => boolean, what: string) => {
      const deadline = Date.now() + 15_000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await Bun.sleep(10);
      }
    };
    try {
      await collect(adapter.stream(req("BG_BASH:5000")));
      await Bun.sleep(20);
      expect(rec.live.size).toBe(1);
      expect(await adapter.stopTasks("sess-wake2")).toBe(true);
      await until(() => rec.live.size === 0, "the sentinel revoked after the stop");

      // Again, and this time the process goes away with the task still running.
      await collect(adapter.stream(req("BG_BASH:5000")));
      await Bun.sleep(20);
      expect(rec.live.size).toBe(1);
      adapter.shutdown();
      await until(() => rec.live.size === 0, "the sentinel revoked with the process");
    } finally {
      adapter.shutdown();
    }
  }, 60_000);
});

describe("Claude Code in a sandboxed session: no daemon token, no gateway secret (L4, L5)", () => {
  test("no session token: the turn fails with the reason, never falling back to the daemon's", async () => {
    const bin = mockClaudeBinary();
    const rec = recordingHook({ sandboxed: () => true, agentToken: undefined });
    const adapter = new ClaudeCodeAdapter(getProviderSpec("claude-code")!, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b-l4.json")));
    adapter.setSandbox(rec.hook);
    adapter.setDaemonHttpUrl("http://127.0.0.1:4790", "daemon-agent-token");
    const chunks = await collect(adapter.stream(request(claudeModel(), mkdtempSync(join(scratch, "cwd-")))));
    expect(chunks).toEqual([{ type: "error", message: expect.stringContaining("no session token") }]);
    expect(rec.spawned).toHaveLength(0);
    expect(rec.released()).toBe(1);
    adapter.shutdown();
  }, 60_000);

  test("a reviewer model through the gateway: sandboxed, its secret URL is never written or passed; teacode's reviewer stands in", async () => {
    const bin = mockClaudeBinary();
    const rec = recordingHook({ sandboxed: () => true });
    const broker = new PermissionBroker();
    const reviewer: ModelInfo = { ...claudeModel(), provider: "ollama", id: "qwen3", transport: "pi-ai", displayName: "Qwen" };
    (broker as unknown as { vendorPlan: () => Promise<unknown> }).vendorPlan = async () => ({ mode: "auto", ownReviewer: true, reviewerModel: reviewer });
    broker.modelGateway = { baseUrl: () => "http://127.0.0.1:4790/anthropic/GATEWAYSECRET", register: () => "teacode-ollama-qwen3" };
    const adapter = new ClaudeCodeAdapter(getProviderSpec("claude-code")!, { binaryFor: () => bin }, broker, new NativeSessionBindings(join(scratch, "b-l5.json")));
    adapter.setSandbox(rec.hook);
    adapter.setDaemonHttpUrl("http://127.0.0.1:4790", "daemon-agent-token");
    const cwd = mkdtempSync(join(scratch, "cwd-"));
    try {
      await collect(adapter.stream(request(claudeModel(), cwd)));
      expect(rec.spawned).toHaveLength(1);
      const { argv, env } = rec.spawned[0]!;
      expect(JSON.stringify({ argv, env })).not.toContain("GATEWAYSECRET");
      expect(argv).not.toContain("--settings");
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
      for (const f of readdirSync(join(rec.dir, "launch"))) expect(readFileSync(join(rec.dir, "launch", f), "utf8")).not.toContain("GATEWAYSECRET");
    } finally {
      adapter.shutdown();
    }
  }, 60_000);
});

describe("ACP agents and the rest in a sandboxed session", () => {
  test("which models can run sandboxed", () => {
    setVendorSandboxCheck(vendorRunsSandboxed);
    const m = (transport: ModelInfo["transport"], extra: Partial<ModelInfo> = {}): ModelInfo => ({ ...claudeModel(), transport, ...extra });
    expect(canRunSandboxed(m("claude-code"))).toBe(true);
    expect(canRunSandboxed(m("codex-app-server"))).toBe(true);
    expect(canRunSandboxed(m("acp"))).toBe(false);
    expect(canRunSandboxed(m("agy-acp"))).toBe(false);
    expect(canRunSandboxed(m("pi-ai"))).toBe(true);
    expect(canRunSandboxed(m("claude-code", { runsOn: "remote-session" }))).toBe(false);
  });

  test("the registry refuses a vendor that can't run sandboxed, in a sandboxed session only", async () => {
    setVendorSandboxCheck(vendorRunsSandboxed);
    const registry = new ModelRegistry();
    let sandboxed = true;
    registry.setSandboxCheck(async () => sandboxed);
    const gemini: ModelInfo = { ...claudeModel(), provider: "gemini", transport: "acp", displayName: "Gemini" };
    const refused = await collect(registry.stream(request(gemini, scratch)));
    expect(refused).toEqual([{ type: "error", message: expect.stringContaining("can't work in a sandboxed session") }]);
    sandboxed = false;
    const other = await collect(registry.stream(request(gemini, scratch)));
    expect(other.some((c) => c.type === "error" && c.message.includes("sandboxed"))).toBe(false);
  });

  test("Discord pickers: sandboxed lists and the friends' list leave out vendors that can't run sandboxed", () => {
    setVendorSandboxCheck(vendorRunsSandboxed);
    const models: ModelInfo[] = [
      { ...claudeModel(), provider: "openrouter", id: "glm", transport: "pi-ai", displayName: "GLM" },
      claudeModel(),
      { ...claudeModel(), provider: "codex", id: "gpt", transport: "codex-app-server", displayName: "Codex" },
      { ...claudeModel(), provider: "gemini", id: "g", transport: "acp", displayName: "Gemini" },
    ];
    const engine = { registry: { list: () => models, resolveMention: () => ({ model: models[3]! }) } } as unknown as SessionEngine;
    expect(chatModels(engine).map((m) => m.displayName)).toEqual(["GLM", "Claude", "Codex", "Gemini"]);
    expect(chatModels(engine, { sandboxed: true }).map((m) => m.displayName)).toEqual(["GLM", "Claude", "Codex"]);
    expect(guestModels(engine, ["gemini/g", "openrouter/glm"]).map((m) => m.displayName)).toEqual(["GLM"]);
    // The default the friends fall back on can't run sandboxed: none.
    expect(guestModels(engine, [])).toEqual([]);
  });
});

// --- Codex in srt -----------------------------------------------------------------

const REAL_ACCESS = (() => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ exp: Math.floor(Date.now() / 1000) + 86_400, "https://api.openai.com/auth": { chatgpt_account_id: "acct-REAL-0001", chatgpt_plan_type: "plus" }, "https://api.openai.com/profile": { email: "owner@example.com" } })}.REALSIGNATURE`;
})();
const REAL_ACCOUNT = "acct-REAL-0001";
const chatgptCred = (access = REAL_ACCESS) => ({ ok: true as const, credential: { kind: "chatgpt" as const, accessToken: access, accountId: REAL_ACCOUNT, planType: "plus", expiresAt: Date.now() + 86_400_000 } });

/** A FakeBackend that also keeps the worker's sentinel tables, as srtBackend does. */
class SentinelBackend extends FakeBackend {
  loopback = new LoopbackSecrets();
  vendor = new VendorSecrets();
  setLoopbackSecret(sentinel: string, value: string | null): void {
    this.loopback.set(sentinel, value);
  }
  setVendorSecret(sentinel: string, value: string | null): void {
    this.vendor.set(sentinel, value);
  }
}

/** A launcher bash can exec (`<launcher> app-server`) for the mock app-server. */
function mockCodexLauncher(): string {
  const fixture = resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts").replace(/\\/g, "/");
  const path = join(scratch, "mock-codex");
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, "/")}" "${fixture}" "$@"\n`);
  if (process.platform !== "win32") chmodSync(path, 0o755);
  return path;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? filesUnder(join(dir, name)) : [join(dir, name)]));
}

function codexVendors(opts: { backend: SandboxBackend; sent: DaemonToWorker[]; svc: ReturnType<typeof fakeService>; launcher?: string; cred?: () => Promise<unknown> }) {
  return new VendorSandboxes({
    sandbox: opts.svc.service,
    transport: () => inProcessTransport(opts.backend, opts.sent),
    codexSecret: (opts.cred ?? (async () => chatgptCred())) as never,
    stageCodex: async (b) => ({ binaryPath: opts.launcher ?? b, pathDirs: [] }),
    stageMcp: async () => ({ command: "C:/staged/bun.exe", args: ["C:/staged/mcp-bash.js"] }),
    inputRelay: false,
    agentToken: () => "tcs_session",
  });
}

describe("vendor host for Codex", () => {
  test("policy: TLS terminated, Codex's API hosts and paths, sign-in and telemetry hosts denied; CODEX_HOME seeded; sentinels only inside", async () => {
    const backend = new SentinelBackend();
    const sent: DaemonToWorker[] = [];
    const svc = fakeService({ sandboxed: true, shell: bash.kind === "bash" ? bash.binary : "bash" });
    const vendors = codexVendors({ backend, sent, svc });
    const res = await vendors.codexLaunch("s1", join(scratch, "codex.exe"));
    if (!res?.ok) throw new Error(JSON.stringify(res));
    const policy = backend.policies[0]!;
    expect(policy.tlsTerminate).toBe(true);
    expect(policy.credentials).toBeUndefined();
    expect(policy.vendorSecrets).toEqual({ targets: CODEX_SECRET_TARGETS });
    expect(policy.network.allowedDomains).toEqual(expect.arrayContaining(["pypi.org", "127.0.0.1:4790", "chatgpt.com"]));
    expect(policy.network.deniedDomains).toEqual(expect.arrayContaining(["auth.openai.com", "statsigapi.net", "sentry.io"]));
    expect(policy.filesystem).toEqual(sessionPolicy(policy.shell, svc.cwd).filesystem);

    const launch = res.launch;
    expect(launch.codexHome).toBe(join(svc.sbxDir, "codex"));
    expect(launch.env.CODEX_HOME).toBe(launch.codexHome);
    const config = readFileSync(join(launch.codexHome, "config.toml"), "utf8");
    expect(config).toContain('approval_policy = "never"');
    expect(config).toContain('sandbox_mode = "danger-full-access"');
    expect(config).toContain("apps = false");
    expect(config).toContain("[analytics]\nenabled = false");
    expect(existsSync(join(launch.codexHome, "auth.json"))).toBe(false);

    // The sign-in Codex is given: sentinels shaped like the real thing.
    if (launch.auth.type !== "chatgptAuthTokens") throw new Error("auth");
    expect(launch.auth.accessToken.split(".")).toHaveLength(3);
    expect(launch.auth.accessToken).not.toBe(REAL_ACCESS);
    // The account id is real (Codex matches it against the backend's workspace list); it is no credential.
    expect(launch.auth.chatgptAccountId).toBe(REAL_ACCOUNT);
    expect(launch.auth.chatgptPlanType).toBe("plus");
    expect(JSON.stringify(launch.auth)).not.toContain("owner@example.com");
    // The worker holds the real values, for those sentinels.
    expect(sent).toContainEqual({ t: "vendor-secret", sentinel: launch.auth.accessToken, value: REAL_ACCESS } as DaemonToWorker);
    expect(launch.agentToken).toMatch(/^tcsentinel_[0-9a-f]{40}$/);
    const tokenFile = launch.bindTokenFile();
    expect(readFileSync(tokenFile, "utf8")).toBe(launch.agentToken!);
    expect(JSON.stringify(launch.env)).not.toContain(REAL_ACCESS);
    for (const f of filesUnder(svc.sbxDir)) expect(readFileSync(f, "utf8").includes(REAL_ACCESS)).toBe(false);

    // The proxy: real values on Codex's API paths over HTTPS; a sentinel anywhere else is refused.
    const req = (url: string) => new Request(url, { headers: { authorization: `Bearer ${(launch.auth as { accessToken: string }).accessToken}`, "chatgpt-account-id": (launch.auth as { chatgptAccountId: string }).chatgptAccountId } });
    const info = (host: string, path: string, scheme: "https" | "http" = "https") => ({ scheme, target: { host, port: 443 }, requestTarget: path, normalizedRequestTarget: path });
    const ok = vendorSecretDecision(backend.vendor, CODEX_SECRET_TARGETS, req("https://chatgpt.com/backend-api/codex/responses"), info("chatgpt.com", "/backend-api/codex/responses"));
    expect(ok).toEqual({ action: "allow", setHeaders: [["authorization", `Bearer ${REAL_ACCESS}`]] });
    for (const [host, path, scheme] of [
      ["chatgpt.com", "/backend-api/conversations", "https"],
      ["chatgpt.com", "/backend-api/codex/responsesX", "https"],
      ["evil.example", "/backend-api/codex/responses", "https"],
      ["chatgpt.com", "/backend-api/codex/responses", "http"],
    ] as const) {
      expect(vendorSecretDecision(backend.vendor, CODEX_SECRET_TARGETS, req(`https://${host}${path}`), info(host, path, scheme))?.action).toBe("deny");
    }
    expect(vendorSecretDecision(backend.vendor, CODEX_SECRET_TARGETS, new Request("https://chatgpt.com/x"), info("chatgpt.com", "/x"))).toBeNull();

    // A renewed sign-in reaches the live sentinels.
    const renewed = REAL_ACCESS.replace("REALSIGNATURE", "RENEWED");
    (vendors as unknown as { deps: { codexSecret: unknown } }).deps.codexSecret = async () => chatgptCred(renewed);
    await launch.refresh(true);
    await Bun.sleep(10);
    expect(sent).toContainEqual({ t: "vendor-secret", sentinel: launch.auth.accessToken, value: renewed } as DaemonToWorker);

    // The turn ends: its sentinels die (the token file is blanked), and the next turn's are new.
    launch.endTurn();
    await Bun.sleep(10);
    expect(backend.vendor.size).toBe(0);
    expect(sent).toContainEqual({ t: "vendor-secret", sentinel: launch.auth.accessToken, value: null } as DaemonToWorker);
    expect(sent).toContainEqual({ t: "loopback-secret", sentinel: launch.agentToken!, value: null } as DaemonToWorker);
    expect(readFileSync(tokenFile, "utf8")).toBe("");
    expect(vendorSecretDecision(backend.vendor, CODEX_SECRET_TARGETS, req("https://chatgpt.com/backend-api/codex/responses"), info("chatgpt.com", "/backend-api/codex/responses"))).toBeNull();
    const next = await vendors.codexLaunch("s1", join(scratch, "codex.exe"));
    if (!next?.ok) throw new Error("next");
    expect(next.launch.agentToken).not.toBe(launch.agentToken);
    expect((next.launch.auth as { accessToken: string }).accessToken).not.toBe(launch.auth.accessToken);
    expect(vendors.liveWorkers()).toHaveLength(1);
    next.launch.endTurn();
    next.launch.release();
    launch.release();
    expect(vendors.liveWorkers()).toHaveLength(0);
  });

  test("not sandboxed: null; sandbox unavailable, no sign-in or nothing to stage: the reason, no worker", async () => {
    const shell = bash.kind === "bash" ? bash.binary : "bash";
    const mk = (svc: ReturnType<typeof fakeService>, cred: unknown = chatgptCred(), stage?: () => Promise<never>) =>
      new VendorSandboxes({
        sandbox: svc.service,
        transport: () => {
          throw new Error("no worker may start");
        },
        codexSecret: (async () => cred) as never,
        stageCodex: stage ?? (async (b) => ({ binaryPath: b, pathDirs: [] })),
        stageMcp: async () => null,
      });
    expect(await mk(fakeService({ sandboxed: false, shell })).codexLaunch("s", "codex.exe")).toBeNull();
    expect(await mk(fakeService({ sandboxed: true, shell, fail: "Not run: srt isn't installed." })).codexLaunch("s", "codex.exe")).toEqual({ ok: false, reason: "Not run: srt isn't installed." });
    expect(await mk(fakeService({ sandboxed: true, shell }), { ok: false, reason: "Codex isn't signed in" }).codexLaunch("s", "codex.exe")).toEqual({
      ok: false,
      reason: expect.stringContaining("isn't signed in"),
    });
    const staged = await mk(fakeService({ sandboxed: true, shell }), chatgptCred(), async () => {
      throw new Error("no native codex.exe");
    }).codexLaunch("s", "codex.cmd");
    expect(staged).toEqual({ ok: false, reason: expect.stringContaining("couldn't be staged") });
  });
});

describe("Codex credentials", () => {
  test("ChatGPT tokens from Codex's file (expiry from the JWT), renewed through Codex near expiry or when forced; API key; expired fails", async () => {
    const dir = join(scratch, "codex-home");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "auth.json");
    const now = 1_000_000_000_000;
    const jwt = (exp: number, sig: string) => {
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      return `${b64({ alg: "RS256" })}.${b64({ exp: exp / 1000, "https://api.openai.com/auth": { chatgpt_plan_type: "pro", chatgpt_account_id: "acct-1" } })}.${sig}`;
    };
    const write = (access: string) => writeFileSync(file, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: access, refresh_token: "r", id_token: "i", account_id: "acct-1" } }));
    write(jwt(now + 86_400_000, "fresh"));
    const fresh = await codexSecret({ env: { CODEX_HOME: dir }, now: () => now });
    expect(fresh).toEqual({ ok: true, credential: { kind: "chatgpt", accessToken: jwt(now + 86_400_000, "fresh"), accountId: "acct-1", planType: "pro", expiresAt: now + 86_400_000 } });
    // Near expiry: the user's Codex renews it (it rotates its own refresh token); the refresh token never leaves the file.
    write(jwt(now + 60_000, "old"));
    let renewed = 0;
    const renew = async () => {
      renewed++;
      write(jwt(now + 86_400_000, "renewed"));
    };
    const r = await codexSecret({ env: { CODEX_HOME: dir }, now: () => now, renew });
    expect(renewed).toBe(1);
    expect(r.ok && r.credential.kind === "chatgpt" && r.credential.accessToken.endsWith("renewed")).toBe(true);
    expect(JSON.stringify(r)).not.toContain('"r"');
    await codexSecret({ env: { CODEX_HOME: dir }, now: () => now, renew, force: true });
    expect(renewed).toBe(2);
    write(jwt(now - 1, "dead"));
    expect(await codexSecret({ env: { CODEX_HOME: dir }, now: () => now, renew: async () => {} })).toEqual({ ok: false, reason: expect.stringContaining("expired") });
    writeFileSync(file, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-file" }));
    expect(await codexSecret({ env: { CODEX_HOME: dir } })).toEqual({ ok: true, credential: { kind: "apiKey", apiKey: "sk-file" } });
    expect(await codexSecret({ env: { CODEX_HOME: dir, CODEX_API_KEY: "sk-env" } })).toEqual({ ok: true, credential: { kind: "apiKey", apiKey: "sk-env" } });
    expect(readCodexAuthFile(join(dir, "missing.json"))).toEqual({ ok: false, reason: expect.stringContaining("isn't signed in") });
  });
});

describe("Codex adapter in a sandboxed session", () => {
  const codexModel = (): ModelInfo => ({ ...claudeModel(), id: "default", provider: "codex", transport: "codex-app-server", displayName: "Codex" });

  test.skipIf(bash.kind !== "bash")(
    "sandboxed: app-server inside the vendor host, own CODEX_HOME, signed in with sentinels each turn, MCP token from a per-turn file; refresh answered with sentinels; unsandboxed unchanged",
    async () => {
      const backend = new SentinelBackend();
      const sent: DaemonToWorker[] = [];
      const svc = fakeService({ sandboxed: true, shell: bash.kind === "bash" ? bash.binary : "bash" });
      let sandboxed = true;
      const service = { ...svc.service, prepare: async () => (sandboxed ? svc.service.prepare() : null) };
      const launcher = mockCodexLauncher();
      const vendors = codexVendors({ backend, sent, svc: { ...svc, service }, launcher });
      const plainBin = (() => {
        const fixture = resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts");
        if (process.platform !== "win32") return launcher;
        const path = join(scratch, "mock-codex-plain.cmd");
        writeFileSync(path, `@"${process.execPath}" "${fixture}" %*\r\n`);
        return path;
      })();
      const adapter = new CodexAppServerAdapter(getProviderSpec("codex")!, { binaryFor: () => plainBin }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b-codex.json")));
      adapter.setSandbox(vendors);
      adapter.setDaemonHttpUrl("http://127.0.0.1:4790", "daemon-agent-token");
      const report = async (content: string) => {
        const chunks = await collect(adapter.stream({ ...request(codexModel(), svc.cwd, "s1"), messages: [{ role: "user", content }] }));
        const errors = chunks.filter((c) => c.type === "error");
        if (errors.length) throw new Error(JSON.stringify(errors));
        return JSON.parse(chunks.map((c) => (c.type === "text_delta" ? c.delta : "")).join("")) as Record<string, any>;
      };
      try {
        const one = await report("do it");
        // Started through the worker: the staged launcher, inside the sandbox.
        const run = sent.find((m): m is Extract<DaemonToWorker, { t: "run" }> => m.t === "run")!;
        expect(run.command).toContain("mock-codex");
        expect(run.command).toContain("app-server");
        expect(run.env.CODEX_HOME).toBe(join(svc.sbxDir, "codex"));
        expect(one.codexHome).toBe(join(svc.sbxDir, "codex"));
        // Its own sandbox off, approvals never: srt is the boundary.
        expect(one.thread).toEqual({ approvalPolicy: "never", sandbox: "danger-full-access" });
        expect(one.turn).toEqual({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
        // Signed in with sentinels the worker holds the real values for.
        const login1 = one.logins[0];
        expect(login1.type).toBe("chatgptAuthTokens");
        expect(backend.vendor.size).toBe(0); // the turn is over: revoked
        expect(sent).toContainEqual({ t: "vendor-secret", sentinel: login1.accessToken, value: REAL_ACCESS } as DaemonToWorker);
        expect(sent).toContainEqual({ t: "vendor-secret", sentinel: login1.accessToken, value: null } as DaemonToWorker);
        // MCP: the staged server, its token from a file, the proxy variables passed on, none of the user's servers.
        const cfg = one.config as Record<string, unknown>;
        expect(cfg["mcp_servers.teacode.command"]).toBe("C:/staged/bun.exe");
        const mcpEnv = cfg["mcp_servers.teacode.env"] as Record<string, string>;
        expect(mcpEnv.TEACODE_DAEMON_TOKEN).toBeUndefined();
        expect(cfg["mcp_servers.teacode.env_vars"]).toEqual(expect.arrayContaining(["HTTP_PROXY", "HTTPS_PROXY"]));
        const tokenFile = mcpEnv.TEACODE_DAEMON_TOKEN_FILE!;
        expect(readFileSync(tokenFile, "utf8")).toBe(""); // blanked when the turn ended
        // No real sign-in anywhere the sandbox can read, nor in what started the process.
        expect(JSON.stringify(sent.filter((m) => m.t === "run"))).not.toContain(REAL_ACCESS);
        for (const f of filesUnder(svc.sbxDir)) expect(readFileSync(f, "utf8").includes(REAL_ACCESS)).toBe(false);

        // Turn 2: the same process, a new sign-in and token sentinel; the file gets the new one while it runs.
        const two = await report("again");
        expect(two.pid).toBe(one.pid);
        expect(sent.filter((m) => m.t === "run")).toHaveLength(1);
        expect(two.logins).toHaveLength(2);
        expect(two.logins[1].accessToken).not.toBe(login1.accessToken);
        const tokenSentinels = sent.filter((m): m is Extract<DaemonToWorker, { t: "loopback-secret" }> => m.t === "loopback-secret" && m.value === "tcs_session").map((m) => m.sentinel);
        expect(new Set(tokenSentinels).size).toBe(2);

        // Codex asks for a fresh sign-in mid-turn (the API refused it): renewed outside, answered with sentinels.
        const refreshed = (await report("AUTH_REFRESH")).refreshed;
        expect(refreshed.accessToken.split(".")).toHaveLength(3);
        expect(JSON.stringify(refreshed)).not.toContain(REAL_ACCESS);
        expect(refreshed.chatgptPlanType).toBe("plus");

        // Unsandboxed: the user's own app-server, a plain spawn, the approval policy as before.
        sandboxed = false;
        const plain = await report("do it");
        expect(plain.pid).not.toBe(one.pid);
        expect(plain.codexHome).toBeNull();
        expect(plain.logins).toEqual([]);
        expect(sent.filter((m) => m.t === "run")).toHaveLength(1);
        expect((plain.config as Record<string, unknown>)["mcp_servers.teacode.env"]).toMatchObject({ TEACODE_DAEMON_TOKEN: "daemon-agent-token" });
      } finally {
        adapter.shutdown();
        vendors.shutdown();
      }
    },
    60_000,
  );

  test("sandboxed and Codex can't run there: the turn fails with the reason, nothing is started", async () => {
    let spawned = 0;
    const hook: CodexSandboxHook = { codexLaunch: async () => ({ ok: false, reason: "Codex can't run in this sandboxed session: no sign-in." }) };
    const adapter = new CodexAppServerAdapter(getProviderSpec("codex")!, { binaryFor: () => (spawned++, join(scratch, "no-codex.exe")) }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b-codex2.json")));
    adapter.setSandbox(hook);
    const chunks = await collect(adapter.stream(request(codexModel(), scratch)));
    expect(chunks).toEqual([{ type: "error", message: "Codex can't run in this sandboxed session: no sign-in." }]);
    adapter.shutdown();
  });
});

describe("per-turn sentinels for the daemon token (L4)", () => {
  test("a sentinel from turn 1 gets 401 in turn 2", async () => {
    const backend = new SentinelBackend();
    const sent: DaemonToWorker[] = [];
    const svc = fakeService({ sandboxed: true, shell: bash.kind === "bash" ? bash.binary : "bash" });
    // A daemon that takes the session's real token only.
    const daemon = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => new Response(null, { status: r.headers.get("authorization") === "Bearer tcs_session" ? 200 : 401 }) });
    const target = `127.0.0.1:${daemon.port}`;
    const service = { ...svc.service, liveHost: () => ({ policy: { ...sessionPolicy("bash", svc.cwd), loopbackSecrets: { targets: [target] } } }) as unknown as SandboxHost };
    const vendors = new VendorSandboxes({
      sandbox: service,
      transport: () => inProcessTransport(backend, sent),
      claudeSecret: async () => ({ ok: true, secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: REAL } }),
      stageClaude: async (b) => b,
      stageMcp: async () => null,
      inputRelay: false,
      agentToken: () => "tcs_session",
    });
    // What the worker's proxy does with a request the MCP server sends to the daemon.
    const call = async (sentinel: string) => {
      const req = new Request(`http://${target}/api/bash`, { headers: { authorization: `Bearer ${sentinel}` } });
      const decision = await loopbackFilter(backend.loopback, [target])(req, { scheme: "http", target: { host: "127.0.0.1", port: daemon.port! } });
      const headers = new Headers(req.headers);
      for (const [k, v] of decision.setHeaders ?? []) headers.set(k, v);
      return (await fetch(req.url, { headers })).status;
    };
    try {
      const turn1 = await vendors.claudeLaunch("s1", join(scratch, "claude.exe"));
      if (!turn1?.ok) throw new Error("turn1");
      const file = turn1.launch.bindTokenFile();
      const s1 = readFileSync(file, "utf8");
      await Bun.sleep(10);
      expect(await call(s1)).toBe(200);
      turn1.launch.endTurn();

      // Turn 2 on the same live process: a new sentinel in the same file; turn 1's is dead.
      const turn2 = await vendors.claudeLaunch("s1", join(scratch, "claude.exe"));
      if (!turn2?.ok) throw new Error("turn2");
      turn2.launch.bindTokenFile(file);
      const s2 = readFileSync(file, "utf8");
      await Bun.sleep(10);
      expect(s2).not.toBe(s1);
      expect(await call(s2)).toBe(200);
      expect(await call(s1)).toBe(401);
      turn2.launch.endTurn();
      await Bun.sleep(10);
      expect(await call(s2)).toBe(401);
      turn2.launch.release();
      turn1.launch.release();
    } finally {
      daemon.stop(true);
      vendors.shutdown();
    }
  });
});
