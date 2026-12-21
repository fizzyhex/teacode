// The prose lab (discord/prose-lab.ts): a session's own copy of the Discord
// writing guide reaches the built-in system prompt and vendor instructions,
// normal Discord sessions keep the embedded prompt byte for byte, and lab runs
// (seeded history, a real turn, the adapter's preview) stay hidden from
// everything but the page that follows them.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ComponentType } from "discord-api-types/v10";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo, type ProseLabInfo, type ProseLabPreview, type ProseLabRunResult, type SessionSummary } from "@teacode/protocol";
import {
  DISCORD_STATIC_SYSTEM_PROMPT,
  DISCORD_SURFACE_PROMPT,
  EMBEDDED_DISCORD_PROSE,
  discordSystemPrompt,
  systemPromptFor,
} from "../context/system-prompt.ts";
import { chunkDelayMs } from "../discord/chunks.ts";
import { DISCORD_TIP } from "../discord/proxy/index.ts";
import { ProseLab } from "../discord/prose-lab.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { CodexAppServerAdapter } from "../models/native/codex.ts";
import { codexModelsFromRows } from "../models/native/codex.ts";
import { NativeSessionBindings, vendorInstructionsFor, surfaceChangeNote } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { getProviderSpec } from "../providers/catalog.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

/** Every optional tool present, so the prompt is the full static one whatever this machine has installed. */
const allTools = async () => ({ webSearch: true, browser: true });

const LAB_PROSE = "Write like a lab note.\nShort lines only.";
const EMBEDDED = EMBEDDED_DISCORD_PROSE.trim();

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "teacode-prose-lab-")));
// A scratch home and storage: never the real ~/.chat, ~/.tmp or session folders.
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

describe("a session's own writing guide", () => {
  test("the built-in prompt uses it; without one, the embedded prompt byte for byte", () => {
    const lab = systemPromptFor("default", "discord", LAB_PROSE);
    expect(lab).toBe(discordSystemPrompt(LAB_PROSE));
    expect(lab).toContain(LAB_PROSE);
    expect(lab).not.toContain(EMBEDDED);
    expect(lab.startsWith("You are teapilot. You use Discord. :3\n")).toBe(true);
    expect(systemPromptFor("default", "discord")).toBe(DISCORD_STATIC_SYSTEM_PROMPT);
    expect(discordSystemPrompt(EMBEDDED_DISCORD_PROSE)).toBe(DISCORD_STATIC_SYSTEM_PROMPT);
    // Only a Discord main chat writes by it.
    expect(systemPromptFor("default", undefined, LAB_PROSE)).not.toContain(LAB_PROSE);
    expect(systemPromptFor("researcher", "discord", LAB_PROSE)).not.toContain(LAB_PROSE);
  });

  test("vendor instructions and the surface-change note use it", () => {
    const instructions = vendorInstructionsFor({ role: "default", surface: "discord", prose: LAB_PROSE });
    expect(instructions).toContain(LAB_PROSE);
    expect(instructions).not.toContain(EMBEDDED);
    expect(vendorInstructionsFor({ role: "default", surface: "discord" })).toContain(DISCORD_SURFACE_PROMPT);
    expect(surfaceChangeNote({ role: "default", surface: "discord", prose: LAB_PROSE }, "")).toContain(LAB_PROSE);
  });
});

// --- lab runs over RPC -------------------------------------------------------

const MODEL: ModelInfo = {
  id: "lab-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Lab Test",
  agentAlias: "Labby",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};
const MENTION = { agent: "Labby", provider: "mock", model: "lab-test" };

class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  reply = "ok";
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    yield { type: "text_delta", delta: this.reply };
    yield { type: "done", stopReason: "stop" };
  }
}

let root: string;
let engine: SessionEngine;
let adapter: ScriptedAdapter;
let server: DaemonRpcServer;
let url: string;
let clients: TestClient[];
let sourcePath: string;

function startServer(source: string | null): void {
  server = new DaemonRpcServer(engine, {
    home: join(root, "home"),
    port: 0,
    hostname: "127.0.0.1",
    sweepIntervalMs: 60_000,
    pwa: null,
    proseLab: { sourcePath: source, settleMs: 0 },
  });
  url = server.start().url;
}

async function owner(): Promise<TestClient> {
  const c = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
  clients.push(c);
  return c;
}

/** A run as the page makes it: pick the id, follow it, run, wait for the turn to end. */
async function labRun(
  c: TestClient,
  params: { history?: { user: string; assistant: string }[]; message?: string; prose?: string; author?: { name: string } } = {},
): Promise<ProseLabRunResult> {
  const sessionId = Math.random().toString(16).slice(2, 10).padEnd(8, "0");
  await c.call("session.subscribe", { id: sessionId });
  const run = await c.call<ProseLabRunResult>("proseLab.run", {
    sessionId,
    prose: params.prose ?? LAB_PROSE,
    model: MENTION,
    history: params.history ?? [],
    message: params.message ?? "hi",
    ...(params.author ? { author: params.author } : {}),
  });
  expect(run.sessionId).toBe(sessionId);
  await c.waitForEvent((e) => e.type === "turn.finished" && e.sessionId === sessionId && e.turnId === run.turnId);
  return run;
}

beforeEach(() => {
  root = mkdtempSync(join(tmp, "rpc-"));
  clients = [];
  adapter = new ScriptedAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[MODEL.provider, adapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({ store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }), registry, capabilities: allTools });
  // A stand-in for discord/prose.md (never the real one), in CRLF as the repo has it.
  sourcePath = join(root, "prose.md");
  writeFileSync(sourcePath, "# Guide\r\n\r\nBe brief.\r\n");
  startServer(sourcePath);
});

afterEach(async () => {
  for (const c of clients) c.close();
  await server.stop();
  await engine.shutdown();
});

describe("proseLab.get / proseLab.save", () => {
  test("get reads the source file (LF); save writes it in its own line endings", async () => {
    const c = await owner();
    const info = await c.call<ProseLabInfo>("proseLab.get");
    expect(info).toEqual({ prose: "# Guide\n\nBe brief.\n", path: sourcePath, embedded: EMBEDDED_DISCORD_PROSE.replace(/\r\n/g, "\n") });
    const saved = await c.call<ProseLabInfo>("proseLab.save", { prose: "# Guide\n\nBe briefer.\n" });
    expect(saved.prose).toBe("# Guide\n\nBe briefer.\n");
    expect(readFileSync(sourcePath, "utf8")).toBe("# Guide\r\n\r\nBe briefer.\r\n");
  });

  test("without a source file (the compiled daemon), get gives the embedded guide and save refuses", async () => {
    await server.stop();
    startServer(null);
    const c = await owner();
    const info = await c.call<ProseLabInfo>("proseLab.get");
    expect(info.path).toBeNull();
    expect(info.prose).toBe(info.embedded);
    await expect(c.call("proseLab.save", { prose: "x" })).rejects.toThrow(/no prose\.md to save to/);
  });
});

describe("proseLab.run", () => {
  test("seeds the history as finished turns and answers as a Discord session written by the lab's guide", async () => {
    const c = await owner();
    adapter.reply = "fresh answer";
    const run = await labRun(c, {
      history: [
        { user: "first question", assistant: "first answer" },
        { user: "second question", assistant: "second answer" },
      ],
      message: "third question",
      author: { name: "Fizzy" },
    });
    const req = adapter.calls.at(-1)!;
    expect(req.systemPrompt).toBe(discordSystemPrompt(LAB_PROSE));
    expect(req.surface).toBe("discord");
    expect(req.prose).toBe(LAB_PROSE);
    // The earlier exchanges, then the new message, each with the lab's context note (the tip once).
    const note = "Discord #prose-lab in Prose lab · from Fizzy";
    expect(req.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(req.messages[0]!.content).toStartWith("first question");
    expect(req.messages[0]!.content).toContain(note);
    expect(req.messages[0]!.content).toContain(DISCORD_TIP);
    expect(req.messages[1]!.content).toBe("first answer");
    expect(req.messages[3]!.content).toBe("second answer");
    expect(req.messages[4]!.content).toStartWith("third question");
    expect(req.messages[4]!.content).toContain(note);
    expect(req.messages[4]!.content).not.toContain(DISCORD_TIP);
    // The answer streamed to the page that follows the run.
    const deltas = c.events.filter((e): e is Extract<DaemonEvent, { type: "section.delta" }> => e.type === "section.delta" && e.sessionId === run.sessionId);
    expect(deltas.map((d) => d.delta).join("")).toBe("fresh answer");
    const meta = await engine.store.loadMeta(run.sessionId);
    expect(meta).toMatchObject({ lab: true, surface: "discord", prose: LAB_PROSE });
  });

  test("a normal Discord session still gets the embedded prompt exactly", async () => {
    const c = await owner();
    await labRun(c);
    const s = await engine.createSession();
    await engine.setSessionSurface(s.id, "discord");
    const { done } = await engine.submitChat({ sessionId: s.id, text: "hello" });
    await done;
    expect(adapter.calls.at(-1)!.systemPrompt).toBe(DISCORD_STATIC_SYSTEM_PROMPT);
    expect(adapter.calls.at(-1)!.prose).toBeUndefined();
  });

  test("a vendor agent with no conversation of its own gets the seeded history replayed, under the lab's guide", async () => {
    const c = await owner();
    await labRun(c, { history: [{ user: "earlier ask", assistant: "earlier reply" }], message: "REPORT now" });
    const seen = adapter.calls.at(-1)!;
    const bin = scriptLauncher("mock-codex-lab", resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts"));
    const codex = new CodexAppServerAdapter(getProviderSpec("codex")!, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(root, "bindings.json")));
    const model = { ...codexModelsFromRows(getProviderSpec("codex")!, [{ id: "default", displayName: "Default" }])[0]!, supportsReasoning: false };
    try {
      let out = "";
      for await (const chunk of codex.stream({ ...seen, model, sessionKey: "lab-codex", sessionId: "lab-codex", cwd: root })) {
        if (chunk.type === "error") throw new Error(chunk.message);
        if (chunk.type === "text_delta") out += chunk.delta;
      }
      const report = JSON.parse(out) as { developerInstructions: string | null; input: string };
      expect(report.developerInstructions).toBe(vendorInstructionsFor({ role: "default", surface: "discord", prose: LAB_PROSE }));
      expect(report.developerInstructions).not.toContain(EMBEDDED);
      expect(report.input).toContain("<prior_conversation>");
      expect(report.input).toContain("[User]\nearlier ask");
      expect(report.input).toContain("[Assistant]\nearlier reply");
      expect(report.input).toContain("REPORT now");
    } finally {
      codex.shutdown();
    }
  }, 30_000);

  test("an id already taken is refused", async () => {
    const c = await owner();
    const s = await engine.createSession();
    await expect(c.call("proseLab.run", { sessionId: s.id, prose: LAB_PROSE, model: MENTION, history: [], message: "hi" })).rejects.toThrow(/taken/);
    expect((await engine.store.loadMeta(s.id))!.lab).toBeUndefined();
  });
});

describe("proseLab.preview", () => {
  test("a short reply: one message per line, with the typing beat before each later one", async () => {
    const c = await owner();
    adapter.reply = "hey there\nhow's it going?";
    const run = await labRun(c);
    const preview = await c.call<ProseLabPreview>("proseLab.preview", run);
    expect(preview.kind).toBe("lines");
    if (preview.kind !== "lines") return;
    expect(preview.lines).toEqual(["hey there", "how's it going?"]);
    expect(preview.delaysMs).toEqual([0, chunkDelayMs("how's it going?".length)]);
    expect(preview.toolCalls).toBe(0);
    expect(preview.markdown).toBe("hey there\nhow's it going?");
  });

  test("anything more than prose: Components V2 messages, as renderMarkdown makes them", async () => {
    const c = await owner();
    adapter.reply = "Here it is:\n\n```ts\nconst x = 1;\n```\n\n-# small print";
    const run = await labRun(c);
    const preview = await c.call<ProseLabPreview>("proseLab.preview", run);
    expect(preview.kind).toBe("v2");
    if (preview.kind !== "v2") return;
    expect(preview.messages).toHaveLength(1);
    const components = preview.messages[0]!.components as Array<{ type: number; content?: string }>;
    expect(components.every((x) => x.type === ComponentType.TextDisplay)).toBe(true);
    const text = components.map((x) => x.content).join("\n");
    expect(text).toContain("```ts\nconst x = 1;\n```");
    expect(text).toContain("-# small print");
  });

  test("only for lab runs", async () => {
    const c = await owner();
    const s = await engine.createSession();
    await expect(c.call("proseLab.preview", { sessionId: s.id, turnId: "x" })).rejects.toThrow(/isn't a prose lab run/);
  });
});

describe("lab sessions stay hidden", () => {
  test("not in session.list, and their events reach only the page that follows them", async () => {
    const page = await owner();
    const other = await owner();
    const run = await labRun(page);
    const list = await other.call<SessionSummary[]>("session.list");
    expect(list.some((s) => s.id === run.sessionId)).toBe(false);
    const mentions = (e: DaemonEvent) =>
      ("sessionId" in e && e.sessionId === run.sessionId) || ("session" in e && (e.session as { id?: string } | undefined)?.id === run.sessionId);
    expect(page.events.some(mentions)).toBe(true);
    expect(other.events.some(mentions)).toBe(false);
  });

  test("discard deletes lab sessions only; a day-old one goes when the daemon starts", async () => {
    const c = await owner();
    const run = await labRun(c);
    const normal = await engine.createSession();
    expect(await c.call("proseLab.discard", { sessionIds: [run.sessionId, normal.id] })).toEqual({ discarded: 1 });
    expect(await engine.store.loadMeta(run.sessionId)).toBeNull();
    expect(await engine.store.loadMeta(normal.id)).not.toBeNull();

    const old = await labRun(c);
    const young = await labRun(c);
    const meta = (await engine.store.loadMeta(old.sessionId))!;
    meta.createdAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    await engine.store.saveMeta(meta);
    const lab = new ProseLab({ engine, denyRoots: [], sourcePath: null });
    await lab.start();
    expect(await engine.store.loadMeta(old.sessionId)).toBeNull();
    expect(await engine.store.loadMeta(young.sessionId)).not.toBeNull();
    expect(engine.isLabSession(young.sessionId)).toBe(true);
  });
});

describe("owner only", () => {
  test("guests are refused every proseLab call", async () => {
    const o = await owner();
    const s = await engine.createSession();
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: s.id, level: "drive" });
    const g = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
    clients.push(g);
    for (const [method, params] of [
      ["proseLab.get", {}],
      ["proseLab.save", { prose: "x" }],
      ["proseLab.run", { prose: "x", model: MENTION, history: [], message: "hi" }],
      ["proseLab.preview", { sessionId: s.id, turnId: "x" }],
      ["proseLab.discard", { sessionIds: [s.id] }],
    ] as const) {
      expect(await rpcErrorCode(g.call(method, params))).toBe(RpcErrorCodes.forbidden);
    }
    expect(readFileSync(sourcePath, "utf8")).toBe("# Guide\r\n\r\nBe brief.\r\n");
    expect(existsSync(join(root, "chat"))).toBe(true);
  });
});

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
