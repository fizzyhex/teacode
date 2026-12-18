import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import {
  GEMINI_RESEARCHER_ID,
  GENERIC_RESEARCHER_ID,
  resolveResearcherTarget,
} from "../models/researcher.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { RESEARCHER_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { htmlToReadableText } from "../tools/web-tools.ts";

const SAMPLE_MODELS: ModelInfo[] = [
  {
    id: "gemini-4-neon-medium",
    provider: "agy",
    transport: "agy-acp",
    displayName: "Gemini 4 Neon (Medium)",
    agentAlias: "Gemini",
    contextWindow: 1_000_000,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportsPromptCache: true,
  },
  {
    id: "gemini-4-hydrogen-low",
    provider: "agy",
    transport: "agy-acp",
    displayName: "Gemini 4 Hydrogen (Low)",
    agentAlias: "Gemini",
    contextWindow: 1_000_000,
    supportsReasoning: true,
    defaultReasoning: "low",
    supportsPromptCache: true,
  },
  {
    id: "claude-sonnet-4-5",
    provider: "anthropic",
    transport: "pi-ai",
    displayName: "Claude Sonnet 4.5",
    agentAlias: "Claude",
    contextWindow: 200_000,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportsPromptCache: true,
  },
  {
    id: "claude-haiku-4-5",
    provider: "anthropic",
    transport: "pi-ai",
    displayName: "Claude Haiku 4.5",
    agentAlias: "Claude",
    contextWindow: 200_000,
    supportsReasoning: true,
    defaultReasoning: "low",
    supportsPromptCache: true,
  },
  {
    id: "gpt-5",
    provider: "openai",
    transport: "pi-ai",
    displayName: "GPT-5",
    agentAlias: "GPT",
    contextWindow: 256_000,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportsPromptCache: true,
  },
  {
    id: "gpt-5-mini",
    provider: "openai",
    transport: "pi-ai",
    displayName: "GPT-5 Mini",
    agentAlias: "GPT",
    contextWindow: 256_000,
    supportsReasoning: true,
    defaultReasoning: "low",
    supportsPromptCache: true,
  },
  {
    id: "deepseek-chat",
    provider: "deepseek",
    transport: "pi-ai",
    displayName: "DeepSeek Chat",
    agentAlias: "DeepSeek",
    contextWindow: 128_000,
    supportsReasoning: false,
    defaultReasoning: "none",
    supportsPromptCache: true,
  },
];

describe("Contextual Researcher Resolution", () => {
  it("resolves Gemini parent and explicit Gemini Researcher to gemini-4-hydrogen-low with agy-native", () => {
    const fromGeminiParent = resolveResearcherTarget({
      detected: SAMPLE_MODELS,
      parentModel: SAMPLE_MODELS[0], // gemini-4-neon-medium
    });
    expect(fromGeminiParent?.model.id).toBe("gemini-4-hydrogen-low");
    expect(fromGeminiParent?.reasoning).toBe("low");
    expect(fromGeminiParent?.backend).toBe("agy-native");

    const fromExplicitMention = resolveResearcherTarget({
      detected: SAMPLE_MODELS,
      parentModel: SAMPLE_MODELS[6], // deepseek-chat
      requestedModel: "Gemini Researcher",
    });
    expect(fromExplicitMention?.model.id).toBe("gemini-4-hydrogen-low");
    expect(fromExplicitMention?.backend).toBe("agy-native");
  });

  it("resolves Claude and OpenAI parents to their fast native-search researcher models", () => {
    const claudeRes = resolveResearcherTarget({
      detected: SAMPLE_MODELS,
      parentModel: SAMPLE_MODELS[2], // claude-sonnet-4-5
    });
    expect(claudeRes?.model.id).toBe("claude-haiku-4-5");
    expect(claudeRes?.backend).toBe("pi-native-anthropic");

    const openaiRes = resolveResearcherTarget({
      detected: SAMPLE_MODELS,
      parentModel: SAMPLE_MODELS[4], // gpt-5
    });
    expect(openaiRes?.model.id).toBe("gpt-5-mini");
    expect(openaiRes?.backend).toBe("pi-native-openai");
  });

  it("falls back to donsetch backend for providers without native search", () => {
    const deepseekRes = resolveResearcherTarget({
      detected: SAMPLE_MODELS,
      parentModel: SAMPLE_MODELS[6], // deepseek-chat
    });
    expect(deepseekRes?.model.id).toBe("deepseek-chat");
    expect(deepseekRes?.backend).toBe("donsetch");
  });

  it("registers synthetic Researcher and Gemini Researcher models appropriately", () => {
    const regWithAgy = new ModelRegistry({ enableAgyProbe: false });
    regWithAgy.registerModels(SAMPLE_MODELS);
    const idsWithAgy = regWithAgy.list().map((m) => m.id);
    expect(idsWithAgy).toContain(GENERIC_RESEARCHER_ID);
    expect(idsWithAgy).toContain(GEMINI_RESEARCHER_ID);

    const regWithoutAgy = new ModelRegistry({ enableAgyProbe: false });
    regWithoutAgy.registerModels(SAMPLE_MODELS.filter((m) => m.transport !== "agy-acp"));
    const idsWithoutAgy = regWithoutAgy.list().map((m) => m.id);
    expect(idsWithoutAgy).toContain(GENERIC_RESEARCHER_ID);
    expect(idsWithoutAgy).not.toContain(GEMINI_RESEARCHER_ID);
  });

  it("converts HTML to readable Markdown-like text", () => {
    const md = htmlToReadableText(
      `<html><head><style>body{color:red}</style><script>alert(1)</script></head>
      <body><h1>TeaCode Docs</h1><p>Visit <a href="https://example.com">Example</a> now.</p><ul><li>Fast</li><li>Clean</li></ul></body></html>`,
    );
    expect(md).toContain("# TeaCode Docs");
    expect(md).toContain("[Example](https://example.com)");
    expect(md).toContain("- Fast");
    expect(md).not.toContain("alert(1)");
    expect(md).not.toContain("color:red");
  });
});

describe("Researcher role gating, tc web_search/web_fetch, and @Gemini Researcher", () => {
  let root: string;
  let store: SessionStore;
  let engine: SessionEngine;
  let server: DaemonRpcServer;
  let webServer: ReturnType<typeof Bun.serve>;
  let webServerUrl: string;
  let prevDonsetchBin: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "teacode-researcher-test-"));
    store = new SessionStore({
      chatRoot: join(root, "chat"),
      tmpRoot: join(root, "tmp"),
    });
    prevDonsetchBin = process.env.TEACODE_DONSETCH_BIN;

    webServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(
          "<html><body><h1>Hello Researcher</h1><p>Bun fetch fallback works.</p></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    webServerUrl = `http://127.0.0.1:${webServer.port}/docs`;
  });

  afterEach(async () => {
    if (prevDonsetchBin === undefined) {
      delete process.env.TEACODE_DONSETCH_BIN;
    } else {
      process.env.TEACODE_DONSETCH_BIN = prevDonsetchBin;
    }
    webServer.stop(true);
    await server?.stop();
    await engine?.shutdown();
    rmSync(root, { recursive: true, force: true });
  });

  it("allows web_search/web_fetch on both normal agents and delegated researcher subagents", async () => {
    // Create a mock donsetch executable
    const mockScript = join(root, process.platform === "win32" ? "mock-donsetch.cmd" : "mock-donsetch.sh");
    if (process.platform === "win32") {
      writeFileSync(
        mockScript,
        `@echo off\r\nif "%1"=="search" (\r\n  echo Mock search result for %2\r\n  exit /b 0\r\n)\r\nexit /b 1\r\n`,
        "utf8",
      );
    } else {
      writeFileSync(
        mockScript,
        `#!/usr/bin/env bash\nif [ "$1" = "search" ]; then\n  echo "Mock search result for $2"\n  exit 0\nfi\nexit 1\n`,
        { encoding: "utf8", mode: 0o755 },
      );
    }
    process.env.TEACODE_DONSETCH_BIN = mockScript;

    const seenRequests: StreamRequest[] = [];
    let parentStep = 0;
    let researcherStep = 0;

    const adapter: ModelProviderAdapter = {
      async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
        seenRequests.push(req);

        if (req.role === "researcher") {
          researcherStep++;
          if (researcherStep === 1) {
            // Researcher tests tc --help, tc web_search, tc web_fetch, and blocked recursive delegate
            yield {
              type: "tool_call_done",
              id: "r-call-1",
              name: "bash",
              arguments: {
                command: `tc --help && tc web_search "rust serp" && tc web_fetch "${webServerUrl}"`,
                yield: 15,
                title: "Run researcher web tools",
              },
            };
            yield { type: "done", stopReason: "toolUse" };
            return;
          }
          if (researcherStep === 2) {
            yield {
              type: "tool_call_done",
              id: "r-call-2",
              name: "bash",
              arguments: {
                command: `tc delegate --type researcher "nested"`,
                yield: 10,
                title: "Attempt recursive delegate",
              },
            };
            yield { type: "done", stopReason: "toolUse" };
            return;
          }
          yield { type: "text_delta", delta: "Research complete with sources." };
          yield { type: "done", stopReason: "stop" };
          return;
        }

        // Parent (non-researcher) agent
        parentStep++;
        if (parentStep === 1) {
          // Verify normal agent does NOT see web_search in --help and is rejected on tc web_search
          yield {
            type: "tool_call_done",
            id: "p-call-1",
            name: "bash",
            arguments: {
              command: `tc --help`,
              yield: 10,
              title: "Check normal tc help",
            },
          };
          yield { type: "done", stopReason: "toolUse" };
          return;
        }
        if (parentStep === 2) {
          yield {
            type: "tool_call_done",
            id: "p-call-2",
            name: "bash",
            arguments: {
              command: `tc web_search "parent query" && tc web_fetch "${webServerUrl}"`,
              yield: 10,
              title: "Parent web_search and web_fetch",
            },
          };
          yield { type: "done", stopReason: "toolUse" };
          return;
        }
        if (parentStep === 3) {
          yield {
            type: "tool_call_done",
            id: "p-call-3",
            name: "bash",
            arguments: {
              command: `tc delegate --type researcher "Find TeaCode docs"`,
              yield: 20,
              title: "Delegate to researcher",
            },
          };
          yield { type: "done", stopReason: "toolUse" };
          return;
        }

        yield { type: "text_delta", delta: "Parent done." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["*", adapter]]),
    });
    registry.registerModels(SAMPLE_MODELS);

    engine = new SessionEngine({ store, registry });
    server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0, hostname: "127.0.0.1" });
    server.start();

    const session = await engine.createSession({ cwd: root });
    // Start with DeepSeek so researcher resolves to donsetch backend
    await engine.sendMessage({
      sessionId: session.id,
      text: "@DeepSeek investigate",
      mentions: [{ agent: "DeepSeek", provider: "deepseek", model: "deepseek-chat" }],
    });

    // Check parent's tool results in log
    const parentLog = await store.readLog(session.id);
    const parentToolResults = parentLog.filter((e) => e.type === "tool_result");
    expect(parentToolResults.length).toBe(3);

    // 1. Normal agent's `tc --help` lists web_search / web_fetch
    expect(parentToolResults[0]!.content).toContain("web_search");
    expect(parentToolResults[0]!.content).toContain("web_fetch");

    // 2. Normal agent's `tc web_search` and `tc web_fetch` succeed directly
    expect(parentToolResults[1]!.isError).toBe(false);
    expect(parentToolResults[1]!.content).toContain("Mock search result for");
    expect(parentToolResults[1]!.content).toContain("# Hello Researcher");

    // 3. Delegated researcher succeeded and returned summary
    expect(parentToolResults[2]!.isError).toBe(false);
    expect(parentToolResults[2]!.content).toContain("Research complete with sources.");

    // Check researcher request properties
    const researcherReqs = seenRequests.filter((r) => r.role === "researcher");
    expect(researcherReqs.length).toBeGreaterThanOrEqual(2);
    expect(researcherReqs[0]!.systemPrompt).toBe(RESEARCHER_SYSTEM_PROMPT);
    expect(researcherReqs[0]!.researchBackend).toBe("donsetch");
    expect(researcherReqs[0]!.model.id).toBe("deepseek-chat");

    // Check researcher's subagent log for web_search + web_fetch output & blocked recursive delegate
    const detail = await engine.getSession(session.id);
    expect(detail?.subagents.length).toBe(1);
    const sub = detail!.subagents[0]!;
    expect(sub.role).toBe("researcher");

    const subLog = await store.readLog(session.id, sub.id);
    const subToolResults = subLog.filter((e) => e.type === "tool_result");
    expect(subToolResults[0]!.content).toContain("web_search");
    expect(subToolResults[0]!.content).toContain("Mock search result for");
    expect(subToolResults[0]!.content).toContain("# Hello Researcher");
    expect(subToolResults[0]!.content).toContain("Bun fetch fallback works.");

    // Recursive delegate blocked
    expect(subToolResults[1]!.isError).toBe(true);
    expect(subToolResults[1]!.content).toContain("cannot spawn nested subagents");
  });

  it("routes direct @Gemini Researcher mentions to gemini-4-hydrogen-low with agy-native role", async () => {
    const seenRequests: StreamRequest[] = [];
    const adapter: ModelProviderAdapter = {
      async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
        seenRequests.push(req);
        yield { type: "text_delta", delta: "Gemini research result." };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["*", adapter]]),
    });
    registry.registerModels(SAMPLE_MODELS);

    engine = new SessionEngine({ store, registry });
    server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0, hostname: "127.0.0.1" });
    server.start();

    const session = await engine.createSession({ cwd: root });
    await engine.sendMessage({
      sessionId: session.id,
      text: "@Gemini Researcher what is the latest Bun release?",
    });

    expect(seenRequests.length).toBe(1);
    expect(seenRequests[0]!.role).toBe("researcher");
    expect(seenRequests[0]!.model.id).toBe("gemini-4-hydrogen-low");
    expect(seenRequests[0]!.reasoning).toBe("low");
    expect(seenRequests[0]!.researchBackend).toBe("agy-native");
    expect(seenRequests[0]!.systemPrompt).toBe(RESEARCHER_SYSTEM_PROMPT);
  });
});
