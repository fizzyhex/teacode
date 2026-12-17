import { describe, expect, test } from "bun:test";
import { checkEndpointName, endpointEntries, endpointKey, renameEndpoint, withoutEndpoint } from "../src/lib/endpoints.ts";
import type { OpenAICompatEndpointInfo } from "../src/lib/protocol.ts";

const LIST: OpenAICompatEndpointInfo[] = [
  { id: "strata", name: "Strata", baseUrl: "http://127.0.0.1:8080/v1", hasApiKey: true },
  { id: "lab-box", name: "Lab box", baseUrl: "http://10.0.0.2:8000/v1", hasApiKey: false },
];

describe("endpoints: the name is a label, the id stays", () => {
  test("saving sends ids, never keys, so each saved endpoint keeps its key and autostart", () => {
    expect(endpointEntries(LIST)).toEqual([
      { id: "strata", name: "Strata", baseUrl: "http://127.0.0.1:8080/v1" },
      { id: "lab-box", name: "Lab box", baseUrl: "http://10.0.0.2:8000/v1" },
    ]);
  });

  test("renaming changes the name only; removing goes by id", () => {
    const renamed = renameEndpoint(LIST, "strata", "Strata (GPU box)");
    expect(renamed.map((e) => [e.id, e.name])).toEqual([
      ["strata", "Strata (GPU box)"],
      ["lab-box", "Lab box"],
    ]);
    expect(endpointEntries(renamed)[0]).toEqual({ id: "strata", name: "Strata (GPU box)", baseUrl: "http://127.0.0.1:8080/v1" });
    expect(withoutEndpoint(LIST, "lab-box").map((e) => e.id)).toEqual(["strata"]);
  });

  test("an older daemon's endpoints (no id) go by their name", () => {
    const old = [{ name: "strata", baseUrl: "http://127.0.0.1:8080/v1", hasApiKey: false }] as unknown as OpenAICompatEndpointInfo[];
    expect(endpointKey(old[0]!)).toBe("strata");
    expect(endpointEntries(old)).toEqual([{ name: "strata", baseUrl: "http://127.0.0.1:8080/v1" }]);
  });

  test("names: any trimmed text up to 40 characters", () => {
    expect(checkEndpointName("  My GPU box (vLLM)  ")).toEqual({ name: "My GPU box (vLLM)" });
    expect(checkEndpointName("   ")).toEqual({ error: "Enter a name." });
    expect(checkEndpointName("x".repeat(41))).toHaveProperty("error");
    expect(checkEndpointName("a\tb")).toHaveProperty("error");
  });
});

describe("a server's own name for its models' source", () => {
  test("the model list's providerLabel wins; otherwise the catalog or the id", async () => {
    const { providerLabel, setProviderLabelSource } = await import("../src/lib/providers.ts");
    setProviderLabelSource(() => [
      { provider: "strata", providerLabel: "Strata (GPU box)" },
      { provider: "remote:dev-coi:lab-box", providerLabel: "Lab box" },
    ]);
    expect(providerLabel("strata")).toBe("Strata (GPU box)");
    expect(providerLabel("remote:dev-coi:lab-box")).toBe("Lab box");
    expect(providerLabel("openai")).toBe("OpenAI");
    setProviderLabelSource(() => []);
    expect(providerLabel("strata")).toBe("Strata");
  });
});
