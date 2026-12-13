// A vendor agent's turn is one engine step that can say something, run its
// own tools, then say more. Each stretch of text lands as its own reply,
// written before the next tool starts, so the transcript keeps the order
// (live and after a reload); the log keeps one assistant entry for the step.
// Pictures its tools return show on their cards.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatSection, DaemonEvent, ModelInfo, ToolRunInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import { ClaudeCodeAdapter, toolResultParts } from "../models/native/claude-code.ts";
import { AcpAgent, AcpProviderAdapter, modelsFromControls } from "../models/native/acp.ts";
import { CodexAppServerAdapter, codexModelsFromRows } from "../models/native/codex.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { getProviderSpec, type ProviderSpec } from "../providers/catalog.ts";
import { SessionStore } from "../storage/session-store.ts";
import { interimReplyIds } from "../storage/step-replies.ts";
import { sleep } from "./support/rpc-client.ts";

const spec = (id: string): ProviderSpec => getProviderSpec(id)!;

const VENDOR: ModelInfo = {
  id: "cc-test",
  provider: "mockcc",
  transport: "claude-code",
  displayName: "Claude Code Test",
  agentAlias: "Cc",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

const fixtures = mkdtempSync(join(tmpdir(), "teacode-fidelity-"));
afterAll(async () => {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(fixtures, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      await Bun.sleep(100);
    }
  }
});

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Plays one scripted stream per call, pausing a few ms between chunks so timestamps differ. */
class ScriptedAdapter implements ModelProviderAdapter {
  constructor(private readonly script: StreamChunk[]) {}
  async *stream(): AsyncIterable<StreamChunk> {
    for (const chunk of this.script) {
      await sleep(3);
      yield chunk;
    }
  }
}

let root: string;
let store: SessionStore;
const engines: SessionEngine[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-fidelity-run-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
});

afterEach(async () => {
  for (const e of engines.splice(0)) await e.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function runTurn(adapter: ModelProviderAdapter, model: ModelInfo = VENDOR, text = "@Cc go") {
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[model.provider, adapter]]) });
  registry.registerModels([model]);
  const engine = new SessionEngine({ store, registry });
  engines.push(engine);
  const events: DaemonEvent[] = [];
  engine.onEvent((e) => events.push(e));
  const sessionId = (await engine.createSession({ cwd: root })).id;
  await engine.submitChat({ sessionId, text });
  await until(() => events.some((e) => e.type === "turn.finished" && e.sessionId === sessionId), "the turn to finish", 30_000);
  return { engine, events, sessionId };
}

const tool = (id: string, status: "running" | "completed", extra: Partial<Extract<StreamChunk, { type: "external_tool_update" }>> = {}): StreamChunk => ({
  type: "external_tool_update",
  id,
  name: "read",
  title: `Read ${id}`,
  status,
  ...extra,
});

/** Sections and tools of the main chat in the order a client sorts them (by time). */
function timeline(sections: ChatSection[], tools: ToolRunInfo[]): string[] {
  const items = [
    ...sections.map((s, i) => ({ key: s.createdAt, order: 20_000 + i, label: `text:${s.content.trim()}` })),
    ...tools.map((t, i) => ({ key: t.startedAt, order: 10_000 + i, label: `tool:${t.id}` })),
  ];
  items.sort((a, b) => a.key.localeCompare(b.key) || a.order - b.order);
  return items.map((i) => i.label);
}

describe("a vendor step's text, tools and text", () => {
  const script: StreamChunk[] = [
    { type: "thinking_delta", delta: "look first" },
    { type: "text_delta", delta: "Let me look" },
    { type: "text_delta", delta: " at the files." },
    // No break from the agent: a new tool ends the text before it.
    tool("t1", "running"),
    tool("t1", "completed", { output: "a.txt" }),
    { type: "text_delta", delta: "Now I'll check the tests." },
    tool("t2", "running"),
    tool("t2", "completed"),
    { type: "text_delta", delta: "Second message," },
    // The agent's next message: a break of its own.
    { type: "text_break" },
    { type: "text_break" },
    { type: "text_delta", delta: "All good: both pass." },
    { type: "done", stopReason: "end_turn" },
  ];

  test("land as replies in order, each written before the next tool; one assistant entry", async () => {
    const { engine, events, sessionId } = await runTurn(new ScriptedAdapter(script));

    const landed = events.filter((e): e is Extract<DaemonEvent, { type: "section.updated" }> => e.type === "section.updated");
    expect(landed.map((e) => e.section.content)).toEqual([
      "Let me look at the files.",
      "Now I'll check the tests.",
      "Second message,",
      "All good: both pass.",
    ]);
    // Live: each reply lands before the next tool starts, and is stamped before it.
    const order = events
      .filter((e) => e.type === "section.updated" || e.type === "tool.started")
      .map((e) => (e.type === "section.updated" ? `text:${e.section.content}` : `tool:${(e as Extract<DaemonEvent, { type: "tool.started" }>).tool.id}`));
    expect(order).toEqual(["text:Let me look at the files.", "tool:t1", "text:Now I'll check the tests.", "tool:t2", "text:Second message,", "text:All good: both pass."]);
    const started = events.filter((e): e is Extract<DaemonEvent, { type: "tool.started" }> => e.type === "tool.started");
    expect(landed[0]!.section.createdAt <= started[0]!.tool.startedAt).toBe(true);
    expect(landed[1]!.section.createdAt <= started[1]!.tool.startedAt).toBe(true);
    // A streaming reply carries the daemon's time it began.
    const deltas = events.filter((e): e is Extract<DaemonEvent, { type: "section.delta" }> => e.type === "section.delta");
    expect(deltas.every((d) => typeof d.createdAt === "string")).toBe(true);
    expect(new Set(deltas.map((d) => d.sectionId)).size).toBe(4);

    // After a reload, by the files' own times: the same order.
    const detail = (await engine.getSession(sessionId))!;
    expect(timeline(detail.sections, detail.tools)).toEqual([
      "text:Let me look at the files.",
      "tool:t1",
      "text:Now I'll check the tests.",
      "tool:t2",
      "text:Second message,",
      "text:All good: both pass.",
    ]);

    // One assistant entry: its text joined, the last reply its section, all of them listed.
    const log = await store.readLog(sessionId);
    const replies = log.filter((e) => e.type === "assistant");
    expect(replies).toHaveLength(1);
    const entry = replies[0]!;
    if (entry.type !== "assistant") throw new Error("unreachable");
    expect(entry.text).toBe("Let me look at the files.\n\nNow I'll check the tests.\n\nSecond message,\n\nAll good: both pass.");
    expect(entry.sectionIds).toEqual(landed.map((e) => e.section.id));
    expect(entry.sectionId).toBe(landed[3]!.section.id);
    expect(entry.thinking).toBe("look first");
    // Only the earlier replies are interim (Discord leaves them out).
    expect([...interimReplyIds(log)]).toEqual(landed.slice(0, 3).map((e) => e.section.id));
    // The next prompt sees the step's text with its pieces apart, not glued.
    const built = (await import("../context/prompt-builder.ts")).buildMessagesFromLog(log, "default");
    expect(built.messages.find((m) => m.role === "assistant")?.content).toContain("tests.\n\nSecond");
  });

  test("a built-in model's single reply is written as before (no sectionIds)", async () => {
    const pi: ModelInfo = { ...VENDOR, provider: "mockpi", transport: "pi-ai", agentAlias: "Pi" };
    const { sessionId } = await runTurn(new ScriptedAdapter([{ type: "text_delta", delta: "Just this." }, { type: "done", stopReason: "stop" }]), pi, "@Pi hi");
    const entry = (await store.readLog(sessionId)).find((e) => e.type === "assistant");
    expect(entry && entry.type === "assistant" ? [entry.text, entry.sectionIds] : null).toEqual(["Just this.", undefined]);
  });

  test("a vendor tool's picture is the card's media: from a file, or written from the image data", async () => {
    const png = join(fixtures, "shot.png");
    writeFileSync(png, new Uint8Array(Buffer.from("iVBORw0KGgo=", "base64")));
    const { engine, sessionId } = await runTurn(
      new ScriptedAdapter([
        tool("img-file", "running", { path: png }),
        tool("img-file", "completed", { path: png, imagePath: png }),
        tool("img-data", "running"),
        tool("img-data", "completed", { imageData: { base64: "iVBORw0KGgo=", mimeType: "image/png" } }),
        { type: "done", stopReason: "end_turn" },
      ]),
    );
    const tools = (await engine.getSession(sessionId))!.tools;
    const file = tools.find((t) => t.id === "img-file")!;
    expect(file).toMatchObject({ imagePath: png, mediaPath: png, mediaKind: "image" });
    const data = tools.find((t) => t.id === "img-data")!;
    expect(data.mediaKind).toBe("image");
    expect(data.imagePath).toBe(data.mediaPath!);
    expect(data.imagePath!.endsWith(".png")).toBe(true);
    expect(existsSync(data.imagePath!)).toBe(true);
  });
});

describe("Claude Code: a turn of several messages, with pictures (recorded shapes)", () => {
  let mockClaude: string | undefined;
  /** The mock Claude Code CLI. Its argv carries newlines, which a .cmd can't pass: an .exe on Windows. */
  function mockClaudeBinary(): string {
    if (mockClaude) return mockClaude;
    const fixture = resolve(import.meta.dir, "fixtures/mock-claude-code.ts");
    if (process.platform !== "win32") {
      const path = join(fixtures, "mock-claude");
      writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
      return (mockClaude = path);
    }
    const exe = join(fixtures, "mock-claude.exe");
    const built = Bun.spawnSync([process.execPath, "build", "--compile", fixture, "--outfile", exe]);
    if (built.exitCode !== 0) throw new Error(built.stderr.toString());
    return (mockClaude = exe);
  }

  test("tool results: text, the picture, and where Claude saved it", () => {
    const parts = toolResultParts([
      { type: "text", text: "here is the swatch" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      { type: "text", text: "[Image: source: C:\\Users\\x\\tool-results\\mcp-imgprobe-blob-1.png]" },
    ]);
    expect(parts).toEqual({
      text: "here is the swatch",
      image: { base64: "AAAA", mimeType: "image/png" },
      imageFile: "C:\\Users\\x\\tool-results\\mcp-imgprobe-blob-1.png",
    });
    expect(toolResultParts("plain")).toEqual({ text: "plain" });
  });

  test("the adapter breaks text at each message and tool, and puts pictures on cards", async () => {
    const bin = mockClaudeBinary();
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(fixtures, "claude-config");
    const folder = join(fixtures, "work");
    mkdirSync(folder, { recursive: true });
    const bindings = new NativeSessionBindings(join(fixtures, `claude-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new ClaudeCodeAdapter(spec("claude-code"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    const model: ModelInfo = { ...VENDOR, id: "default", provider: "claude-code" };
    try {
      // Through the adapter alone: the chunks, in order.
      const chunks: StreamChunk[] = [];
      const req: StreamRequest = {
        sessionKey: "fidelity-adapter",
        sessionId: "fidelity-adapter",
        model,
        systemPrompt: "",
        messages: [{ role: "user", content: "MULTI_STEP" }],
        tools: [],
        reasoning: "medium",
        cwd: folder,
      };
      for await (const c of adapter.stream(req)) chunks.push(c);
      const shape = chunks
        .filter((c) => c.type === "text_delta" || c.type === "text_break" || (c.type === "external_tool_update" && c.status === "running"))
        .map((c) => (c.type === "text_delta" ? `text:${c.delta}` : c.type === "text_break" ? "break" : `tool:${(c as { id: string }).id}`));
      expect(shape).toEqual([
        "text:Let me look at the picture.",
        "break",
        "tool:toolu_read",
        "text:Now I'll check the swatch.",
        "break",
        "tool:toolu_mcp",
        "tool:toolu_inline",
        "text:Both are red.",
      ]);
      const last = (id: string) => chunks.filter((c): c is Extract<StreamChunk, { type: "external_tool_update" }> => c.type === "external_tool_update" && c.id === id).at(-1)!;
      // A Read of a picture: the file it read.
      expect(last("toolu_read").imagePath).toBe(join(folder, "red.png"));
      // An MCP picture: where Claude saved it, and that line is not in the output.
      const mcp = last("toolu_mcp");
      expect(mcp.imagePath).toMatch(/mcp-imgprobe-blob-1\.png$/);
      expect(mcp.output).toBe("here is the swatch");
      // Only the image itself: its data.
      const inline = last("toolu_inline");
      expect(inline.imagePath).toBeUndefined();
      expect(inline.imageData?.mimeType).toBe("image/png");

      // Through the engine: replies in order, around the tools, pictures on the cards.
      const { engine, sessionId } = await runTurn(adapter, model, "@Cc MULTI_STEP");
      const detail = (await engine.getSession(sessionId))!;
      expect(timeline(detail.sections, detail.tools)).toEqual([
        "text:Let me look at the picture.",
        "tool:toolu_read",
        "text:Now I'll check the swatch.",
        "tool:toolu_mcp",
        "tool:toolu_inline",
        "text:Both are red.",
      ]);
      for (const t of detail.tools) {
        expect(t.mediaKind).toBe("image");
        expect(existsSync(t.mediaPath!)).toBe(true);
      }
      expect(readFileSync(detail.tools.find((t) => t.id === "toolu_inline")!.imagePath!).length).toBeGreaterThan(0);
      const entry = (await store.readLog(sessionId)).find((e) => e.type === "assistant");
      expect(entry && entry.type === "assistant" ? entry.text : "").toBe("Let me look at the picture.\n\nNow I'll check the swatch.\n\nBoth are red.");
      expect(entry && entry.type === "assistant" ? entry.thinking : "").toBe("It is red. Now the swatch.");
    } finally {
      adapter.shutdown();
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    }
  }, 60_000);
});

describe("Codex and ACP message boundaries", () => {
  function scriptLauncher(name: string, fixture: string): string {
    if (process.platform === "win32") {
      const path = join(fixtures, `${name}.cmd`);
      writeFileSync(path, `@"${process.execPath}" "${fixture}" %*\r\n`);
      return path;
    }
    const path = join(fixtures, name);
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
    return path;
  }
  const shape = (chunks: StreamChunk[]) =>
    chunks
      .filter((c) => c.type === "text_delta" || c.type === "text_break" || (c.type === "external_tool_update" && c.status === "running"))
      .map((c) => (c.type === "text_delta" ? `text:${c.delta}` : c.type === "text_break" ? "break" : `tool:${(c as { id: string }).id}`));

  test("Codex: each agent message ends with a break", async () => {
    const bin = scriptLauncher("mock-codex-fidelity", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const bindings = new NativeSessionBindings(join(fixtures, `codex-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new CodexAppServerAdapter(spec("codex"), { binaryFor: () => bin }, new PermissionBroker(), bindings);
    try {
      const chunks: StreamChunk[] = [];
      const req: StreamRequest = {
        sessionKey: "k",
        sessionId: "sess",
        model: { ...codexModelsFromRows(spec("codex"), [{ id: "default", displayName: "Default" }])[0]!, id: "default", supportsReasoning: false },
        systemPrompt: "",
        messages: [{ role: "user", content: "MULTI_MESSAGE" }],
        tools: [],
        reasoning: "medium",
        cwd: fixtures,
      };
      for await (const c of adapter.stream(req)) chunks.push(c);
      expect(shape(chunks)).toEqual(["text:Let me look.", "break", "tool:cmd-ls", "text:Found it.", "break"]);
    } finally {
      adapter.shutdown();
    }
  }, 30_000);

  test("ACP: a tool call and a new message id each end the text before them", async () => {
    const mockSpec: ProviderSpec = { ...spec("gemini"), id: "mock", displayName: "Mock", agentAlias: "Mock" };
    const agent = new AcpAgent(mockSpec, { binaryPath: process.execPath, args: [resolve(import.meta.dir, "fixtures/mock-acp-agent.ts")] });
    const bindings = new NativeSessionBindings(join(fixtures, `acp-bindings-${Math.random().toString(36).slice(2)}.json`));
    const adapter = new AcpProviderAdapter({ agentFor: () => agent }, new PermissionBroker(), bindings);
    try {
      const chunks: StreamChunk[] = [];
      const req: StreamRequest = {
        sessionKey: "k",
        sessionId: "sess",
        model: { ...modelsFromControls(mockSpec, {})[0]!, id: "mock-large" },
        systemPrompt: "",
        messages: [{ role: "user", content: "MULTI_MESSAGE" }],
        tools: [],
        reasoning: "medium",
        cwd: fixtures,
      };
      for await (const c of adapter.stream(req)) chunks.push(c);
      expect(shape(chunks)).toEqual(["text:Let me look.", "break", "tool:m1", "text:Found it.", "break", "text:Anything else?"]);
    } finally {
      agent.stop();
    }
  }, 30_000);
});
