// Memory x stock mode x prose: how the three combine in what each agent is sent.
// The memory gate (memoryEnabledFor) consults stock mode (teacodeKeeps), the
// prompts put the stable parts first and the prose last, and with all three off
// every prompt is byte-for-byte what it was before either feature.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { agyAgentPrompt, teacodeKeeps, vendorInstructions, withMemorySection, withProse } from "../context/model-behavior.ts";
import { buildMessagesFromLog, STATIC_SYSTEM_PROMPT_WITH_MEMORY } from "../context/prompt-builder.ts";
import { OPTIONAL_PROSE } from "../context/prose.ts";
import { AGY_STATIC_SYSTEM_PROMPT, STATIC_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { MEMORY_PROMPT_SECTION, memoryEnabledFor, NATIVE_MEMORY_LINE } from "../memory/memory-prompt.ts";
import { MemoryService } from "../memory/memory-service.ts";
import { teacodeAgyAgentName } from "../models/agy-acp.ts";
import { NATIVE_AGENT_INSTRUCTIONS, NATIVE_AGENT_INSTRUCTIONS_WITH_MEMORY } from "../models/native/common.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { handleAgentApi } from "../server/agent-api.ts";
import { SessionStore } from "../storage/session-store.ts";
import { writeSettings } from "../storage/settings.ts";

/** Every optional tool present, so the prompt is the full static one whatever this machine has installed. */
const allTools = async () => ({ webSearch: true, browser: true });

/** SHA-256 of the vendor instructions and the static prompt before memory, stock mode or prose existed. */
const LEGACY_SHA = {
  vendor: createHash("sha256").update(NATIVE_AGENT_INSTRUCTIONS).digest("hex"),
  api: createHash("sha256").update(STATIC_SYSTEM_PROMPT).digest("hex"),
};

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

/** claude-code and Gemini CLI keep memory of their own; codex and other ACP agents don't. */
const AGENTS: Array<{ provider: string; transport: ModelInfo["transport"]; nativeMemory: boolean }> = [
  { provider: "claude-code", transport: "claude-code", nativeMemory: true },
  { provider: "codex", transport: "codex-app-server", nativeMemory: false },
  { provider: "gemini", transport: "acp", nativeMemory: true },
  { provider: "opencode", transport: "acp", nativeMemory: false },
  { provider: "agy", transport: "agy-acp", nativeMemory: false },
  { provider: "anthropic", transport: "pi-ai", nativeMemory: false },
];

const MATRIX = [false, true].flatMap((memory) =>
  [false, true].flatMap((stock) => [false, true].map((prose) => ({ memory, stock, prose }))),
);

const label = (c: { memory: boolean; stock: boolean; prose: boolean }) =>
  `memory ${c.memory ? "on" : "off"}, stock ${c.stock ? "on" : "off"}, prose ${c.prose ? "on" : "off"}`;

/** What the engine and adapters send `m` as its standing prompt, memory setting `setting`. */
function promptFor(m: ModelInfo, setting: boolean): { text: string; memoryOn: boolean } {
  const memoryOn = memoryEnabledFor({ settingOn: setting, role: "default", model: m });
  if (m.transport === "pi-ai") {
    return { text: withProse(buildMessagesFromLog([], "default", { memory: memoryOn }).systemPrompt, m, "default"), memoryOn };
  }
  return { text: vendorInstructions(m, "default", { memory: memoryOn }), memoryOn };
}

describe("the one memory gate consults stock mode", () => {
  test("off unless the setting is on; default role only; off in stock mode for an agent with memory of its own", () => {
    for (const a of AGENTS) {
      for (const stock of [false, true]) {
        const m = model(a.provider, a.transport, stock ? { stock: true } : {});
        expect(memoryEnabledFor({ settingOn: false, model: m })).toBe(false);
        expect(memoryEnabledFor({ settingOn: true, role: "researcher", model: m })).toBe(false);
        expect(memoryEnabledFor({ settingOn: true, role: "licensing", model: m })).toBe(false);
        const want = !(stock && a.nativeMemory && a.transport !== "pi-ai");
        expect(memoryEnabledFor({ settingOn: true, model: m })).toBe(want);
        expect(memoryEnabledFor({ settingOn: true, model: m })).toBe(teacodeKeeps(m, "memory"));
      }
    }
  });
});

describe("memory x stock x prose, per agent", () => {
  for (const a of AGENTS) {
    describe(`${a.provider} (${a.transport})`, () => {
      for (const c of MATRIX) {
        test(label(c), () => {
          const m = model(a.provider, a.transport, { ...(c.stock ? { stock: true } : {}), ...(c.prose ? { prose: true } : {}) });
          const { text, memoryOn } = promptFor(m, c.memory);
          const api = a.transport === "pi-ai";
          const memoryText = api ? MEMORY_PROMPT_SECTION : NATIVE_MEMORY_LINE;

          // Memory appears exactly when the gate says so.
          const wantMemory = c.memory && !(c.stock && a.nativeMemory && !api);
          expect(memoryOn).toBe(wantMemory);
          expect(text.includes(memoryText)).toBe(wantMemory);
          expect(text.includes("tc memory")).toBe(wantMemory);

          // The prose is the last thing, verbatim.
          expect(text.endsWith(OPTIONAL_PROSE)).toBe(c.prose);
          expect(text.includes(OPTIONAL_PROSE)).toBe(c.prose);

          // Cache order: the same settings without the prose are a prefix of it.
          if (c.prose) {
            const without = promptFor({ ...m, prose: undefined }, c.memory).text;
            expect(text.startsWith(without)).toBe(true);
            expect(text).toBe(`${without}${without.endsWith("\n") ? "" : "\n"}\n${OPTIONAL_PROSE}`);
          }
          // Memory adds its text and nothing else: taken out, the memory-off prompt remains.
          if (wantMemory) {
            const off = promptFor(m, false).text;
            const stripped = api ? text.replace(`\n\n${MEMORY_PROMPT_SECTION}\n`, "\n") : text.replace(`${NATIVE_MEMORY_LINE}\n`, "");
            expect(stripped).toBe(off);
            // teacode's own loop: the static prompt first, then the memory section.
            if (api) expect(text.startsWith(STATIC_SYSTEM_PROMPT.trimEnd())).toBe(true);
          }

          // Byte-stable: a fresh row with the same settings (as each turn gets) builds the same bytes.
          expect(promptFor({ ...m }, c.memory).text).toBe(text);

          // All off: exactly the pre-merge bytes.
          if (!c.memory && !c.stock && !c.prose) {
            const sha = createHash("sha256").update(text).digest("hex");
            expect(sha).toBe(api ? LEGACY_SHA.api : LEGACY_SHA.vendor);
            expect(text).toBe(api ? STATIC_SYSTEM_PROMPT : NATIVE_AGENT_INSTRUCTIONS);
          }
        });
      }
    });
  }

  test("the memory variants are the static strings the memory branch shipped", () => {
    const codex = model("codex", "codex-app-server");
    expect(vendorInstructions(codex, "default", { memory: true })).toBe(NATIVE_AGENT_INSTRUCTIONS_WITH_MEMORY);
    expect(NATIVE_AGENT_INSTRUCTIONS_WITH_MEMORY).toBe(
      NATIVE_AGENT_INSTRUCTIONS.replace(
        "- `tc skill <name|list>`: load one of the user's skills\n",
        `- \`tc skill <name|list>\`: load one of the user's skills\n${NATIVE_MEMORY_LINE}\n`,
      ),
    );
    expect(STATIC_SYSTEM_PROMPT_WITH_MEMORY).toBe(`${STATIC_SYSTEM_PROMPT.trimEnd()}\n\n${MEMORY_PROMPT_SECTION}\n`);
    expect(withMemorySection(STATIC_SYSTEM_PROMPT, false)).toBe(STATIC_SYSTEM_PROMPT);
  });

  test("stock mode with memory kept: the line sits among teacode's own tools, before the notes", () => {
    const text = vendorInstructions(model("codex", "codex-app-server", { stock: true, prose: true }), "default", { memory: true });
    const lines = text.split("\n");
    const at = lines.indexOf(NATIVE_MEMORY_LINE);
    expect(at).toBeGreaterThan(0);
    expect(lines[at - 1]!.startsWith("- `tc ")).toBe(true);
    expect(text.indexOf(NATIVE_MEMORY_LINE)).toBeLessThan(text.indexOf("embed it in your reply"));
  });

  test("an explicit memory flag can't bring the line back where stock mode dropped memory", () => {
    const text = vendorInstructions(model("claude-code", "claude-code", { stock: true }), "default", { memory: true });
    expect(text).not.toContain("tc memory");
  });

  test("researcher and licensing agents never get memory, whatever the flags", () => {
    for (const role of ["researcher", "licensing"] as const) {
      expect(vendorInstructions(model("codex", "codex-app-server"), role, { memory: memoryEnabledFor({ settingOn: true, role }) })).not.toContain("tc memory");
      expect(buildMessagesFromLog([], role, { memory: memoryEnabledFor({ settingOn: true, role }) }).systemPrompt).not.toContain("## Memory");
    }
  });
});

describe("Antigravity's own agent (outside stock mode)", () => {
  test("one agent per variant, each a static prompt: the base prompt, then memory, then prose", () => {
    expect(teacodeAgyAgentName()).toBe("teacode");
    expect(teacodeAgyAgentName({ memory: true })).toBe("teacode-memory");
    expect(teacodeAgyAgentName({ prose: true })).toBe("teacode-prose");
    expect(teacodeAgyAgentName({ memory: true, prose: true })).toBe("teacode-memory-prose");

    expect(agyAgentPrompt(false, false)).toBe(AGY_STATIC_SYSTEM_PROMPT);
    expect(agyAgentPrompt(false)).toBe(AGY_STATIC_SYSTEM_PROMPT);
    const mem = agyAgentPrompt(false, true);
    expect(mem).toBe(`${AGY_STATIC_SYSTEM_PROMPT.trimEnd()}\n\n${MEMORY_PROMPT_SECTION}\n`);
    expect(mem.startsWith(AGY_STATIC_SYSTEM_PROMPT.trimEnd())).toBe(true);
    const both = agyAgentPrompt(true, true);
    expect(both).toBe(`${mem}\n${OPTIONAL_PROSE}`);
    expect(both.endsWith(OPTIONAL_PROSE)).toBe(true);
    expect(agyAgentPrompt(true, false)).toBe(`${AGY_STATIC_SYSTEM_PROMPT}\n${OPTIONAL_PROSE}`);
    expect(agyAgentPrompt(true, true)).toBe(both);
  });
});

// ---------------------------------------------------------------------------
// In a session: the gate decides the prompt section, the vendor flag, the
// index note (main agent and tc delegate subagents) and whether `tc memory` runs.

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "teacode-memory-behavior-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

class Recorder implements ModelProviderAdapter {
  readonly requests: StreamRequest[] = [];
  async *stream(req: StreamRequest): AsyncGenerator<StreamChunk> {
    this.requests.push(req);
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

const ROWS = {
  api: model("mock", "pi-ai", { id: "api", agentAlias: "Api" }),
  claude: model("claude-code", "claude-code", { id: "opus", agentAlias: "Claude" }),
  codex: model("codex", "codex-app-server", { id: "gpt", agentAlias: "Codex" }),
  gemini: model("gemini", "acp", { id: "pro", agentAlias: "Gemini" }),
};

function engineWith(opts: { memory: boolean; behaviors?: Record<string, { stock?: false; prose?: true }> }) {
  const root = scratch();
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeSettings(home, { memory: opts.memory });
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  const adapter = new Recorder();
  const registry = new ModelRegistry({ enableAgyProbe: false, openAICompat: null, customAdapters: new Map([["*", adapter]]) });
  registry.registerModels(Object.values(ROWS));
  registry.setModelBehaviors(opts.behaviors ?? {});
  const engine = new SessionEngine({ store, registry, memory: new MemoryService({ home, hints: new Set() }), capabilities: allTools });
  return { engine, adapter, repo };
}

/** A message addressed to `row`: a leading @mention switches the chat to it. */
const to = (row: ModelInfo, text: string) => ({
  text: `@${row.agentAlias} ${text}`,
  mentions: [{ agent: row.agentAlias, provider: row.provider, model: row.id }],
});

const firstUserText = (req: StreamRequest) => {
  const m = req.messages.find((x) => x.role === "user");
  return m && typeof m.content === "string" ? m.content : "";
};

describe("memory in a session, by model and stock mode", () => {
  const cases: Array<{ name: string; row: ModelInfo; stock: boolean; memory: boolean }> = [
    { name: "API model", row: ROWS.api, stock: false, memory: true },
    { name: "API model, stock set (meaningless)", row: ROWS.api, stock: true, memory: true },
    { name: "Claude Code", row: ROWS.claude, stock: false, memory: true },
    { name: "Claude Code in stock mode", row: ROWS.claude, stock: true, memory: false },
    { name: "Codex in stock mode (no memory of its own)", row: ROWS.codex, stock: true, memory: true },
    { name: "Gemini CLI in stock mode", row: ROWS.gemini, stock: true, memory: false },
  ];
  for (const c of cases) {
    test(`${c.name}: memory ${c.memory ? "kept" : "left to the agent"}`, async () => {
      const key = `${c.row.provider}/${c.row.id}`;
      // Stock mode is on by default: only "off" is stored.
      const { engine, adapter, repo } = engineWith({ memory: true, behaviors: c.stock ? {} : { [key]: { stock: false } } });
      try {
        const session = await engine.createSession({ title: "m", cwd: repo });
        await engine.sendMessage({ sessionId: session.id, ...to(c.row, "hello") });
        const req = adapter.requests.at(-1)!;
        expect(req.model.id).toBe(c.row.id);
        expect(req.memory === true).toBe(c.memory);
        expect(firstUserText(req).includes("Memory index")).toBe(c.memory);
        if (c.row.transport === "pi-ai") expect(req.systemPrompt).toBe(STATIC_SYSTEM_PROMPT_WITH_MEMORY);
        else expect(vendorInstructions(req.model, req.role, { memory: req.memory }).includes(NATIVE_MEMORY_LINE)).toBe(c.memory);

        // `tc memory` follows the same gate for the agent running the turn (asked mid-turn, as the agent would).
        let res: { isError?: boolean; output: string } | undefined;
        const original = adapter.stream.bind(adapter);
        adapter.stream = async function* (r: StreamRequest) {
          res = await (await handleAgentApi(engine, "/api/memory", { sessionId: session.id, args: ["list"] })).json();
          yield* original(r);
        };
        await engine.sendMessage({ sessionId: session.id, text: "again" });
        expect(res).toBeDefined();
        expect(res!.isError === true).toBe(!c.memory);
        if (!c.memory) expect(res!.output).toContain("stock mode");
      } finally {
        await engine.shutdown();
      }
    });
  }

  test("memory off: nothing anywhere, for every model", async () => {
    const { engine, adapter, repo } = engineWith({ memory: false });
    try {
      for (const row of Object.values(ROWS)) {
        const session = await engine.createSession({ title: row.id, cwd: repo });
        await engine.sendMessage({ sessionId: session.id, ...to(row, "hi") });
        const req = adapter.requests.at(-1)!;
        expect(req.memory).toBeUndefined();
        expect(firstUserText(req)).not.toContain("Memory index");
        if (row.transport === "pi-ai") expect(req.systemPrompt).toBe(STATIC_SYSTEM_PROMPT);
      }
    } finally {
      await engine.shutdown();
    }
  });

  test("a tc delegate subagent gets the index note in its first message when memory is on for its model", async () => {
    const { engine, adapter, repo } = engineWith({ memory: true });
    try {
      const session = await engine.createSession({ title: "d", cwd: repo });
      const on = await engine.delegateSubagent({ sessionId: session.id, prompt: "look around", model: "codex/gpt" });
      expect(on.isError).toBeFalsy();
      const subReq = adapter.requests.find((r) => r.subagentId === on.subagentId)!;
      expect(subReq.memory).toBe(true);
      const text = firstUserText(subReq);
      expect(text.startsWith("look around\n\n<note>\nMemory index")).toBe(true);

      // Claude Code in stock mode keeps its own memory: no note, no flag.
      const off = await engine.delegateSubagent({ sessionId: session.id, prompt: "look again", model: "claude-code/opus" });
      const offReq = adapter.requests.find((r) => r.subagentId === off.subagentId)!;
      expect(offReq.memory).toBeUndefined();
      expect(firstUserText(offReq)).toBe("look again");
    } finally {
      await engine.shutdown();
    }
  });
});
