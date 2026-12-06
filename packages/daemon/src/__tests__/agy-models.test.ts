import { describe, expect, it } from "bun:test";
import { collapseAgyModels, resolveClosestReasoningLevel } from "../models/agy-acp.ts";

describe("collapseAgyModels", () => {
  it("collapses reasoning-suffixed variants into unified models and preserves standalone models", () => {
    const raw = [
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
      { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
      { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
      { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
      { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    ];

    const { models, variantMap, vendorToBase } = collapseAgyModels(raw);

    expect(models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-pro-orchestrator-neon",
      "claude-sonnet-5-5",
    ]);

    const neon = models.find((m) => m.id === "gemini-4-neon")!;
    expect(neon.displayName).toBe("Gemini 4 Neon");
    expect(neon.supportsReasoning).toBe(true);
    expect(neon.defaultReasoning).toBe("medium");
    expect(neon.supportedReasoningLevels).toEqual(["low", "medium", "high", "xhigh"]);

    const sonnet = models.find((m) => m.id === "claude-sonnet-5-5")!;
    expect(sonnet.displayName).toBe("Claude Sonnet 5.5");
    expect(sonnet.agentAlias).toBe("Claude");
    expect(sonnet.supportsReasoning).toBe(true);
    expect(sonnet.defaultReasoning).toBe("medium");
    expect(sonnet.supportedReasoningLevels).toEqual(["low", "medium", "high"]);

    const orch = models.find((m) => m.id === "gemini-pro-orchestrator-neon")!;
    expect(orch.displayName).toBe("Orchestrator (Neon)");
    expect(orch.supportsReasoning).toBe(false);
    expect(orch.defaultReasoning).toBe("none");
    expect(orch.supportedReasoningLevels).toEqual([]);

    expect(variantMap.get("claude-sonnet-5-5")?.get("low")).toBe("claude-sonnet-5-5-low");
    expect(variantMap.get("claude-sonnet-5-5")?.get("high")).toBe("claude-sonnet-5-5-high");
    expect(vendorToBase.get("claude-sonnet-5-5-low")).toEqual({
      baseId: "claude-sonnet-5-5",
      level: "low",
    });
  });

  it("keeps a single reasoning-suffixed model standalone without a reasoning picker", () => {
    const { models, variantMap } = collapseAgyModels([
      { modelId: "solo-model-low", name: "Solo Model (Low)" },
    ]);
    expect(models).toHaveLength(1);
    expect(models[0]!.id).toBe("solo-model-low");
    expect(models[0]!.supportsReasoning).toBe(false);
    expect(variantMap.size).toBe(0);
  });

  it("resolves closest reasoning level when requested level is unavailable", () => {
    expect(resolveClosestReasoningLevel(["low", "medium", "high"], "xhigh")).toBe("high");
    expect(resolveClosestReasoningLevel(["low", "medium", "high"], "none")).toBe("low");
    expect(resolveClosestReasoningLevel(["low", "high"], "high")).toBe("high");
  });
});
