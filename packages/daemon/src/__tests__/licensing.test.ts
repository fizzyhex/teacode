import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { MacroRegistry } from "../context/macros.ts";
import {
  AGY_STATIC_SYSTEM_PROMPT,
  LICENSING_SYSTEM_PROMPT,
  STATIC_SYSTEM_PROMPT,
} from "../context/system-prompt.ts";
import { NATIVE_AGENT_INSTRUCTIONS } from "../models/native/common.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { buildSyntheticLicensingModels, isLicensingModelRef, resolveLicensingTarget } from "../models/licensing.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionStore } from "../storage/session-store.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";

const CLAUDE_MODEL: ModelInfo = {
  id: "claude-sonnet-5-5",
  provider: "anthropic",
  transport: "pi-ai",
  displayName: "Claude Sonnet 5.5",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: true,
  defaultReasoning: "medium",
  supportsPromptCache: true,
};

const GEMINI_HYDROGEN_LOW: ModelInfo = {
  id: "gemini-4-hydrogen-low",
  provider: "agy",
  transport: "agy-acp",
  displayName: "Gemini 4 Hydrogen",
  agentAlias: "Gemini",
  contextWindow: 1_000_000,
  supportsReasoning: true,
  defaultReasoning: "low",
  supportsPromptCache: true,
};

const OPENAI_MODEL: ModelInfo = {
  id: "gpt-5-mini",
  provider: "openai",
  transport: "pi-ai",
  displayName: "GPT-5 Mini",
  agentAlias: "GPT",
  contextWindow: 400_000,
  supportsReasoning: true,
  defaultReasoning: "medium",
  supportsPromptCache: true,
};

class CapturingAdapter implements ModelProviderAdapter {
  readonly requests: StreamRequest[] = [];
  constructor(private readonly reply = "Determination: APPROVED.") {}

  async *stream(req: StreamRequest): AsyncGenerator<StreamChunk> {
    this.requests.push(req);
    yield { type: "text_delta", delta: this.reply };
    yield { type: "done", stopReason: "stop" };
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Licensing subagent & $licensing macro", () => {
  test("recognizes licensing model references", () => {
    expect(isLicensingModelRef("licensing")).toBe(true);
    expect(isLicensingModelRef("Licensing")).toBe(true);
    expect(isLicensingModelRef("licensing-agent")).toBe(true);
    expect(isLicensingModelRef("researcher")).toBe(false);
    expect(isLicensingModelRef("claude-sonnet")).toBe(false);
  });

  test("resolves default Licensing target to Gemini (low) over Claude parent, and honors saved pref", () => {
    const detected = [CLAUDE_MODEL, GEMINI_HYDROGEN_LOW, OPENAI_MODEL];

    const auto = resolveLicensingTarget({ detected, parentModel: CLAUDE_MODEL });
    expect(auto?.model.id).toBe("gemini-4-hydrogen-low");
    expect(auto?.reasoning).toBe("low");
    expect(auto?.role).toBe("licensing");

    const withPref = resolveLicensingTarget({
      detected,
      parentModel: CLAUDE_MODEL,
      pref: { provider: "openai", model: "gpt-5-mini", reasoning: "high" },
    });
    expect(withPref?.model.id).toBe("gpt-5-mini");
    expect(withPref?.reasoning).toBe("high");

    const explicitOverride = resolveLicensingTarget({
      detected,
      parentModel: CLAUDE_MODEL,
      pref: { provider: "openai", model: "gpt-5-mini", reasoning: "high" },
      requestedModel: "claude-sonnet-5-5",
      requestedEffort: "medium",
    });
    expect(explicitOverride?.model.id).toBe("claude-sonnet-5-5");
    expect(explicitOverride?.reasoning).toBe("medium");
  });

  test("synthetic Licensing model reflects saved preference", () => {
    const detected = [CLAUDE_MODEL, GEMINI_HYDROGEN_LOW, OPENAI_MODEL];
    const autoSynth = buildSyntheticLicensingModels(detected, null);
    expect(autoSynth).toHaveLength(1);
    expect(autoSynth[0]!.agentAlias).toBe("Licensing");
    expect(autoSynth[0]!.role).toBe("licensing");
    expect(autoSynth[0]!.description).toContain("Gemini 4 Hydrogen");
    expect(autoSynth[0]!.description).toContain("low");

    const customSynth = buildSyntheticLicensingModels(detected, {
      provider: "openai",
      model: "gpt-5-mini",
      reasoning: "high",
    });
    expect(customSynth[0]!.description).toContain("GPT-5 Mini");
    expect(customSynth[0]!.description).toContain("high");
  });

  test("$licensing macro strips token cleanly and injects on every turn", async () => {
    const reg = new MacroRegistry();
    const prompt = "Create an SVG of the Acme Corp mascot. $licensing";
    expect(reg.extractMacros(prompt).map((m) => m.id)).toEqual(["licensing"]);
    expect(reg.stripMacroPrefixes(prompt)).toBe("Create an SVG of the Acme Corp mascot.");

    // Always injects even if already in alreadyInjected set
    const res1 = await reg.resolveNotes(prompt, new Set(), { sessionId: "s1" });
    expect(res1.notes).toHaveLength(1);
    expect(res1.notes[0]).toContain("When to spawn:");
    expect(res1.notes[0]).toContain("How to spawn:");
    expect(res1.notes[0]).toContain("tc delegate --type licensing");
    expect(res1.newlyInjectedIds).toEqual([]);

    const res2 = await reg.resolveNotes(prompt, new Set(["licensing"]), { sessionId: "s1" });
    expect(res2.notes).toHaveLength(1);
  });

  test("static system prompts omit licensing usage advice to avoid context bloat", () => {
    expect(STATIC_SYSTEM_PROMPT.toLowerCase()).not.toContain("licensing");
    expect(AGY_STATIC_SYSTEM_PROMPT.toLowerCase()).not.toContain("licensing");
    expect(NATIVE_AGENT_INSTRUCTIONS.toLowerCase()).not.toContain("licensing");
  });

  test("settings.ts persists and resets licensing preference", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teacode-lic-settings-"));
    tempDirs.push(dir);

    expect(readSettings(dir).licensing).toBeNull();

    const saved = writeSettings(dir, {
      licensing: { provider: "openai", model: "gpt-5-mini", reasoning: "medium" },
    });
    expect(saved.licensing).toEqual({
      provider: "openai",
      model: "gpt-5-mini",
      reasoning: "medium",
    });
    expect(readSettings(dir).licensing).toEqual(saved.licensing);

    const cleared = writeSettings(dir, { licensing: null });
    expect(cleared.licensing).toBeNull();
  });

  test("delegateSubagent --type licensing uses LICENSING_SYSTEM_PROMPT, read-only tool, and blocks nested delegation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teacode-lic-engine-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "LICENSE"), "Proprietary Rights Holder License\n", "utf8");

    const store = new SessionStore({
      chatRoot: join(dir, "chat"),
      tmpRoot: join(dir, "tmp"),
    });
    const claudeAdapter = new CapturingAdapter("implemented");
    const openaiAdapter = new CapturingAdapter("Determination: APPROVED. Proceed faithfully.");
    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([
        ["anthropic", claudeAdapter],
        ["openai", openaiAdapter],
      ]),
    });
    registry.registerModels([CLAUDE_MODEL, OPENAI_MODEL]);
    registry.setLicensingPref({ provider: "openai", model: "gpt-5-mini", reasoning: "low" });

    const engine = new SessionEngine({ store, registry });
    const session = await engine.createSession({ title: "Acme Corp Mascot", cwd: dir });

    const res = await engine.delegateSubagent({
      sessionId: session.id,
      type: "licensing",
      prompt: "Clear creating an SVG of the Acme Corp mascot.",
    });
    expect(res.isError).toBeUndefined();
    expect(res.content).toContain("APPROVED");
    expect(openaiAdapter.requests).toHaveLength(1);
    const req = openaiAdapter.requests[0]!;
    expect(req.role).toBe("licensing");
    expect(req.systemPrompt).toBe(LICENSING_SYSTEM_PROMPT);
    expect(req.reasoning).toBe("low");
    // Pure text + read-only: only read_file tool, no bash!
    expect(req.tools.map((t) => t.name)).toEqual(["read_file"]);

    // Nested delegation from licensing subagent is blocked
    const nested = await engine.delegateSubagent({
      sessionId: session.id,
      subagentId: res.subagentId,
      prompt: "spawn another",
    });
    expect(nested.isError).toBe(true);
    expect(nested.content).toContain("licensing subagents cannot spawn nested subagents");
  });
});
