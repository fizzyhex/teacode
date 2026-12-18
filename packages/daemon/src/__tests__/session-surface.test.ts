// A session's surface (Discord): the main chat writes by the Discord writing
// guide (discord/prose.md) at the system-prompt level. The built-in loop picks
// a static Discord system prompt; vendor agents get it with their instructions
// (Claude Code --append-system-prompt-file, Codex developerInstructions, ACP
// _meta.rules or the first prompt), and a conversation that carries on under
// another surface's instructions hears about the change once.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { agyAgentPrompt } from "../context/model-behavior.ts";
import { OPTIONAL_PROSE } from "../context/prose.ts";
import { MEMORY_PROMPT_SECTION, NATIVE_MEMORY_LINE } from "../memory/memory-text.ts";
import { TEACODE_AGY_DISCORD_AGENT_NAME, teacodeAgyAgentName } from "../models/agy-acp.ts";
import {
  AGY_DISCORD_SYSTEM_PROMPT,
  DISCORD_STATIC_SYSTEM_PROMPT,
  DISCORD_SURFACE_PROMPT,
  LICENSING_SYSTEM_PROMPT,
  RESEARCHER_SYSTEM_PROMPT,
  STATIC_SYSTEM_PROMPT,
  systemPromptFor,
} from "../context/system-prompt.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { AcpAgent, AcpProviderAdapter, modelsFromControls } from "../models/native/acp.ts";
import { ClaudeCodeAdapter } from "../models/native/claude-code.ts";
import { CodexAppServerAdapter, codexModelsFromRows } from "../models/native/codex.ts";
import { NATIVE_AGENT_INSTRUCTIONS, NativeSessionBindings, vendorInstructionsFor } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { getProviderSpec, type ProviderSpec } from "../providers/catalog.ts";
import { getSessionTmpDir } from "../storage/paths.ts";
import { SessionStore } from "../storage/session-store.ts";

const PROSE = readFileSync(resolve(import.meta.dir, "../discord/prose.md"), "utf8").trim();
const SEND_LINE =
  "In short replies, each line you write is sent as its own Discord message, so break lines where a person would hit send.";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "teacode-surface-")));
// A scratch home and storage: never the real ~/.chat, ~/.tmp or ~/.claude.
const ENV_KEYS = ["HOME", "USERPROFILE", "TEACODE_HOME", "TEACODE_CHAT_DIR", "TEACODE_TMP_DIR", "TEACODE_SESSIONS_ROOT", "CLAUDE_CONFIG_DIR"];
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TEACODE_HOME = join(tmp, "teacode-home");
  process.env.TEACODE_CHAT_DIR = join(tmp, "chat");
  process.env.TEACODE_TMP_DIR = join(tmp, "tmp");
  process.env.TEACODE_SESSIONS_ROOT = join(tmp, "sessions");
  process.env.CLAUDE_CONFIG_DIR = join(tmp, "claude-config");
});
afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  // Killed mock CLIs (an .exe on Windows) can hold their files for a moment.
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(tmp, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      await Bun.sleep(100);
    }
  }
});

/** The opening line of teacode's own system prompt (off Discord). */
const IDENTITY = "You are the user's agent working with the user towards their goals, using your own judgement along the way.";

describe("the system prompt for a session's surface", () => {
  test("Discord: the static prompt, the writing guide and the send line; TeaCode alone: neither", () => {
    const discord = systemPromptFor("default", "discord");
    expect(discord).toBe(DISCORD_STATIC_SYSTEM_PROMPT);
    // On Discord the agent is teapilot: the same static prompt under that opening line.
    expect(discord.startsWith("You are teapilot, the user's agent :3\n")).toBe(true);
    expect(STATIC_SYSTEM_PROMPT.startsWith(`${IDENTITY}\n`)).toBe(true);
    expect(discord).toContain(STATIC_SYSTEM_PROMPT.slice(IDENTITY.length));
    expect(discord).not.toContain(IDENTITY);
    expect(discord).toContain(PROSE);
    expect(discord).toContain(SEND_LINE);
    // The guide comes before the line that applies it to Discord's messages.
    expect(discord.indexOf(SEND_LINE)).toBeGreaterThan(discord.indexOf(PROSE));

    const plain = systemPromptFor("default");
    expect(plain).toBe(STATIC_SYSTEM_PROMPT);
    expect(plain).not.toContain(PROSE);
    expect(plain).not.toContain(SEND_LINE);
  });

  test("researcher and licensing agents keep their own prompts", () => {
    expect(systemPromptFor("researcher", "discord")).toBe(RESEARCHER_SYSTEM_PROMPT);
    expect(systemPromptFor("licensing", "discord")).toBe(LICENSING_SYSTEM_PROMPT);
    expect(buildMessagesFromLog([], "researcher", { surface: "discord" }).systemPrompt).toBe(RESEARCHER_SYSTEM_PROMPT);
    expect(buildMessagesFromLog([], "default", { surface: "discord" }).systemPrompt).toBe(DISCORD_STATIC_SYSTEM_PROMPT);
  });

  test("vendor instructions: TeaCode's, plus the Discord section for a Discord session; licensing unchanged", () => {
    expect(vendorInstructionsFor({ role: "default" })).toBe(NATIVE_AGENT_INSTRUCTIONS);
    const discord = vendorInstructionsFor({ role: "default", surface: "discord" });
    expect(discord.startsWith(`You are teapilot, the user's agent :3\n\n${NATIVE_AGENT_INSTRUCTIONS}`)).toBe(true);
    expect(discord).toContain(DISCORD_SURFACE_PROMPT);
    expect(discord).toContain(PROSE);
    expect(discord).toContain(SEND_LINE);
    expect(vendorInstructionsFor({ role: "licensing", surface: "discord" })).toBe(LICENSING_SYSTEM_PROMPT);
  });
});

// --- the built-in loop -------------------------------------------------------

const MODEL: ModelInfo = {
  id: "surface-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Surface Test",
  agentAlias: "Surfy",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

class RecordingAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    yield { type: "text_delta", delta: `reply ${this.calls.length}` };
    yield { type: "done", stopReason: "stop" };
  }
}

describe("the built-in loop", () => {
  let store: SessionStore;
  let engine: SessionEngine;
  let adapter: RecordingAdapter;

  beforeEach(() => {
    const root = mkdtempSync(join(tmp, "engine-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    adapter = new RecordingAdapter();
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[MODEL.provider, adapter]]) });
    registry.registerModels([MODEL]);
    engine = new SessionEngine({ store, registry });
  });
  afterEach(async () => {
    await engine.shutdown();
  });

  async function send(sessionId: string, text: string): Promise<StreamRequest> {
    const { done } = await engine.submitChat({ sessionId, text });
    await done;
    return adapter.calls[adapter.calls.length - 1]!;
  }

  test("a Discord session's system prompt carries the guide, byte for byte the same every turn; the tools don't change", async () => {
    const expectedPlain = systemPromptFor("default", undefined, undefined, { webSearch: false, browser: false });
    const expectedDiscord = systemPromptFor("default", "discord", undefined, { webSearch: false, browser: false });
    const plain = (await engine.createSession()).id;
    const plainTurn = await send(plain, "hello");
    expect(plainTurn.systemPrompt).toBe(expectedPlain);
    expect(plainTurn.surface).toBeUndefined();

    const id = (await engine.createSession()).id;
    await engine.setSessionSurface(id, "discord");
    expect((await store.loadMeta(id))!.surface).toBe("discord");
    const first = await send(id, "hi there");
    const second = await send(id, "and again");
    expect(first.systemPrompt).toBe(expectedDiscord);
    expect(first.systemPrompt).toContain(PROSE);
    expect(first.systemPrompt).toContain(SEND_LINE);
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(first.surface).toBe("discord");
    expect(first.tools).toEqual(plainTurn.tools);
    // The guide is in the system prompt, not the conversation.
    expect(JSON.stringify(second.messages)).not.toContain(SEND_LINE);

    // Back to TeaCode alone.
    await engine.setSessionSurface(id, undefined);
    expect((await store.loadMeta(id))!.surface).toBeUndefined();
    expect((await send(id, "plain now")).systemPrompt).toBe(expectedPlain);
  });

  test("the surface persists, and a fork inherits it", async () => {
    const expectedDiscord = systemPromptFor("default", "discord", undefined, { webSearch: false, browser: false });
    const src = (await engine.createSession()).id;
    await engine.setSessionSurface(src, "discord");
    await send(src, "before the fork");
    // As a restarted daemon reads it.
    const reread = new SessionStore(store.paths);
    expect((await reread.loadMeta(src))!.surface).toBe("discord");

    const fork = await engine.forkSession(src);
    expect((await store.loadMeta(fork.id))!.surface).toBe("discord");
    expect((await send(fork.id, "in the fork")).systemPrompt).toBe(expectedDiscord);
  });
});

// --- vendor agents ---------------------------------------------------------

const spec = (id: string): ProviderSpec => getProviderSpec(id)!;

/** Runs a fixture as `<binary> ...args`: a .cmd launcher on Windows, a shell one elsewhere. */
function scriptLauncher(name: string, fixture: string): string {
  if (process.platform === "win32") {
    const path = join(tmp, `${name}.cmd`);
    writeFileSync(path, `@"${process.execPath}" "${fixture}" %*\r\n`);
    return path;
  }
  const path = join(tmp, name);
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

let mockClaude: string | undefined;
/** The mock Claude Code CLI. Its argv carries newlines, which a .cmd can't pass: an .exe on Windows. */
function mockClaudeBinary(): string {
  if (mockClaude) return mockClaude;
  const fixture = resolve(import.meta.dir, "fixtures/mock-claude-code.ts");
  if (process.platform !== "win32") return (mockClaude = scriptLauncher("mock-claude", fixture));
  const exe = join(tmp, "mock-claude.exe");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", fixture, "--outfile", exe]);
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  return (mockClaude = exe);
}

describe("vendor agents", () => {
  const folder = join(tmp, "work");
  mkdirSync(folder, { recursive: true });
  const mockAcpSpec: ProviderSpec = { ...spec("gemini"), id: "mock", displayName: "Mock", agentAlias: "Mock" };
  const bindingsFile = (name: string) => join(tmp, `${name}-bindings-${Math.random().toString(36).slice(2)}.json`);

  function request(
    providerId: string,
    sessionId: string,
    opts: { surface?: "discord"; content?: string; messages?: StreamRequest["messages"] } = {},
  ): StreamRequest {
    const base = providerId === "mock" ? modelsFromControls(mockAcpSpec, {})[0]! : codexModelsFromRows(spec("codex"), [{ id: "default", displayName: "Default" }])[0]!;
    return {
      sessionKey: sessionId,
      sessionId,
      model: { ...base, id: providerId === "mock" ? "mock-large" : "default", provider: providerId, supportsReasoning: false },
      systemPrompt: "",
      messages: opts.messages ?? [{ role: "user", content: opts.content ?? "do it" }],
      tools: [],
      reasoning: "medium",
      cwd: folder,
      ...(opts.surface ? { surface: opts.surface } : {}),
    };
  }
  async function run(adapter: { stream(req: StreamRequest): AsyncIterable<StreamChunk> }, req: StreamRequest) {
    const chunks: StreamChunk[] = [];
    for await (const c of adapter.stream(req)) {
      if (c.type === "error") throw new Error(c.message);
      chunks.push(c);
    }
    return chunks;
  }
  const text = (chunks: StreamChunk[]) => chunks.flatMap((c) => (c.type === "text_delta" ? [c.delta] : [])).join("");
  const NOTE_START = "<teacode_context>\nFrom now on this session's replies are posted to Discord.";

  test("Claude Code: --append-system-prompt-file for a Discord session only; a switch relaunches it, resumed, and says so once", async () => {
    const bin = mockClaudeBinary();
    const bindings = new NativeSessionBindings(bindingsFile("claude"));
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    type Report = { pid: number; resume: string | null; appendSystemPrompt: string | null; appendSystemPromptFile: string | null; prompt: string };
    const report = async (req: StreamRequest) => JSON.parse(text(await run(adapter, req))) as Report;
    try {
      const discord = await report(request("claude-code", "claude-discord", { surface: "discord" }));
      expect(discord.appendSystemPrompt).toBe(vendorInstructionsFor({ role: "default", surface: "discord" }));
      expect(discord.appendSystemPrompt).toContain(PROSE);
      expect(discord.appendSystemPrompt).toContain(SEND_LINE);
      // Written to the session's tmp folder, off the command line.
      expect(discord.appendSystemPromptFile!.startsWith(getSessionTmpDir({ chatRoot: "", tmpRoot: process.env.TEACODE_TMP_DIR! }, "claude-discord"))).toBe(true);
      expect(discord.prompt).not.toContain("<teacode_context>");
      expect(bindings.get("claude-discord:default", "claude-code")!.surface).toBe("discord");

      const plain = await report(request("claude-code", "claude-plain"));
      expect(plain.appendSystemPrompt).toBe(NATIVE_AGENT_INSTRUCTIONS);
      expect(plain.appendSystemPromptFile).toBeNull();
      const vendorId = bindings.get("claude-plain:default", "claude-code")!.vendorSessionId;

      // The plain session moves to Discord: a new process with the Discord prompt, resuming the
      // conversation, whose recorded system prompt Claude keeps, so the prompt says what changed.
      mkdirSync(join(process.env.CLAUDE_CONFIG_DIR!, "projects", "p"), { recursive: true });
      writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "projects", "p", `${vendorId}.jsonl`), "");
      const switched = await report(request("claude-code", "claude-plain", { surface: "discord" }));
      expect(switched.pid).not.toBe(plain.pid);
      expect(switched.resume).toBe(vendorId);
      expect(switched.appendSystemPrompt).toContain(PROSE);
      expect(switched.prompt.startsWith(NOTE_START)).toBe(true);
      expect(switched.prompt).toContain(SEND_LINE);
      expect(bindings.get("claude-plain:default", "claude-code")!.surface).toBe("discord");
      const next = await report(request("claude-code", "claude-plain", { surface: "discord" }));
      expect(next.pid).toBe(switched.pid);
      expect(next.prompt).not.toContain("<teacode_context>");
    } finally {
      adapter.shutdown();
    }
  }, 60_000);

  test("Codex: developerInstructions with the guide for a Discord thread only; a live thread is told once; a resume gets them", async () => {
    const bin = scriptLauncher("mock-codex-surface", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const bindings = new NativeSessionBindings(bindingsFile("codex"));
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    type Report = { threadId: string; developerInstructions: string | null; input: string; methods: string[] };
    const report = async (a: CodexAppServerAdapter, req: StreamRequest) => JSON.parse(text(await run(a, req))) as Report;
    try {
      const discord = await report(adapter, request("codex", "codex-discord", { surface: "discord" }));
      expect(discord.developerInstructions).toBe(vendorInstructionsFor({ role: "default", surface: "discord" }));
      expect(discord.developerInstructions).toContain(PROSE);
      expect(discord.input).not.toContain("<teacode_context>");

      const plain = await report(adapter, request("codex", "codex-plain"));
      expect(plain.developerInstructions).toBe(NATIVE_AGENT_INSTRUCTIONS);

      // A loaded thread keeps its instructions: the next input says what changed, once.
      const switched = await report(adapter, request("codex", "codex-plain", { surface: "discord" }));
      expect(switched.threadId).toBe(plain.threadId);
      expect(switched.input.startsWith(NOTE_START)).toBe(true);
      expect(switched.input).toContain(SEND_LINE);
      const next = await report(adapter, request("codex", "codex-plain", { surface: "discord" }));
      expect(next.input).not.toContain("<teacode_context>");
      expect(bindings.get("codex-plain:default", "codex")!.surface).toBe("discord");
    } finally {
      adapter.shutdown();
    }

    // After a restart the resume carries the Discord instructions, and it already knows.
    const restarted = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    try {
      const resumed = await report(restarted, request("codex", "codex-plain", { surface: "discord" }));
      expect(resumed.developerInstructions).toContain(PROSE);
      expect(resumed.input).not.toContain("<teacode_context>");
    } finally {
      restarted.shutdown();
    }
  }, 60_000);

  test("ACP (prompt instructions): a new Discord session's first prompt carries the guide; a live session is told once", async () => {
    const agent = new AcpAgent(mockAcpSpec, { binaryPath: process.execPath, args: [resolve(import.meta.dir, "fixtures/mock-acp-agent.ts")] });
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker(), new NativeSessionBindings(bindingsFile("acp")));
    type Report = { sessionId: string; rules: string | null; prompt: string };
    const report = async (req: StreamRequest) => JSON.parse(text(await run(adapter, req))) as Report;
    try {
      const discord = await report(request("mock", "acp-discord", { surface: "discord", content: "REPORT_PROMPT" }));
      expect(discord.prompt).toContain(`<teacode_context>\n${vendorInstructionsFor({ role: "default", surface: "discord" })}\n</teacode_context>`);
      expect(discord.prompt).toContain(SEND_LINE);

      const plain = await report(request("mock", "acp-plain", { content: "REPORT_PROMPT" }));
      expect(plain.prompt).toContain(NATIVE_AGENT_INSTRUCTIONS);
      expect(plain.prompt).not.toContain(PROSE);

      const switched = await report(request("mock", "acp-plain", { surface: "discord", content: "REPORT_PROMPT" }));
      expect(switched.sessionId).toBe(plain.sessionId);
      expect(switched.prompt.startsWith(NOTE_START)).toBe(true);
      const next = await report(request("mock", "acp-plain", { surface: "discord", content: "REPORT_PROMPT" }));
      expect(next.prompt).not.toContain("<teacode_context>");
    } finally {
      agent.stop();
    }
  }, 30_000);

  test("ACP (_meta.rules): the rules carry the guide for a Discord session only", async () => {
    const rulesSpec: ProviderSpec = { ...mockAcpSpec, instructions: "meta-rules" };
    const agent = new AcpAgent(rulesSpec, { binaryPath: process.execPath, args: [resolve(import.meta.dir, "fixtures/mock-acp-agent.ts")] });
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker(), new NativeSessionBindings(bindingsFile("acp-rules")));
    type Report = { rules: string | null; prompt: string };
    const report = async (req: StreamRequest) => JSON.parse(text(await run(adapter, req))) as Report;
    try {
      const discord = await report(request("mock", "rules-discord", { surface: "discord", content: "REPORT_PROMPT" }));
      expect(discord.rules).toBe(vendorInstructionsFor({ role: "default", surface: "discord" }));
      expect(discord.prompt).not.toContain("<teacode_context>");
      const plain = await report(request("mock", "rules-plain", { content: "REPORT_PROMPT" }));
      expect(plain.rules).toBe(NATIVE_AGENT_INSTRUCTIONS);
    } finally {
      agent.stop();
    }
  }, 30_000);
});

describe("the Discord surface with stock mode, prose and memory (merged with main)", () => {
  const vendor = (over: Partial<ModelInfo> = {}): ModelInfo => ({
    id: "m",
    provider: "claude-code",
    transport: "claude-code",
    displayName: "Claude Code",
    agentAlias: "claude",
    contextWindow: 100_000,
    supportsReasoning: false,
    defaultReasoning: "none",
    supportsPromptCache: true,
    ...over,
  });

  test("the Discord guide stands in for the model's optional prose; stock mode and memory still apply", () => {
    const prose = vendorInstructionsFor({ role: "default", surface: "discord", model: vendor({ prose: true }) });
    expect(prose).not.toContain(OPTIONAL_PROSE.trim().slice(0, 40));
    expect(prose).toContain(DISCORD_SURFACE_PROMPT);
    expect(prose).toBe(vendorInstructionsFor({ role: "default", surface: "discord" }));
    // Off Discord the prose is appended as before.
    expect(vendorInstructionsFor({ role: "default", model: vendor({ prose: true }) })).toContain(OPTIONAL_PROSE.trim().slice(0, 40));

    const stock = vendorInstructionsFor({ role: "default", surface: "discord", model: vendor({ stock: true }) });
    expect(stock).toContain(DISCORD_SURFACE_PROMPT);
    // Claude Code in stock mode keeps its own question tool: no `tc ask` line.
    expect(stock).not.toContain("tc ask");

    const memory = vendorInstructionsFor({ role: "default", surface: "discord", memory: true });
    expect(memory).toContain(NATIVE_MEMORY_LINE);
    expect(memory.indexOf(NATIVE_MEMORY_LINE)).toBeLessThan(memory.indexOf(DISCORD_SURFACE_PROMPT));
  });

  test("the built-in loop: the memory section before the Discord section, each variant static", () => {
    const withMemory = systemPromptFor("default", "discord", undefined, { memory: true });
    expect(withMemory).toContain(MEMORY_PROMPT_SECTION);
    expect(withMemory.indexOf(MEMORY_PROMPT_SECTION)).toBeLessThan(withMemory.indexOf(DISCORD_SURFACE_PROMPT));
    expect(withMemory).toBe(systemPromptFor("default", "discord", undefined, { memory: true }));
    expect(systemPromptFor("default", "discord")).not.toContain(MEMORY_PROMPT_SECTION);
    expect(buildMessagesFromLog([], "default", { surface: "discord", memory: true }).systemPrompt).toBe(withMemory);
  });

  test("Antigravity's Discord agents: teapilot with the Discord section, memory as its own variant", () => {
    expect(agyAgentPrompt(false, false, true)).toBe(AGY_DISCORD_SYSTEM_PROMPT);
    expect(agyAgentPrompt(true, false, true)).toBe(AGY_DISCORD_SYSTEM_PROMPT);
    expect(agyAgentPrompt(false, true, true)).toContain(MEMORY_PROMPT_SECTION);
    expect(teacodeAgyAgentName({ discord: true })).toBe(TEACODE_AGY_DISCORD_AGENT_NAME);
    expect(teacodeAgyAgentName({ discord: true, memory: true })).toBe("teacode-discord-memory");
  });
});
