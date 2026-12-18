import { describe, expect, test } from "bun:test";
import { ButtonStyle, ComponentType, type APIMessageTopLevelComponent } from "discord-api-types/v10";
import {
  IS_COMPONENTS_V2,
  SUPPRESS_NOTIFICATIONS,
  renderMarkdown,
  renderNote,
  detailsButton,
  turnSummaryLine,
  type RenderContext,
} from "../discord/render/markdown-v2.ts";
import { splitText } from "../discord/render/split.ts";
import { shortReplyLines } from "../discord/chunks.ts";

const ctx: RenderContext = {
  localImage: (p) => (p.endsWith(".png") ? { name: p.split("/").pop()! } : undefined),
  replyButton: (label, target) => `reply:${label}:${target}`,
  fileButton: (path, range) => `file:${path}${range ? `#${range}` : ""}`,
};

type Comp = APIMessageTopLevelComponent;
const first = (md: string, c: RenderContext = {}, max?: number) => renderMarkdown(md, c, { maxMessages: max }).messages[0]!;
const comps = (md: string, c: RenderContext = {}) => first(md, c).components;
const texts = (md: string, c: RenderContext = {}) =>
  comps(md, c).map((x) => (x.type === ComponentType.TextDisplay ? x.content : `<${x.type}>`));

/** Components counted the way Discord does: nested ones included. */
function count(c: Comp): number {
  switch (c.type) {
    case ComponentType.ActionRow:
      return 1 + c.components.length;
    case ComponentType.Section:
      return 2 + c.components.length;
    case ComponentType.MediaGallery:
      return 1 + c.items.length;
    default:
      return 1;
  }
}
const chars = (c: Comp) =>
  c.type === ComponentType.TextDisplay
    ? c.content.length
    : c.type === ComponentType.Section
      ? c.components.reduce((n, t) => n + t.content.length, 0)
      : 0;

describe("constants", () => {
  test("flags", () => {
    expect(IS_COMPONENTS_V2).toBe(32768);
    expect(SUPPRESS_NOTIFICATIONS).toBe(4096);
  });
});

describe("prose", () => {
  test("consecutive prose merges into one text display", () => {
    expect(texts("# Title\n\nHello **bold** and *it*.\n\n- a\n- b\n\n> quote")).toEqual([
      "# Title\n\nHello **bold** and *it*.\n\n- a\n- b\n\n> quote",
    ]);
  });

  test("escapes Discord syntax that was literal in the source and defuses @everyone", () => {
    const [t] = texts("a \\* b \\_ c @everyone\n\n\\# not a heading");
    expect(t).toBe("a \\* b \\_ c @​everyone\n\n\\# not a heading");
  });

  test("web links are masked, bare URLs stay bare", () => {
    expect(texts("see [docs](https://example.com/a) or https://example.org now")).toEqual([
      "see [docs](https://example.com/a) or https://example.org now",
    ]);
  });

  test("file links in prose become code (no button without fileButton)", () => {
    expect(texts("open [main](src/main.ts#L3-L9) now")).toEqual(["open `main` now"]);
  });

  test("tasks use checkboxes or custom emoji", () => {
    expect(texts("- [x] done\n- [ ] todo")).toEqual(["☑ done\n☐ todo"]);
    const emoji = (k: string) => ({ check: "<:ok:1>", box: "<:no:2>" })[k];
    expect(texts("- [x] done\n- [ ] todo", { emoji })).toEqual(["<:ok:1> done\n<:no:2> todo"]);
  });

  test("ordered and nested lists keep structure", () => {
    expect(texts("1. one\n2. two\n   - inner")).toEqual(["1. one\n2. two\n   - inner"]);
  });

  test("colours get code formatting and a square", () => {
    expect(texts("use #3b82f6 and `#ef4444`")).toEqual(["use `#3b82f6` 🟦 and `#ef4444` 🟥"]);
  });

  test("h4+ headings become bold", () => {
    expect(texts("#### small")).toEqual(["**small**"]);
  });

  test("hr is a separator component", () => {
    const c = comps("a\n\n---\n\nb");
    expect(c.map((x) => x.type)).toEqual([ComponentType.TextDisplay, ComponentType.Separator, ComponentType.TextDisplay]);
  });

  test("tables become an aligned monospace block", () => {
    const [t] = texts("| Name | N |\n|:--|--:|\n| alpha | 1 |\n| b | 22 |");
    expect(t).toBe("```\nName  │   N\n──────┼────\nalpha │   1\nb     │  22\n```");
  });

  test("never emits empty text and ignores blank input", () => {
    expect(renderMarkdown("").messages).toEqual([]);
    expect(renderMarkdown("  \n\n ").messages).toEqual([]);
  });
});

describe("links and chips", () => {
  test("a links-only paragraph becomes link buttons", () => {
    const [row] = comps("[A](https://a.dev) [B](https://b.dev)\n[C](www.c.dev)");
    expect(row).toEqual({
      type: ComponentType.ActionRow,
      components: [
        { type: ComponentType.Button, style: ButtonStyle.Link, label: "A", url: "https://a.dev" },
        { type: ComponentType.Button, style: ButtonStyle.Link, label: "B", url: "https://b.dev" },
        { type: ComponentType.Button, style: ButtonStyle.Link, label: "C", url: "https://www.c.dev" },
      ],
    });
  });

  test("file links in a link paragraph use fileButton with the range", () => {
    const [row] = comps("[main](src/main.ts#L3-L9) [x](https://x.dev)", ctx);
    expect(row).toMatchObject({
      components: [
        { style: ButtonStyle.Secondary, label: "main", custom_id: "file:src/main.ts#3-9" },
        { style: ButtonStyle.Link, url: "https://x.dev" },
      ],
    });
  });

  test("without fileButton such a paragraph stays text", () => {
    expect(texts("[main](src/main.rs) [x](https://x.dev)")).toEqual(["`main` [x](https://x.dev)"]);
  });

  test("more than five buttons spill into another row", () => {
    const md = Array.from({ length: 7 }, (_, i) => `[L${i}](https://e.com/${i})`).join(" ");
    const c = comps(md);
    expect(c).toHaveLength(2);
    expect((c[0] as { components: unknown[] }).components).toHaveLength(5);
    expect((c[1] as { components: unknown[] }).components).toHaveLength(2);
  });

  test("long labels are clipped to 80 characters", () => {
    const [row] = comps(`[${"x".repeat(120)}](https://e.com)`);
    expect((row as { components: { label: string }[] }).components[0]!.label).toHaveLength(80);
  });

  test("reply chips group into one row via replyButton", () => {
    const [row] = comps('[Yes]("reply") [No, later](Prose reply here.)', ctx);
    expect(row).toMatchObject({
      type: ComponentType.ActionRow,
      components: [
        { label: "Yes", custom_id: "reply:Yes:reply" },
        { label: "No, later", custom_id: "reply:No, later:Prose reply here." },
      ],
    });
  });

  test("reply chips without replyButton, or inside prose, render bold", () => {
    expect(texts('[Yes]("reply")')).toEqual(["**Yes**"]);
    expect(texts('Pick [Yes]("reply") please', ctx)).toEqual(["Pick **Yes** please"]);
  });

  test("prompt, script and tab chips render their label in bold", () => {
    expect(texts("[Tune]({n} things)\n\n[Run](./go.sh --x)")).toEqual(["**Tune**\n\n**Run**"]);
  });
});

describe("images", () => {
  test("one web image is a section with a thumbnail", () => {
    const [s] = comps("![A cat](https://img.dev/cat.png)");
    expect(s).toEqual({
      type: ComponentType.Section,
      components: [{ type: ComponentType.TextDisplay, content: "A cat" }],
      accessory: { type: ComponentType.Thumbnail, media: { url: "https://img.dev/cat.png" }, description: "A cat" },
    });
  });

  test("two or more images are a media gallery; local ones are attached", () => {
    const m = first("![one](./a.png)\n![two](https://img.dev/b.png)", ctx);
    expect(m.components).toEqual([
      {
        type: ComponentType.MediaGallery,
        items: [
          { media: { url: "attachment://a.png" }, description: "one" },
          { media: { url: "https://img.dev/b.png" }, description: "two" },
        ],
      },
    ]);
    expect(m.attachments).toEqual([{ name: "a.png", path: "./a.png" }]);
  });

  test("a local image the adapter can't attach becomes a text reference", () => {
    const m = first("![shot](./shot.bmp)", ctx);
    expect(m.attachments).toEqual([]);
    expect(m.components).toEqual([{ type: ComponentType.TextDisplay, content: "`shot`" }]);
  });

  test("galleries hold at most 10 items", () => {
    const md = Array.from({ length: 12 }, (_, i) => `![i${i}](https://i.dev/${i}.png)`).join(" ");
    const c = comps(md);
    expect(c.map((x) => (x as { items: unknown[] }).items.length)).toEqual([10, 2]);
  });

  test("an image mid-sentence keeps its alt text there, and shows in a gallery straight after the paragraph", () => {
    expect(texts("look ![pic](https://i.dev/p.png) here\n\nnext")).toEqual(["look [pic](https://i.dev/p.png) here", "<12>", "next"]);
    const m = first("Look ![menu](./a.png) here", ctx);
    expect(m.components).toEqual([
      { type: ComponentType.TextDisplay, content: "Look `menu` here" },
      { type: ComponentType.MediaGallery, items: [{ media: { url: "attachment://a.png" }, description: "menu" }] },
    ]);
    expect(m.attachments).toEqual([{ name: "a.png", path: "./a.png" }]);
  });

  test("a label line right above images (one paragraph): the text, then the pictures where they stand, then the text after", () => {
    const m = first("Brunch:\n![page 1](./a.png)\n![page 2](https://img.dev/b.png)\nEnjoy.", ctx);
    expect(m.components).toEqual([
      { type: ComponentType.TextDisplay, content: "Brunch:" },
      {
        type: ComponentType.MediaGallery,
        items: [
          { media: { url: "attachment://a.png" }, description: "page 1" },
          { media: { url: "https://img.dev/b.png" }, description: "page 2" },
        ],
      },
      { type: ComponentType.TextDisplay, content: "Enjoy." },
    ]);
    expect(m.attachments).toEqual([{ name: "a.png", path: "./a.png" }]);
    // One picture on its own line: a section with its thumbnail, like a picture paragraph.
    expect(texts("Brunch:\n![page 1](https://img.dev/a.png)\nand more")).toEqual(["Brunch:", "<9>", "and more"]);
    // A picture too big to attach still says so.
    const big: RenderContext = { localImage: () => ({ kind: "too-big", name: "a.png" }) };
    expect(texts("Brunch:\n![page 1](./a.png)", big)).toEqual(["Brunch:\n\n-# a.png is too big to attach."]);
  });

  test("magic images under a label: the gallery, then their credit lines", () => {
    expect(texts("Cats:\n![a cat](https://i.dev/c.png)\n<sub>Photo by A on Openverse</sub>\n![another](https://i.dev/d.png)\n<sub>Photo by B</sub>")).toEqual([
      "Cats:",
      "<12>",
      "-# Photo by A on Openverse\n-# Photo by B",
    ]);
  });

  test("an answer with a picture anywhere is never a short reply", () => {
    expect(shortReplyLines("Brunch:\n![page 1](./a.png)")).toBeNull();
    expect(shortReplyLines("Look ![x](https://i.dev/p.png) here")).toBeNull();
  });
});

describe("fences", () => {
  test("code fences pass through with their language", () => {
    expect(texts("```ts\nconst a = 1;\n```")).toEqual(["```ts\nconst a = 1;\n```"]);
    expect(texts("```sh\nls -la\n```\n\nafter")).toEqual(["```sh\nls -la\n```\n\nafter"]);
  });

  test("inner backtick runs get a longer outer fence", () => {
    expect(texts("````md\n```js\nx\n```\n````")).toEqual(["````md\n```js\nx\n```\n````"]);
  });

  test("svg and mermaid fences become gallery items plus raster jobs", () => {
    const svg = '<svg viewBox="0 0 1 1"></svg>';
    const m = first(`\`\`\`svg\n${svg}\n\`\`\`\n\n\`\`\`mermaid\ngraph TD; A-->B\n\`\`\``);
    expect(m.rasterJobs).toHaveLength(2);
    const [a, b] = m.rasterJobs;
    expect(a).toMatchObject({ kind: "svg", source: svg, fallback: `\`\`\`svg\n${svg}\n\`\`\`` });
    expect(b).toMatchObject({ kind: "mermaid", source: "graph TD; A-->B" });
    expect(a!.name).toMatch(/^svg-[0-9a-f]{8}\.webp$/);
    expect(m.components[0]).toMatchObject({ type: ComponentType.MediaGallery, items: [{ media: { url: `attachment://${a!.name}` } }] });
  });

  test("xml fences holding an svg and raw <svg> blocks are rasterized too", () => {
    const m = first('```xml\n<?xml version="1.0"?>\n<svg></svg>\n```\n\n<svg width="1">\n<rect/>\n</svg>');
    expect(m.rasterJobs.map((j) => j.kind)).toEqual(["svg", "svg"]);
    expect(m.rasterJobs[1]!.source).toContain("<rect/>");
    expect(m.rasterJobs[1]!.fallback.startsWith("```svg\n<svg")).toBe(true);
  });

  test("raster output is deterministic", () => {
    const md = "```mermaid\nA-->B\n```";
    expect(renderMarkdown(md)).toEqual(renderMarkdown(md));
  });

  test("visual fences become a desktop note", () => {
    expect(texts('```visual\n{"kind":"chart"}\n```')).toEqual(["-# Chart visual: open it on the desktop."]);
    expect(texts("```teacode-visual\nnope\n```")).toEqual(["-# Visual: open it on the desktop."]);
  });
});

describe("footer and note", () => {
  test("the turn's summary line (shown in Details)", () => {
    expect(turnSummaryLine(12_400, 3)).toBe("3 tool calls in 12s");
    expect(turnSummaryLine(800, 0)).toBe("800ms");
    expect(turnSummaryLine(65_000, 1)).toBe("1 tool call in 1m 05s");
  });

  test("the Details button, with its icon when synced", () => {
    expect(detailsButton("details:1", () => "<:i:9>")).toEqual({
      type: ComponentType.Button,
      style: ButtonStyle.Secondary,
      label: "Details",
      custom_id: "details:1",
      emoji: { id: "9", name: "i" },
    });
    expect(detailsButton("details:1")).not.toHaveProperty("emoji");
  });

  test("note is subtext on every line", () => {
    expect(renderNote("Stopped\nby user")).toEqual({ type: ComponentType.TextDisplay, content: "-# Stopped\n-# by user" });
  });
});

// --- budgets ---

/** Seeded PRNG so failures reproduce. */
function rng(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function randomMarkdown(seed: number): string {
  const r = rng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const words = (n: number) => Array.from({ length: n }, () => pick(["alpha", "beta", "gamma", "**bold**", "`code`", "delta", "[l](https://e.com)"])).join(" ");
  const parts: string[] = [];
  const n = 5 + Math.floor(r() * 120);
  for (let i = 0; i < n; i++) {
    switch (Math.floor(r() * 9)) {
      case 0:
        parts.push(`# ${words(3)}`);
        break;
      case 1:
        parts.push(Array.from({ length: 1 + Math.floor(r() * 8) }, () => `- ${words(6)}`).join("\n"));
        break;
      case 2:
        parts.push("```ts\n" + Array.from({ length: Math.floor(r() * 400) }, (_, k) => `const v${k} = ${words(4).length};`).join("\n") + "\n```");
        break;
      case 3:
        parts.push("```sh\n" + "x".repeat(Math.floor(r() * 9000)) + "\n```");
        break;
      case 4:
        parts.push("---");
        break;
      case 5:
        parts.push(Array.from({ length: 1 + Math.floor(r() * 12) }, (_, k) => `![i](https://i.dev/${k}.png)`).join(" "));
        break;
      case 6:
        parts.push(Array.from({ length: 1 + Math.floor(r() * 12) }, (_, k) => `[b${k}](https://b.dev/${k})`).join(" "));
        break;
      case 7:
        parts.push(`> ${words(10)}\n> ${words(10)}`);
        break;
      default:
        parts.push(words(Math.floor(r() * 700)));
    }
  }
  return parts.join("\n\n");
}

function fencesBalanced(text: string): boolean {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const m = /^[ >]*(`{3,})([^`]*)$/.exec(line.trimEnd());
    if (!open && m) open = m[1]!;
    else if (open && new RegExp(`^[ >]*\`{${open.length},}\\s*$`).test(line)) open = null;
  }
  return open === null;
}

describe("budgets", () => {
  test("no message exceeds 40 components or 4000 characters; fences stay balanced", () => {
    for (let seed = 1; seed <= 60; seed++) {
      const md = randomMarkdown(seed);
      const { messages } = renderMarkdown(md, ctx, { maxMessages: 1000 });
      for (const m of messages) {
        expect(m.components.length).toBeGreaterThan(0);
        expect(m.components.reduce((n, c) => n + count(c), 0)).toBeLessThanOrEqual(40);
        expect(m.components.reduce((n, c) => n + chars(c), 0)).toBeLessThanOrEqual(4000);
        for (const c of m.components) {
          if (c.type === ComponentType.TextDisplay) {
            expect(c.content.trim()).not.toBe("");
            expect(fencesBalanced(c.content)).toBe(true);
          }
          if (c.type === ComponentType.ActionRow) expect(c.components.length).toBeLessThanOrEqual(5);
          if (c.type === ComponentType.MediaGallery) expect(c.items.length).toBeLessThanOrEqual(10);
        }
      }
    }
  });

  test("splitText re-fences chunks of one oversized code block", () => {
    const code = Array.from({ length: 300 }, (_, i) => `line ${i} ${"y".repeat(40)}`).join("\n");
    const pieces = splitText("```py\n" + code + "\n```", 1000);
    expect(pieces.length).toBeGreaterThan(5);
    for (const p of pieces) {
      expect(p.length).toBeLessThanOrEqual(1000);
      expect(p.startsWith("```py\n")).toBe(true);
      expect(p.endsWith("\n```")).toBe(true);
    }
    expect(pieces.map((p) => p.split("\n").slice(1, -1).join("\n")).join("\n")).toBe(code);
  });

  test("splitText prefers paragraph boundaries and slices a single huge line", () => {
    const para = "word ".repeat(150).trim();
    const pieces = splitText([para, para, para, para, para].join("\n\n"), 1700);
    expect(pieces.every((p) => p.length <= 1700)).toBe(true);
    expect(pieces.every((p) => p.split("\n\n").every((x) => x === para))).toBe(true);
    const huge = splitText("z".repeat(10_000), 4000);
    expect(huge.map((p) => p.length)).toEqual([4000, 4000, 2000]);
  });

  test("a single oversized fence in a reply is split with re-fencing", () => {
    const md = "```sh\n" + "x".repeat(9000) + "\n```";
    const { messages } = renderMarkdown(md, {}, { maxMessages: 10 });
    const all = messages.flatMap((m) => m.components.map((c) => (c as { content: string }).content));
    expect(all.length).toBeGreaterThanOrEqual(3);
    for (const t of all) expect(t.startsWith("```sh\n") && t.endsWith("\n```")).toBe(true);
  });

  test("more than 40 components start another message", () => {
    const md = Array.from({ length: 30 }, (_, i) => `para ${i}\n\n---`).join("\n\n");
    const { messages } = renderMarkdown(md, {}, { maxMessages: 10 });
    expect(messages.length).toBeGreaterThan(1);
    expect(messages[0]!.components.reduce((n, c) => n + count(c), 0)).toBeLessThanOrEqual(40);
  });

  test("assets follow the messages they are used in", () => {
    const md = `![a](./a.png) ![b](./b.png)\n\n` + "filler ".repeat(1000) + "\n\n" + "```svg\n<svg/>\n```";
    const { messages } = renderMarkdown(md, ctx, { maxMessages: 10 });
    expect(messages[0]!.attachments.map((a) => a.name)).toEqual(["a.png", "b.png"]);
    expect(messages.flatMap((m) => m.rasterJobs)).toHaveLength(1);
  });
});

describe("overflow", () => {
  test("beyond maxMessages the rest moves to overflow.markdown", () => {
    const md = Array.from({ length: 40 }, (_, i) => `${i} ` + "text ".repeat(300)).join("\n\n");
    const res = renderMarkdown(md, {}, { maxMessages: 2 });
    expect(res.messages).toHaveLength(2);
    expect(res.overflow).toEqual({ markdown: md });
    const last = res.messages[1]!.components.at(-1) as { content: string };
    expect(last.content.endsWith("\n\n-# Continued in response.md")).toBe(true);
    const total = res.messages[1]!.components.reduce((n, c) => n + chars(c), 0);
    expect(total).toBeLessThanOrEqual(4000);
  });

  test("the note still fits when the last message is full", () => {
    const md = Array.from({ length: 20 }, () => "w".repeat(3990)).join("\n\n");
    const res = renderMarkdown(md, {}, { maxMessages: 3 });
    const last = res.messages.at(-1)!;
    expect(last.components.reduce((n, c) => n + chars(c), 0)).toBeLessThanOrEqual(4000);
    expect((last.components.at(-1) as { content: string }).content).toContain("-# Continued in response.md");
  });

  test("default is three messages and short replies have no overflow", () => {
    expect(renderMarkdown("hi").overflow).toBeUndefined();
    const big = Array.from({ length: 30 }, () => "w".repeat(3990)).join("\n\n");
    expect(renderMarkdown(big).messages).toHaveLength(3);
  });
});
