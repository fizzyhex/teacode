import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { MacroRegistry } from "../context/macros.ts";
import { SessionStore } from "../storage/session-store.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";

class MockAdapter implements ModelProviderAdapter {
  readonly capturedRequests: StreamRequest[] = [];

  async *stream(req: StreamRequest): AsyncGenerator<StreamChunk> {
    this.capturedRequests.push(req);
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

const MOCK_MODEL: ModelInfo = {
  id: "mock/model",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Mock Model",
  agentAlias: "Mock",
  contextWindow: 128_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: true,
};

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Macros & Tuneables", () => {
  test("extracts recognized macros, supports aliases, and preserves non-macro $ tokens", () => {
    const reg = new MacroRegistry();
    const text = "Create an animated SVG of embery fire, with interesting $tuneables. Cost $50, not $HOME or foo$tuneable.";
    const extracted = reg.extractMacros(text);
    expect(extracted.map((m) => m.id)).toEqual(["tuneables"]);

    const stripped = reg.stripMacroPrefixes(text);
    expect(stripped).toBe(
      "Create an animated SVG of embery fire, with interesting tuneables. Cost $50, not $HOME or foo$tuneable.",
    );

    expect(reg.extractMacros("Add a $tuneable for opacity").map((m) => m.id)).toEqual(["tuneables"]);
  });

  test("resolves AGY vs pi-ai script path examples for $tuneables", async () => {
    const reg = new MacroRegistry();
    const piRes = await reg.resolveNotes("with $tuneables", new Set(), {
      sessionId: "s1",
      transport: "pi-ai",
    });
    expect(piRes.newlyInjectedIds).toEqual(["tuneables"]);
    expect(piRes.notes[0]).toContain("./scripts/dev.sh");
    expect(piRes.notes[0]).toContain("Prefer realtime (script-backed) tuneables");

    const agyRes = await reg.resolveNotes("with $tuneables", new Set(), {
      sessionId: "s1",
      transport: "agy-acp",
    });
    expect(agyRes.notes[0]).toContain("file:///path/to/scripts/dev.sh");
  });

  test("injects $tuneables once per compaction boundary and re-injects after compaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teacode-macros-"));
    tempDirs.push(dir);
    const store = new SessionStore({
      chatRoot: join(dir, "chat"),
      tmpRoot: join(dir, "tmp"),
    });
    const adapter = new MockAdapter();
    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    registry.registerModels([MOCK_MODEL]);
    const engine = new SessionEngine({ store, registry });

    const session = await engine.createSession({ title: "Fire SVG" });

    // 1st mention: injects tuneables note, strips $ in agentText, keeps $tuneables in user text
    await engine.sendMessage({
      sessionId: session.id,
      text: "Create an animated SVG of embery fire, with interesting $tuneables.",
    });
    const req1 = adapter.capturedRequests[0]!;
    const msg1 = req1.messages[0]!;
    expect(msg1.role).toBe("user");
    const content1 = msg1.role === "user" ? msg1.content : "";
    expect(content1).toContain("with interesting tuneables.");
    expect(content1).not.toContain("$tuneables");
    expect(content1).toContain("Prefer realtime (script-backed) tuneables");

    // Verify user-facing log text still contains $tuneables
    const logAfter1 = await store.readLog(session.id);
    const userEntry1 = logAfter1.find((e) => e.type === "user");
    expect(userEntry1?.type === "user" ? userEntry1.text : "").toContain("$tuneables");
    expect(userEntry1?.type === "user" ? userEntry1.injectedMacros : []).toEqual(["tuneables"]);

    // 2nd mention before compaction: does NOT repeat tuneables instructions
    await engine.sendMessage({
      sessionId: session.id,
      text: "Add one more $tuneable for wind speed.",
    });
    const req2 = adapter.capturedRequests[1]!;
    const msg2 = req2.messages[req2.messages.length - 1]!;
    const content2 = msg2.role === "user" ? msg2.content : "";
    expect(content2).toContain("Add one more tuneable for wind speed.");
    expect(content2).not.toContain("Prefer realtime (script-backed) tuneables");

    // Append compaction boundary
    await store.appendLog(session.id, {
      type: "compaction",
      summary: "Created animated fire SVG.",
      compactedUpToId: logAfter1[logAfter1.length - 1]!.id,
      compactedCount: logAfter1.length,
    });

    // 3rd mention after compaction: re-injects tuneables instructions
    await engine.sendMessage({
      sessionId: session.id,
      text: "Now add spark $tuneables.",
    });
    const req3 = adapter.capturedRequests[2]!;
    const msg3 = req3.messages[req3.messages.length - 1]!;
    const content3 = msg3.role === "user" ? msg3.content : "";
    expect(content3).toContain("Now add spark tuneables.");
    expect(content3).toContain("Prefer realtime (script-backed) tuneables");
  });
});
