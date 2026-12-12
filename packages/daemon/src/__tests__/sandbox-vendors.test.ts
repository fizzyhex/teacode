// Vendor agents in sandboxed sessions (S3), with fakes: Claude Code is
// started through the session's vendor host (never a plain spawn), sees only
// a sentinel credential and its own config folder, and nothing it can read
// holds the real token; Codex, ACP agents and Antigravity are refused there.
// sandbox-claude-live.test.ts runs the real thing (TEACODE_SRT_LIVE=1).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import { claudeSecret, readClaudeCredentialsFile } from "../sandbox/vendor-credentials.ts";
import {
  CLAUDE_API_HOSTS,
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
        release: () => void released++,
      };
      return { ok: true, launch };
    },
  };
  return { hook, spawned, dir, released: () => released };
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
      expect(mcp.env.TEACODE_DAEMON_TOKEN).toBe("tcs_session");
      expect(argv[argv.indexOf("--append-system-prompt-file") + 1]!.startsWith(join(rec.dir, "launch"))).toBe(true);

      // The same sandbox: the live process carries on (its claim released for the turn's extra one).
      await collect(adapter.stream(request(claudeModel(), cwd)));
      expect(rec.spawned).toHaveLength(1);
      expect(rec.released()).toBe(1);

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

describe("Codex and the rest in a sandboxed session", () => {
  test("Codex refuses before starting its app-server", async () => {
    const adapter = new CodexAppServerAdapter(getProviderSpec("codex")!, { binaryFor: () => join(scratch, "no-codex.exe") }, new PermissionBroker(), new NativeSessionBindings(join(scratch, "b3.json")));
    const vendors = new VendorSandboxes({ sandbox: fakeService({ sandboxed: true, shell: "bash" }).service });
    adapter.setSandbox(vendors);
    const model: ModelInfo = { ...claudeModel(), provider: "codex", transport: "codex-app-server", displayName: "Codex" };
    const chunks = await collect(adapter.stream(request(model, scratch)));
    expect(chunks).toEqual([{ type: "error", message: expect.stringContaining("Codex can't work in a sandboxed session") }]);
  });

  test("which models can run sandboxed", () => {
    setVendorSandboxCheck(vendorRunsSandboxed);
    const m = (transport: ModelInfo["transport"], extra: Partial<ModelInfo> = {}): ModelInfo => ({ ...claudeModel(), transport, ...extra });
    expect(canRunSandboxed(m("claude-code"))).toBe(true);
    expect(canRunSandboxed(m("codex-app-server"))).toBe(false);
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
    const codex: ModelInfo = { ...claudeModel(), provider: "codex", transport: "codex-app-server", displayName: "Codex" };
    const refused = await collect(registry.stream(request(codex, scratch)));
    expect(refused).toEqual([{ type: "error", message: expect.stringContaining("can't work in a sandboxed session") }]);
    sandboxed = false;
    const other = await collect(registry.stream(request(codex, scratch)));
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
    const engine = { registry: { list: () => models, resolveMention: () => ({ model: models[2]! }) } } as unknown as SessionEngine;
    expect(chatModels(engine).map((m) => m.displayName)).toEqual(["GLM", "Claude", "Codex", "Gemini"]);
    expect(chatModels(engine, { sandboxed: true }).map((m) => m.displayName)).toEqual(["GLM", "Claude"]);
    expect(guestModels(engine, ["codex/gpt", "openrouter/glm"]).map((m) => m.displayName)).toEqual(["GLM"]);
    // The default the friends fall back on can't run sandboxed: none.
    expect(guestModels(engine, [])).toEqual([]);
  });
});
