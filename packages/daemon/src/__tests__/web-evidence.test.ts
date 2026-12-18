import { describe, expect, it } from "bun:test";
import { WebEvidenceStore } from "../tools/web-evidence.ts";

describe("WebEvidenceStore", () => {
  it("assigns stable short ref IDs and resolves them", () => {
    const store = new WebEvidenceStore();
    const r1 = store.registerUrl("s1", "https://ottotorquay.co.uk/");
    const r2 = store.registerUrl("s1", "https://ottotorquay.co.uk/about/");
    const r1Again = store.registerUrl("s1", "https://ottotorquay.co.uk");

    expect(r1).toBe("w1");
    expect(r2).toBe("w2");
    expect(r1Again).toBe("w1");
    expect(store.resolveRef("s1", "w2")).toBe("https://ottotorquay.co.uk/about/");
    expect(store.resolveRef("s1", "[W1]")).toBe("https://ottotorquay.co.uk/");
    expect(store.resolveRef("s1", "w99")).toBeNull();
  });

  it("caches searches and pages within TTL and re-applies focus on cached pages", () => {
    const store = new WebEvidenceStore({ ttlMs: 60_000 });
    const t0 = 1_000_000;

    store.putSearch("s1", "Otto Torquay", 8, "[w1] Otto\nURL: https://ottotorquay.co.uk/", "searxng", t0);
    const sHit = store.getCachedSearch("s1", "  otto   torquay ", 8, t0 + 10_000);
    expect(sHit).not.toBeNull();
    expect(sHit!.output).toContain("[cached <1m ago]");
    expect(store.getCachedSearch("s1", "otto torquay", 8, t0 + 70_000)).toBeNull();

    const longMd = `# Otto\n\n## History\n${"Some history text. ".repeat(150)}\n\n## Sunday Hours\nOpen Sunday 9am to 8pm.`;
    store.putPage("s1", "https://ottotorquay.co.uk/", "https://ottotorquay.co.uk/", longMd, "fetch", t0);
    const pHit = store.getCachedPage("s1", "https://ottotorquay.co.uk", { focus: "Sunday hours", maxChars: 1500 }, t0 + 5_000);
    expect(pHit).not.toBeNull();
    expect(pHit!.output).toContain("Open Sunday 9am to 8pm.");
  });

  it("flags unseen deep URLs while allowing seen URLs and seen origins", () => {
    const store = new WebEvidenceStore();
    store.registerUrl("s1", "https://ottotorquay.co.uk/about/");
    store.recordToolOutputUrls("s1", "See https://www.tamarcrossings.org.uk/prices/tamar-bridge-tolls/");

    const unseen = store.findUnseenUrls(
      "s1",
      "Check https://ottotorquay.co.uk/about/ and https://ottotorquay.co.uk/ and https://ottotorquay.co.uk/fake-menu-2026",
    );
    expect(unseen).toEqual(["https://ottotorquay.co.uk/fake-menu-2026"]);
  });
});
