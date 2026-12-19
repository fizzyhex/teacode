import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type AgentRole, type ModelInfo } from "@teacode/protocol";
import {
  agyAgentPrompt,
  behaviorsFor,
  inStockMode,
  nativeAgentInstructions,
  NATIVE_CAPABILITIES,
  REPLACED_BY,
  stockDrops,
  teacodeKeeps,
  vendorInstructions,
  withProse,
} from "../context/model-behavior.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { OPTIONAL_PROSE, OPTIONAL_PROSE_SHA256 } from "../context/prose.ts";
import { AGY_STATIC_SYSTEM_PROMPT, LICENSING_SYSTEM_PROMPT, RESEARCHER_SYSTEM_PROMPT, STATIC_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { toRemoteRows } from "../mesh/remote-models.ts";
import { agyAcpArgv } from "../models/agy-acp.ts";
import { acpAppendsSystemPrompt, acpInstructionDelivery, acpInstructionParams } from "../models/native/acp.ts";
import { NATIVE_AGENT_INSTRUCTIONS } from "../models/native/common.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

/** Every optional tool present, so the prompt is the full static one whatever this machine has installed. */
const allTools = async () => ({ webSearch: true, browser: true });

/** What vendor agents were sent before stock mode existed: the bytes their caches hold. */
const LEGACY_NATIVE_AGENT_INSTRUCTIONS = `You are running inside TeaCode, a desktop chat client that renders your replies as Markdown.
Keep using your own tools for files, search and shell work. TeaCode adds a \`teacode\` MCP server whose \`bash\` tool has the \`tc\` CLI on PATH for things only TeaCode can do:
- \`tc browser <subcommand>\`: open and drive a visible browser tab (\`tc browser --help\`)
- \`tc tab <list|focus|close>\`: manage the user's workspace tabs
- \`tc delegate [--model <id>] [prompt]\`: run a subagent in its own tab
- \`tc user_send <message>\` / \`tc notify <message>\`: message the user, or wake yourself from a background job
- \`tc ask '<json>'\`: ask the user multiple-choice questions in a card and wait for the answers (\`tc ask --help\`). Use it instead of any built-in question tool
- \`tc skill <name|list>\`: load one of the user's skills
Images the user attaches are included in their message as images; look at them there. \`tc read\` reads text and images only: for any other file type (PDF, audio, video and so on), use your own file-reading tool.
When you create something visual (an SVG, chart or screenshot), embed it in your reply with Markdown image syntax and an absolute path so it renders inline.`;

function model(provider: string, transport: ModelInfo["transport"], over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: "m",
    provider,
    transport,
    displayName: provider,
    agentAlias: provider,
    contextWindow: 100_000,
    supportsReasoning: false,
    defaultReasoning: "none",
    supportsPromptCache: true,
    ...over,
  };
}

const VENDORS: Array<{ provider: string; transport: ModelInfo["transport"] }> = [
  { provider: "claude-code", transport: "claude-code" },
  { provider: "codex", transport: "codex-app-server" },
  { provider: "gemini", transport: "acp" },
  { provider: "opencode", transport: "acp" },
  { provider: "agy", transport: "agy-acp" },
];
const API = model("anthropic", "pi-ai");
const MODES = [
  { stock: false, prose: false },
  { stock: true, prose: false },
  { stock: false, prose: true },
  { stock: true, prose: true },
];
const flags = (m: { stock: boolean; prose: boolean }) => ({ ...(m.stock ? { stock: true } : {}), ...(m.prose ? { prose: true } : {}) });

describe("optional prose text", () => {
  test("is the owner's text, byte for byte, tags included", () => {
    expect(createHash("sha256").update(OPTIONAL_PROSE).digest("hex")).toBe(OPTIONAL_PROSE_SHA256);
    expect(OPTIONAL_PROSE.startsWith("<agent_behavior>\n")).toBe(true);
    expect(OPTIONAL_PROSE.endsWith("</agent_behavior>\n")).toBe(true);
    expect(OPTIONAL_PROSE).toContain("<tone_and_formatting>");
    expect(OPTIONAL_PROSE).toContain("<responding_to_mistakes_and_criticism>");
  });
});

describe("prompt assembly: API models", () => {
  const log: SessionLogEntry[] = [];

  test("prose off: the static prompt exactly; on: the static prompt, then the prose", () => {
    const { systemPrompt } = buildMessagesFromLog(log);
    expect(systemPrompt).toBe(STATIC_SYSTEM_PROMPT);
    expect(withProse(systemPrompt, API)).toBe(STATIC_SYSTEM_PROMPT);
    const on = withProse(systemPrompt, { ...API, prose: true });
    expect(on).toBe(`${STATIC_SYSTEM_PROMPT}\n${OPTIONAL_PROSE}`);
    // The cacheable prefix everyone else sends is untouched.
    expect(on.startsWith(STATIC_SYSTEM_PROMPT)).toBe(true);
  });

  test("stock mode means nothing for a raw API model: not offered, and ignored if set", () => {
    expect(behaviorsFor(API)).toEqual(["prose"]);
    expect(inStockMode({ ...API, stock: true })).toBe(false);
    expect(stockDrops({ ...API, stock: true }).size).toBe(0);
    expect(teacodeKeeps({ ...API, stock: true }, "memory")).toBe(true);
  });

  test("researcher and licensing prompts never take the prose", () => {
    for (const [role, base] of [
      ["researcher", RESEARCHER_SYSTEM_PROMPT],
      ["licensing", LICENSING_SYSTEM_PROMPT],
    ] as Array<[AgentRole, string]>) {
      expect(buildMessagesFromLog(log, role).systemPrompt).toBe(base);
      expect(withProse(base, { ...API, prose: true }, role)).toBe(base);
    }
    expect(withProse("x", { prose: true }, "default")).toBe(`x\n\n${OPTIONAL_PROSE}`);
  });
});

describe("prompt assembly: vendor agents", () => {
  test("with both settings off every vendor gets the instructions it always got", () => {
    expect(NATIVE_AGENT_INSTRUCTIONS).toBe(LEGACY_NATIVE_AGENT_INSTRUCTIONS);
    expect(nativeAgentInstructions()).toBe(LEGACY_NATIVE_AGENT_INSTRUCTIONS);
    for (const v of VENDORS) expect(vendorInstructions(model(v.provider, v.transport))).toBe(LEGACY_NATIVE_AGENT_INSTRUCTIONS);
    expect(agyAgentPrompt(false)).toBe(AGY_STATIC_SYSTEM_PROMPT);
  });

  test("Claude Code in stock mode: drops what it has (questions, background, skills, memory, file tools); keeps teacode's UI tools", () => {
    const m = model("claude-code", "claude-code", { stock: true });
    const text = vendorInstructions(m);
    for (const kept of ["tc browser", "tc tab", "tc delegate", "tc user_send", "embed it in your reply"]) expect(text).toContain(kept);
    for (const dropped of ["tc ask", "tc notify", "tc skill", "tc read", "question tool"]) expect(text).not.toContain(dropped);
    expect([...stockDrops(m)].sort()).toEqual(["ask", "edit", "images", "memory", "notify", "read", "skill", "write"]);
    expect(teacodeKeeps(m, "memory")).toBe(false);
    expect(teacodeKeeps(model("claude-code", "claude-code"), "memory")).toBe(true);
  });

  test("Codex in stock mode keeps tc ask (its question tool isn't a card) and drops tc skill", () => {
    const text = vendorInstructions(model("codex", "codex-app-server", { stock: true }));
    expect(text).toContain("tc ask");
    expect(text).toContain("tc notify");
    expect(text).not.toContain("tc skill");
    expect(teacodeKeeps(model("codex", "codex-app-server", { stock: true }), "memory")).toBe(true);
  });

  test("Gemini CLI has memory; an ACP agent not in the map is assumed to have only files and a shell", () => {
    expect(teacodeKeeps(model("gemini", "acp", { stock: true }), "memory")).toBe(false);
    const other = model("opencode", "acp", { stock: true });
    expect(NATIVE_CAPABILITIES.opencode).toBeUndefined();
    expect([...stockDrops(other)].sort()).toEqual(["edit", "images", "read", "write"]);
    expect(vendorInstructions(other)).toContain("tc skill");
    expect(teacodeKeeps(other, "memory")).toBe(true);
  });

  test("teacode's UI tools are never dropped, whatever a vendor has", () => {
    const core = Object.entries(REPLACED_BY).filter(([, by]) => by === null).map(([f]) => f);
    expect(core.sort()).toEqual(["browser", "delegate", "mcp", "tab", "user_send", "visuals"]);
    const everything = model("claude-code", "claude-code", { stock: true });
    for (const f of core) expect(teacodeKeeps(everything, f as keyof typeof REPLACED_BY)).toBe(true);
  });

  test("prose goes last, after what teacode appends, in stock mode too", () => {
    for (const v of VENDORS) {
      const stock = vendorInstructions(model(v.provider, v.transport, { stock: true }));
      const both = vendorInstructions(model(v.provider, v.transport, { stock: true, prose: true }));
      expect(both).toBe(`${stock}\n\n${OPTIONAL_PROSE}`);
      expect(vendorInstructions(model(v.provider, v.transport, { prose: true }))).toBe(`${LEGACY_NATIVE_AGENT_INSTRUCTIONS}\n\n${OPTIONAL_PROSE}`);
    }
    expect(agyAgentPrompt(true)).toBe(`${AGY_STATIC_SYSTEM_PROMPT}\n${OPTIONAL_PROSE}`);
  });

  test("a licensing check gets its own prompt whatever the settings", () => {
    for (const mode of MODES) {
      expect(vendorInstructions(model("claude-code", "claude-code", flags(mode)), "licensing")).toBe(LICENSING_SYSTEM_PROMPT);
    }
    // A researcher gets the instructions but not the prose.
    expect(vendorInstructions(model("claude-code", "claude-code", { prose: true }), "researcher")).toBe(LEGACY_NATIVE_AGENT_INSTRUCTIONS);
  });
});

describe("byte stability", () => {
  test("every provider, in every mode, builds the same prompt every time", () => {
    for (const v of [...VENDORS, { provider: "anthropic", transport: "pi-ai" as const }]) {
      for (const mode of MODES) {
        const m = model(v.provider, v.transport, flags(mode));
        const build = () =>
          v.transport === "pi-ai" ? withProse(buildMessagesFromLog([]).systemPrompt, m) : vendorInstructions(m);
        const first = build();
        // A fresh object with the same settings (as the registry hands out each turn).
        const again = v.transport === "pi-ai" ? withProse(buildMessagesFromLog([]).systemPrompt, { ...m }) : vendorInstructions({ ...m });
        expect(again).toBe(first);
        expect(build()).toBe(first);
      }
    }
  });

  test("the system prompt sent to an API model doesn't change from turn to turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "teacode-behavior-turns-"));
    const seen: StreamRequest[] = [];
    const adapter: ModelProviderAdapter = {
      async *stream(req): AsyncIterable<StreamChunk> {
        seen.push(req);
        yield { type: "text_delta", delta: "ok" };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const registry = new ModelRegistry({ enableAgyProbe: false, openAICompat: null, customAdapters: new Map([["*", adapter]]) });
    registry.registerModels([model("mock", "pi-ai", { id: "alpha" })]);
    const engine = new SessionEngine({ store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }), registry, capabilities: allTools });
    try {
      const session = await engine.createSession({ title: "Turns" });
      const send = async (text: string) => {
        const { done } = await engine.submitChat({ sessionId: session.id, text, mentions: [], author: { kind: "owner", name: "me" } } as never);
        await done;
        return seen.at(-1)!.systemPrompt;
      };
      const off1 = await send("one");
      const off2 = await send("two");
      expect(off1).toBe(STATIC_SYSTEM_PROMPT);
      expect(off2).toBe(off1);
      // Prose on: picked up on the next turn, the static prefix untouched, then stable.
      registry.setModelBehaviors({ "mock/alpha": { prose: true } });
      const on1 = await send("three");
      const on2 = await send("four");
      expect(on1).toBe(`${STATIC_SYSTEM_PROMPT}\n${OPTIONAL_PROSE}`);
      expect(on2).toBe(on1);
      // Stock mode (on by default; turning it off too) changes nothing for an API model.
      registry.setModelBehaviors({ "mock/alpha": { prose: true, stock: false } });
      expect(await send("five")).toBe(on1);
    } finally {
      await engine.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Antigravity and ACP plumbing", () => {
  test("stock mode runs Antigravity's own default agent; otherwise teacode's", () => {
    expect(agyAcpArgv("agy", "teacode")).toEqual([
      "agy",
      "acp",
      "--agent",
      "teacode",
      "--include-default-customizations=false",
      "--dangerously-skip-permissions",
      "--process-per-session",
    ]);
    const stock = agyAcpArgv("agy", null);
    expect(stock).not.toContain("--agent");
    expect(stock).not.toContain("--include-default-customizations=false");
  });

  test("ACP: stock mode appends to the agent's system prompt when it offers that, else uses the first prompt", () => {
    const offers = { sessionCapabilities: { systemPrompt: {} } };
    expect(acpAppendsSystemPrompt(offers)).toBe(true);
    expect(acpAppendsSystemPrompt({})).toBe(false);
    expect(acpInstructionDelivery({}, offers, true)).toBe("system-prompt");
    expect(acpInstructionDelivery({}, offers, false)).toBe("prompt");
    expect(acpInstructionDelivery({}, {}, true)).toBe("prompt");
    expect(acpInstructionDelivery({ instructions: "meta-rules" }, offers, true)).toBe("meta-rules");
    expect(acpInstructionParams("system-prompt", "X")).toEqual({ systemPrompt: { mode: "append", content: [{ type: "text", text: "X" }] } });
    expect(acpInstructionParams("meta-rules", "X")).toEqual({ _meta: { rules: "X" } });
    expect(acpInstructionParams("prompt", "X")).toEqual({});
  });
});

describe("which models offer which settings", () => {
  test("vendor agents offer both, API models prose, linked-device vendor agents and role rows none", () => {
    for (const v of VENDORS) expect(behaviorsFor(model(v.provider, v.transport))).toEqual(["stock", "prose"]);
    expect(behaviorsFor(model("ollama", "pi-ai"))).toEqual(["prose"]);
    expect(behaviorsFor(model("x", "remote", { runsOn: "remote-stream" }))).toEqual(["prose"]);
    expect(behaviorsFor(model("x", "remote", { runsOn: "remote-session" }))).toEqual([]);
    expect(behaviorsFor(model("x", "pi-ai", { role: "researcher" }))).toEqual([]);
  });

  test("the registry puts the owner's settings on rows, only where they apply, and drops a peer's; stock mode is on by default", () => {
    const r = new ModelRegistry({ enableAgyProbe: false, openAICompat: null });
    const opus = model("claude-code", "claude-code", { id: "opus" });
    const qwen = model("ollama", "pi-ai", { id: "qwen" });
    r.registerModels([opus, qwen]);
    const device = { id: "dev-x", name: "x" };
    r.setRemoteModels(toRemoteRows([{ ...opus, stock: true, prose: true, behaviors: ["stock", "prose"] }], device), { async *stream() {} });
    const remote = `remote:${device.id}:claude-code`;
    expect(r.findModel(remote, "opus")?.stock).toBeUndefined();
    expect(r.findModel(remote, "opus")?.behaviors).toBeUndefined();
    // Nothing stored: a vendor agent is in stock mode, an API model (which doesn't offer it) isn't.
    expect(r.findModel("claude-code", "opus")).toMatchObject({ stock: true, behaviors: ["stock", "prose"] });
    expect(r.findModel("ollama", "qwen")?.stock).toBeUndefined();
    r.setModelBehaviors({ "claude-code/opus": { prose: true }, "ollama/qwen": { prose: true } });
    expect(r.findModel("claude-code", "opus")).toMatchObject({ stock: true, prose: true, behaviors: ["stock", "prose"] });
    const q = r.findModel("ollama", "qwen")!;
    expect(q.prose).toBe(true);
    expect(q.stock).toBeUndefined();
    r.setModelBehaviors({ "claude-code/opus": { stock: false } });
    expect(r.findModel("claude-code", "opus")?.stock).toBeUndefined();
    expect(r.findModel("claude-code", "opus")?.behaviors).toEqual(["stock", "prose"]);
  });

  test("settings keep only valid entries that depart from the default (stock off, prose on)", async () => {
    const home = await mkdtemp(join(tmpdir(), "teacode-behaviors-"));
    try {
      writeSettings(home, { modelBehaviors: { "claude-code/opus": { stock: false }, "codex/x": { prose: true } } });
      expect(readSettings(home).modelBehaviors).toEqual({ "claude-code/opus": { stock: false }, "codex/x": { prose: true } });
      // Junk in the file reads as nothing; so does a `stock: true` saved before stock mode was the default.
      writeSettings(home, { modelBehaviors: { nokey: { stock: false }, "a/b": { stock: true }, "c/d": { prose: "yes" } } as never });
      expect(readSettings(home).modelBehaviors).toEqual({});
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("models.setBehavior over RPC", () => {
  let root: string;
  let engine: SessionEngine;
  let server: DaemonRpcServer;
  let url: string;
  const clients: TestClient[] = [];
  const OPUS = model("claude-code", "claude-code", { id: "opus" });

  function start() {
    server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", sweepIntervalMs: 60_000, pwa: null });
    url = server.start().url;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-behaviorrpc-"));
    const registry = new ModelRegistry({ enableAgyProbe: false, openAICompat: null });
    registry.registerModels([OPUS]);
    engine = new SessionEngine({ store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }), registry, capabilities: allTools });
    start();
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await server.stop();
    await engine.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  test("the owner turns settings on and off; every client hears it; it survives a restart; guests can't", async () => {
    const owner = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
    const other = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Phone" });
    clients.push(owner, other);
    const listed = await owner.call<ModelInfo[]>("models.list", {});
    // Stock mode is on by default.
    expect(listed.find((m) => m.id === "opus")).toMatchObject({ behaviors: ["stock", "prose"], stock: true });

    expect(await owner.call("models.setBehavior", { provider: "claude-code", model: "opus", stock: false })).toEqual({ stock: false, prose: false });
    await other.waitForEvent((e) => e.type === "models.updated" && e.models.some((m) => m.id === "opus" && m.stock === undefined));
    // A setting left out keeps its value.
    expect(await owner.call("models.setBehavior", { provider: "claude-code", model: "opus", prose: true })).toEqual({ stock: false, prose: true });
    const saved = JSON.parse(await readFile(join(root, "home", "settings.json"), "utf8"));
    expect(saved.modelBehaviors).toEqual({ "claude-code/opus": { stock: false, prose: true } });

    await server.stop();
    engine.registry.setModelBehaviors({});
    start();
    const again = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
    clients.push(again);
    const reloaded = (await again.call<ModelInfo[]>("models.list", {})).find((m) => m.id === "opus");
    expect(reloaded?.prose).toBe(true);
    expect(reloaded?.stock).toBeUndefined();

    // Both back to their defaults: the entry goes.
    await again.call("models.setBehavior", { provider: "claude-code", model: "opus", stock: true, prose: false });
    expect(JSON.parse(await readFile(join(root, "home", "settings.json"), "utf8")).modelBehaviors).toEqual({});

    const session = await again.call<{ id: string }>("session.create", { title: "Shared", cwd: root });
    const { token } = await again.call<{ token: string }>("invite.create", { sessionId: session.id, level: "drive" });
    const guest = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
    clients.push(guest);
    expect(await rpcErrorCode(guest.call("models.setBehavior", { provider: "claude-code", model: "opus", stock: true }))).toBe(RpcErrorCodes.forbidden);
  });
});
