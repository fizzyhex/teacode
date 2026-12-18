import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComponentType } from "discord-api-types/v10";
import {
  OpenverseClient,
  buildOpenverseSearchUrl,
  normalizeMagicQuery,
  selectBestImage,
  type OpenverseImageResult,
} from "../magic-images/openverse.ts";
import {
  findMagicImages,
  formatCreditLine,
  magicImagesFailureNote,
  resolveMagicImages,
} from "../magic-images/resolver.ts";
import { mergeMagicImages, readSettings, settingsInfo, writeSettings } from "../storage/settings.ts";
import {
  MAGIC_IMAGES_PROMPT_LINE,
  STATIC_SYSTEM_PROMPT,
  systemPromptFor,
} from "../context/system-prompt.ts";
import { nativeAgentInstructions } from "../context/model-behavior.ts";
import { renderMarkdown } from "../discord/render/markdown-v2.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

describe("magic-images parser & credit formatting", () => {
  test("parses magic links with spaces, empty alt, and ignores code blocks and inline code", () => {
    const md = [
      "Here is a bird:",
      "![Red kite circling over a field](✨red kite flying)",
      "",
      "Inline example: `![ignored](✨not a real image)`",
      "",
      "```md",
      "![also ignored](✨fenced image)",
      "```",
      "",
      "![](✨kynance cove cornwall)",
    ].join("\n");

    const found = findMagicImages(md);
    expect(found).toHaveLength(2);
    expect(found[0]!.alt).toBe("Red kite circling over a field");
    expect(found[0]!.query).toBe("red kite flying");
    expect(found[1]!.alt).toBe("");
    expect(found[1]!.query).toBe("kynance cove cornwall");
  });

  test("formats compact credit lines with title linked to source", () => {
    const ccBy: OpenverseImageResult = {
      url: "https://example.com/kite.jpg",
      title: "Red Kite - Milvus milvus",
      creator: "Alan Saunders",
      license: "by",
      license_version: "2.0",
      foreign_landing_url: "https://flickr.com/photos/123",
    };
    expect(formatCreditLine(ccBy)).toBe(
      '<sub>["Red Kite - Milvus milvus"](https://flickr.com/photos/123) by Alan Saunders</sub>',
    );

    const cc0Titled: OpenverseImageResult = {
      url: "https://example.com/cove.jpg",
      title: "Kynance Cove",
      creator: "Someone",
      license: "cc0",
      license_version: "1.0",
      foreign_landing_url: "https://commons.wikimedia.org/wiki/File:Kynance.jpg",
    };
    expect(formatCreditLine(cc0Titled)).toBe(
      '<sub>["Kynance Cove"](https://commons.wikimedia.org/wiki/File:Kynance.jpg) by Someone</sub>',
    );

    const pdmNoTitle: OpenverseImageResult = {
      url: "https://example.com/old.jpg",
      license: "pdm",
    };
    expect(formatCreditLine(pdmNoTitle)).toBe("<sub>Public domain</sub>");
  });
});

describe("Openverse query params, filtering, rate limits, auth & 30-day cache", () => {
  test("builds licence and mature query params accurately", () => {
    const uAnySafe = new URL(buildOpenverseSearchUrl("red kite", { licence: "any", hideSensitive: true }));
    expect(uAnySafe.searchParams.get("q")).toBe("red kite");
    expect(uAnySafe.searchParams.get("mature")).toBe("false");
    expect(uAnySafe.searchParams.get("filter_dead")).toBe("true");
    expect(uAnySafe.searchParams.get("size")).toBe("large,medium");
    expect(uAnySafe.searchParams.get("license_type")).toBeNull();
    expect(uAnySafe.searchParams.get("license")).toBeNull();

    const uCommMature = new URL(buildOpenverseSearchUrl("red kite", { licence: "commercial", hideSensitive: false }));
    expect(uCommMature.searchParams.get("mature")).toBe("true");
    expect(uCommMature.searchParams.get("license_type")).toBe("commercial");

    const uCc0 = new URL(buildOpenverseSearchUrl("red kite", { licence: "cc0", hideSensitive: true }));
    expect(uCc0.searchParams.get("mature")).toBe("false");
    expect(uCc0.searchParams.get("license")).toBe("cc0,pdm");
  });

  test("filters out narrow images (<640px) and extreme strips", () => {
    const picked = selectBestImage([
      { url: "https://ex.com/small.jpg", width: 400, height: 300 },
      { url: "https://ex.com/banner.jpg", width: 2000, height: 200 }, // 10:1 strip
      { url: "https://ex.com/good.jpg", width: 1200, height: 800 },
    ]);
    expect(picked?.url).toBe("https://ex.com/good.jpg");
  });

  test("prefers candidates whose title and tags overlap all search words (Red Kite beats Black Kite)", () => {
    const picked = selectBestImage(
      [
        {
          url: "https://ex.com/black-kite.jpg",
          title: "Black Kite",
          tags: [{ name: "kite" }, { name: "bird" }],
          width: 1200,
          height: 800,
        },
        {
          url: "https://ex.com/red-kite-perched.jpg",
          title: "Red Kite",
          tags: [{ name: "red kite" }, { name: "perched" }],
          width: 1200,
          height: 800,
        },
        {
          url: "https://ex.com/red-kite-flying.jpg",
          title: "Red Kite flying over hills",
          tags: [{ name: "red kite" }, { name: "flying" }],
          width: 1200,
          height: 800,
        },
      ],
      "red kite flying",
    );
    expect(picked?.url).toBe("https://ex.com/red-kite-flying.jpg");
  });

  test("caches normalized queries for 30 days and skips repeat API calls", async () => {
    const home = makeTempDir("tc-magic-cache-");
    let searchCalls = 0;
    let fakeNow = 1_700_000_000_000;

    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/images/?")) {
        searchCalls++;
        return new Response(
          JSON.stringify({
            results: [
              {
                url: "https://img.example/kite.png",
                thumbnail: "https://api.openverse.org/v1/images/1/thumb/",
                title: "Red Kite",
                creator: "J. Smith",
                license: "by",
                license_version: "2.0",
                foreign_landing_url: "https://flickr.com/photos/kite",
                width: 1200,
                height: 800,
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-available-anon_search": "9",
            },
          },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new OpenverseClient({ home, fetchImpl: fakeFetch, now: () => fakeNow });
    expect(normalizeMagicQuery("  Flying   Red  Kite ")).toBe("flying kite red");

    const r1 = await client.searchImage("Red Kite flying");
    expect(r1.ok).toBe(true);
    expect(r1.fromCache).toBe(false);
    expect(searchCalls).toBe(1);

    // Different word order / casing hits the 30-day cache
    const r2 = await client.searchImage("flying red kite");
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(true);
    expect(searchCalls).toBe(1);

    // After 31 days, cache expires and queries API again
    fakeNow += 31 * 24 * 60 * 60 * 1000;
    const r3 = await client.searchImage("flying red kite");
    expect(r3.ok).toBe(true);
    expect(r3.fromCache).toBe(false);
    expect(searchCalls).toBe(2);
  });

  test("handles rate-limit exhaustion headers without hammering 429s", async () => {
    const home = makeTempDir("tc-magic-rl-");
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-available-anon_search": "0",
        },
      });
    }) as unknown as typeof fetch;

    const client = new OpenverseClient({ home, fetchImpl: fakeFetch });
    const first = await client.searchImage("hornet");
    expect(first.ok).toBe(false);
    expect(calls).toBe(1);
    expect(client.isRateLimited()).toBe(true);

    // Second search is skipped immediately without making a network call
    const second = await client.searchImage("wasp");
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("rate_limited");
    expect(calls).toBe(1);
  });

  describe("a backoff belongs to the credentials it was earned under", () => {
    const keyOf = (home: string, clientId: string, clientSecret = "sec") =>
      writeSettings(home, { magicImages: { enabled: true, clientId, clientSecret, licence: "any", hideSensitive: true } });
    /** Openverse as seen by the client: a token for any key; searches answered by `search`. */
    function openverse(search: (keyed: boolean) => Response) {
      const seen: { keyed: boolean }[] = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/auth_tokens/token/")) {
          const id = new URLSearchParams(String(init?.body)).get("client_id");
          return new Response(JSON.stringify({ access_token: `tok-${id}`, expires_in: 3600 }), { status: 200 });
        }
        const keyed = Boolean((init?.headers as Record<string, string> | undefined)?.Authorization);
        seen.push({ keyed });
        return search(keyed);
      }) as unknown as typeof fetch;
      return { fetchImpl, seen };
    }
    const limited = () => new Response("{}", { status: 429, headers: { "retry-after": "3600" } });
    const empty = (headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json", ...headers } });

    test("an anonymous 429, then a key added: the next search is tried, with the key", async () => {
      const home = makeTempDir("tc-magic-rl-anon-");
      let anonLimited = true;
      const { fetchImpl, seen } = openverse((keyed) => (!keyed && anonLimited ? limited() : empty()));
      const client = new OpenverseClient({ home, fetchImpl });
      expect((await client.searchImage("hornet")).ok).toBe(false);
      expect(seen).toHaveLength(1);
      // Still anonymous: held.
      const held = await client.searchImage("wasp");
      if (!held.ok) expect(held.reason).toBe("rate_limited");
      expect(seen).toHaveLength(1);
      // A key added (by hand, here): tried at once.
      keyOf(home, "cid-1");
      const tried = await client.searchImage("wasp");
      expect(seen).toEqual([{ keyed: false }, { keyed: true }]);
      if (!tried.ok) expect(tried.reason).toBe("no_results");
      anonLimited = false;
    });

    test("a keyed 429 holds that key; a changed key is tried", async () => {
      const home = makeTempDir("tc-magic-rl-key-");
      keyOf(home, "cid-1");
      const { fetchImpl, seen } = openverse(() => limited());
      const client = new OpenverseClient({ home, fetchImpl });
      await client.searchImage("hornet");
      expect(seen).toHaveLength(1);
      const held = await client.searchImage("wasp");
      if (!held.ok) expect(held.reason).toBe("rate_limited");
      expect(seen).toHaveLength(1);
      expect(client.isRateLimited()).toBe(true);
      keyOf(home, "cid-2");
      expect(client.isRateLimited()).toBe(false);
      await client.searchImage("wasp");
      expect(seen).toHaveLength(2);
    });

    test("an empty anonymous bucket in a keyed search's answer doesn't hold the key", async () => {
      const home = makeTempDir("tc-magic-rl-mixed-");
      keyOf(home, "cid-1");
      const { fetchImpl, seen } = openverse(() =>
        empty({ "x-ratelimit-available-anon_search": "0", "x-ratelimit-available-oauth2_client_credentials_burst": "5" }),
      );
      const client = new OpenverseClient({ home, fetchImpl });
      const first = await client.searchImage("hornet");
      if (!first.ok) expect(first.reason).toBe("no_results");
      expect(client.isRateLimited()).toBe(false);
      await client.searchImage("wasp");
      expect(seen).toHaveLength(2);
    });
  });

  test("exchanges client credentials for bearer token and marks verified from auth headers", async () => {
    const home = makeTempDir("tc-magic-auth-");
    writeSettings(home, {
      magicImages: {
        enabled: true,
        clientId: "cid-123",
        clientSecret: "sec-456",
        verified: false,
        licence: "any",
        hideSensitive: true,
      },
    });

    let tokenCalls = 0;
    let sawBearer = "";
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/auth_tokens/token/")) {
        tokenCalls++;
        return new Response(JSON.stringify({ access_token: "tok-abc", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/images/")) {
        const hdrs = new Headers(init?.headers);
        sawBearer = hdrs.get("authorization") ?? "";
        return new Response(
          JSON.stringify({
            results: [
              {
                url: "https://img.example/ok.png",
                width: 1000,
                height: 700,
                license: "cc0",
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-available-search": "99",
            },
          },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new OpenverseClient({ home, fetchImpl: fakeFetch });
    const res = await client.searchImage("kynance cove");
    expect(res.ok).toBe(true);
    expect(tokenCalls).toBe(1);
    expect(sawBearer).toBe("Bearer tok-abc");
    expect(readSettings(home).magicImages?.verified).toBe(true);
  });
});

describe("magic-images rewrite, download, thumbnail fallback & italic-free failure path", () => {
  test("downloads into ~/.chat/<id>/magic/, rewrites link + credit, and falls back to thumbnail for >1600px", async () => {
    const home = makeTempDir("tc-magic-resolve-");
    const chatDir = makeTempDir("tc-magic-chat-");
    const downloadedUrls: string[] = [];

    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/images/?")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                url: "https://img.example/huge-4000px.png",
                thumbnail: "https://api.openverse.org/v1/images/99/thumb/",
                title: "Red Kite",
                creator: "J. Smith",
                license: "by",
                license_version: "2.0",
                foreign_landing_url: "https://flickr.com/photos/99",
                width: 4200,
                height: 2800,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      downloadedUrls.push(url);
      return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
    }) as typeof fetch;

    const client = new OpenverseClient({ home, fetchImpl: fakeFetch });
    const md = "Look at this bird:\n\n![Red kite circling](✨red kite flying)\n\nPretty neat.";
    const res = await resolveMagicImages(md, {
      client,
      sessionChatDir: chatDir,
      displayPrefix: "~/.chat/abc123",
      fetchImpl: fakeFetch,
    });

    expect(res.changed).toBe(true);
    expect(res.resolvedCount).toBe(1);
    expect(res.failures).toHaveLength(0);
    // Preferred Openverse thumbnail proxy because width > 1600
    expect(downloadedUrls[0]).toBe("https://api.openverse.org/v1/images/99/thumb/");
    expect(res.content).toMatch(/!\[Red kite circling\]\(~\/\.chat\/abc123\/magic\/[a-f0-9]{16}\.png\)/);
    expect(res.content).toContain(
      '<sub>["Red Kite"](https://flickr.com/photos/99) by J. Smith</sub>',
    );
    const savedName = /magic\/([a-f0-9]{16}\.png)/.exec(res.content)![1]!;
    expect(existsSync(join(chatDir, "magic", savedName))).toBe(true);
  });

  test("failure path removes image cleanly with no italic placeholder and builds informational note", async () => {
    const home = makeTempDir("tc-magic-fail-");
    const chatDir = makeTempDir("tc-magic-chat-fail-");

    const fakeFetch = (async () => {
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = new OpenverseClient({ home, fetchImpl: fakeFetch });
    const md = "Intro paragraph.\n\n![Missing bird](✨nonexistent xyzzy bird)\n\nOutro paragraph.";
    const res = await resolveMagicImages(md, {
      client,
      sessionChatDir: chatDir,
      displayPrefix: "~/.chat/abc123",
      fetchImpl: fakeFetch,
    });

    expect(res.resolvedCount).toBe(0);
    expect(res.failures).toEqual([{ query: "nonexistent xyzzy bird", reason: "no_results" }]);
    expect(res.content).toBe("Intro paragraph.\n\nOutro paragraph.");
    expect(res.content).not.toContain("*");
    expect(res.content).not.toContain("✨");
    expect(magicImagesFailureNote(res.failures)).toBe(
      "No image found for ✨nonexistent xyzzy bird, so it was left out.",
    );
  });

  test("races slow original host against Openverse thumbnail proxy so downloads finish quickly", async () => {
    const home = makeTempDir("tc-magic-race-");
    const chatDir = makeTempDir("tc-magic-chat-race-");
    const started = Date.now();
    const hitUrls: string[] = [];

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      hitUrls.push(url);
      if (url.includes("/images/?")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                url: "https://slow-host.example/kite.png",
                thumbnail: "https://api.openverse.org/v1/images/7/thumb/",
                title: "Red Kite",
                creator: "A. Photographer",
                license: "by",
                license_version: "2.0",
                foreign_landing_url: "https://flickr.com/photos/7",
                width: 1000,
                height: 700,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("slow-host.example")) {
        // Stall until aborted
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 10_000);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve(undefined);
          });
        });
        throw new Error("aborted");
      }
      // Fast thumbnail proxy
      return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
    }) as unknown as typeof fetch;

    const client = new OpenverseClient({ home, fetchImpl: fakeFetch });
    const res = await resolveMagicImages("![Red kite](✨red kite)", {
      client,
      sessionChatDir: chatDir,
      displayPrefix: "~/.chat/race1",
      fetchImpl: fakeFetch,
      timeoutMs: 2000,
    });
    const elapsed = Date.now() - started;

    expect(res.resolvedCount).toBe(1);
    expect(hitUrls.some((u) => u.includes("/thumb/"))).toBe(true);
    // Should finish shortly after the 1.2s head-start, well under 3s
    expect(elapsed).toBeLessThan(3000);
  });
});

describe("magic-images settings round-trip & prompt gating", () => {
  test("persists settings in settings.json and never exposes clientSecret in settingsInfo", () => {
    const home = makeTempDir("tc-magic-settings-");
    // Defaults: off, hideSensitive true, licence any
    const initial = settingsInfo(readSettings(home));
    expect(initial.magicImages).toEqual({
      enabled: false,
      hasKey: false,
      verified: false,
      licence: "any",
      hideSensitive: true,
    });

    const merged = mergeMagicImages(readSettings(home).magicImages, {
      enabled: true,
      licence: "commercial",
      hideSensitive: false,
      clientId: "my-client-id",
      clientSecret: "super-secret-value",
    });
    const saved = writeSettings(home, { magicImages: merged });
    expect(saved.magicImages?.clientSecret).toBe("super-secret-value");

    const info = settingsInfo(saved);
    expect(info.magicImages).toEqual({
      enabled: true,
      hasKey: true,
      verified: false,
      licence: "commercial",
      hideSensitive: false,
    });
    expect(JSON.stringify(info)).not.toContain("super-secret-value");
    expect(JSON.stringify(info)).not.toContain("my-client-id");
  });

  test("adds the one-line system prompt mention only when magic images are enabled", () => {
    expect(systemPromptFor("default")).toBe(STATIC_SYSTEM_PROMPT);
    expect(systemPromptFor("default")).not.toContain(MAGIC_IMAGES_PROMPT_LINE);
    expect(systemPromptFor("default", undefined, undefined, { magicImages: true })).toContain(
      MAGIC_IMAGES_PROMPT_LINE,
    );
    expect(systemPromptFor("researcher", undefined, undefined, { magicImages: true })).toContain(
      MAGIC_IMAGES_PROMPT_LINE,
    );
    expect(systemPromptFor("licensing", undefined, undefined, { magicImages: true })).not.toContain(
      MAGIC_IMAGES_PROMPT_LINE,
    );
    expect(nativeAgentInstructions()).not.toContain(MAGIC_IMAGES_PROMPT_LINE);
    expect(nativeAgentInstructions(new Set(), { magicImages: true })).toContain(MAGIC_IMAGES_PROMPT_LINE);
  });
});

describe("Discord renderer for magic images", () => {
  test("renders credited local image as attachment gallery plus -# credit subtext", () => {
    const md = [
      "Red kites are easy to spot by their forked tail.",
      "",
      "![Red kite circling over a field](/tmp/magic/3f9c.jpg)",
      '<sub>"Red Kite" by J. Smith, CC BY 2.0 · [source](https://flickr.com/photos/123)</sub>',
    ].join("\n");

    const res = renderMarkdown(md, {
      localImage: (p) => ({ name: p.split("/").pop()! }),
    });
    expect(res.messages).toHaveLength(1);
    const msg = res.messages[0]!;
    const gallery = msg.components.find((c) => c.type === ComponentType.MediaGallery) as
      | { type: ComponentType.MediaGallery; items: Array<{ media: { url: string }; description?: string }> }
      | undefined;
    expect(gallery).toBeDefined();
    expect(gallery!.items).toEqual([
      { media: { url: "attachment://3f9c.jpg" }, description: "Red kite circling over a field" },
    ]);
    expect(msg.attachments).toEqual([{ name: "3f9c.jpg", path: "/tmp/magic/3f9c.jpg" }]);

    const texts = msg.components
      .filter((c) => c.type === ComponentType.TextDisplay)
      .map((c) => (c as { content: string }).content);
    expect(texts.some((t) => t.startsWith("-# ") && t.includes("Red Kite") && t.includes("https://flickr.com/photos/123"))).toBe(
      true,
    );
  });

  test("caps gallery items at 10 per reply and turns extra magic images into links", () => {
    const blocks: string[] = [];
    for (let i = 1; i <= 12; i++) {
      blocks.push(
        `![Bird ${i}](/tmp/magic/img-${i}.jpg)\n<sub>"Bird ${i}" by Author, CC BY 2.0 · [source](https://example.com/b/${i})</sub>`,
      );
    }
    const res = renderMarkdown(
      blocks.join("\n\n"),
      { localImage: (p) => ({ name: p.split("/").pop()! }) },
      { maxMessages: 5 },
    );

    const allGalleries = res.messages.flatMap((m) =>
      m.components.filter((c) => c.type === ComponentType.MediaGallery),
    ) as Array<{ items: unknown[] }>;
    const totalGalleryItems = allGalleries.reduce((sum, g) => sum + g.items.length, 0);
    expect(totalGalleryItems).toBe(10);

    const allText = res.messages
      .flatMap((m) => m.components.filter((c) => c.type === ComponentType.TextDisplay))
      .map((c) => (c as { content: string }).content)
      .join("\n");
    expect(allText).toContain("[Bird 11](https://example.com/b/11)");
    expect(allText).toContain("[Bird 12](https://example.com/b/12)");
  });
});
