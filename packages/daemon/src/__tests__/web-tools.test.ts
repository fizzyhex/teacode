import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeWebSearch, formatSearxngResults, resolveSearxngUrl } from "../tools/web-tools.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";

describe("web-tools SearXNG backend & settings", () => {
  let prevSearxng: string | undefined;
  let prevDonsetch: string | undefined;
  let server: ReturnType<typeof Bun.serve> | null = null;

  beforeEach(() => {
    prevSearxng = process.env.TEACODE_SEARXNG_URL;
    prevDonsetch = process.env.TEACODE_DONSETCH_BIN;
    delete process.env.TEACODE_SEARXNG_URL;
    delete process.env.TEACODE_DONSETCH_BIN;
  });

  afterEach(() => {
    if (prevSearxng === undefined) delete process.env.TEACODE_SEARXNG_URL;
    else process.env.TEACODE_SEARXNG_URL = prevSearxng;
    if (prevDonsetch === undefined) delete process.env.TEACODE_DONSETCH_BIN;
    else process.env.TEACODE_DONSETCH_BIN = prevDonsetch;
    server?.stop(true);
    server = null;
  });

  it("validates and normalizes SearXNG URLs", () => {
    expect(resolveSearxngUrl("http://127.0.0.1:8888/")).toBe("http://127.0.0.1:8888");
    expect(resolveSearxngUrl("https://search.example.com///")).toBe("https://search.example.com");
    expect(resolveSearxngUrl("ftp://invalid.local")).toBeNull();
    expect(resolveSearxngUrl("not a url")).toBeNull();

    process.env.TEACODE_SEARXNG_URL = "http://127.0.0.1:9999/";
    expect(resolveSearxngUrl()).toBe("http://127.0.0.1:9999");
  });

  it("formats SearXNG answers, infoboxes, and deduplicated results", () => {
    const out = formatSearxngResults(
      {
        answers: ["42"],
        infoboxes: [
          {
            infobox: "Otto Torquay",
            content: "Waterfront restaurant and bar in Torquay.",
            urls: [{ title: "Official", url: "https://ottotorquay.co.uk/" }],
          },
        ],
        results: [
          { title: "Otto", url: "https://ottotorquay.co.uk/", content: "Great pizza.", publishedDate: "2026-12-01T00:00:00" },
          { title: "Duplicate Otto", url: "https://ottotorquay.co.uk/", content: "Should be skipped." },
          { title: "Second", url: "https://example.com/2", content: "Second snippet." },
        ],
      },
      2,
    );

    expect(out).toContain("Direct answer: 42");
    expect(out).toContain("Summary: Otto Torquay");
    expect(out).toContain("1. Otto");
    expect(out).toContain("URL: https://ottotorquay.co.uk/");
    expect(out).toContain("Date: 2026-12-01");
    expect(out).toContain("2. Second");
    expect(out).not.toContain("Duplicate Otto");
  });

  it("queries a SearXNG JSON endpoint and respects --limit", async () => {
    let seenUrl = "";
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seenUrl = req.url;
        return Response.json({
          results: [
            { title: "Result A", url: "https://a.example/", content: "Snippet A" },
            { title: "Result B", url: "https://b.example/", content: "Snippet B" },
            { title: "Result C", url: "https://c.example/", content: "Snippet C" },
          ],
        });
      },
    });

    const res = await executeWebSearch({
      query: "torquay marina",
      limit: 2,
      searxngUrl: `http://127.0.0.1:${server.port}`,
    });

    expect(res.backend).toBe("searxng");
    expect(seenUrl).toContain("/search?q=torquay+marina&format=json");
    expect(res.output).toContain("1. Result A");
    expect(res.output).toContain("2. Result B");
    expect(res.output).not.toContain("Result C");
  });

  it("persists webSearch.searxngUrl in DaemonSettings", () => {
    const dir = mkdtempSync(join(tmpdir(), "teacode-settings-ws-"));
    try {
      expect(readSettings(dir).webSearch).toBeUndefined();
      writeSettings(dir, { webSearch: { searxngUrl: "http://127.0.0.1:8888/" } });
      expect(readSettings(dir).webSearch).toEqual({ searxngUrl: "http://127.0.0.1:8888" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
