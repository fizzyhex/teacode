import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fileLinkPath, fileRefId, mentionedFilePaths, referencedFilePaths } from "@teacode/protocol/file-links";
import { classifyLinkTarget, findColors, templateDefaultText, tokenizeUserText } from "../src/lib/chips.ts";
import { highlightToHtml, tokenize } from "../src/lib/highlight.ts";
import { isSafeUrl, renderMarkdown } from "../src/lib/markdown.ts";
import {
  clearSessionFileCache,
  fetchSessionFile,
  fileUnavailableCopy,
  fileUnavailableFrom,
  probeSessionFile,
  sessionFileUrl,
  type FileUnavailable,
} from "../src/lib/files.ts";

describe("files the daemon won't hand out", () => {
  test("each refusal reason maps to a placeholder reason", () => {
    expect(fileUnavailableFrom(403, { reason: "outside-workspace" })).toBe("outside-workspace");
    expect(fileUnavailableFrom(403, { reason: "not-media" })).toBe("not-media");
    expect(fileUnavailableFrom(403, { reason: "denied-name" })).toBe("sensitive");
    expect(fileUnavailableFrom(403, { reason: "denied-path" })).toBe("sensitive");
    expect(fileUnavailableFrom(403, { reason: "denied-link" })).toBe("link");
    expect(fileUnavailableFrom(404, { reason: "missing" })).toBe("missing");
    expect(fileUnavailableFrom(413, { reason: "too-large" })).toBe("too-large");
    // Older daemons, or bodies that aren't JSON.
    expect(fileUnavailableFrom(413, null)).toBe("too-large");
    expect(fileUnavailableFrom(404, null)).toBe("missing");
    expect(fileUnavailableFrom(403, { reason: 42 })).toBe("missing");
    // A linked device's session whose device didn't answer.
    expect(fileUnavailableFrom(502, { reason: "unreachable" })).toBe("unreachable");
    expect(fileUnavailableFrom(502, null)).toBe("unreachable");
  });

  test("a linked device's session asks this daemon by its namespaced id, URL-encoded", () => {
    const url = sessionFileUrl("@dev-coi/90f067f4", "./fish.svg")!;
    expect(url.endsWith(`/files/%40dev-coi%2F90f067f4/${fileRefId("./fish.svg")}`)).toBe(true);
  });

  test("every reason has its own plain explanation", () => {
    const reasons: FileUnavailable[] = ["outside-workspace", "not-media", "sensitive", "link", "missing", "too-large", "unreachable"];
    const copy = reasons.map(fileUnavailableCopy);
    expect(new Set(copy.map((c) => c.label)).size).toBe(reasons.length);
    expect(new Set(copy.map((c) => c.detail)).size).toBe(reasons.length);
    expect(fileUnavailableCopy("outside-workspace").detail).toContain(
      "Shared guests can only open images, video and audio from outside this session's folder.",
    );
    expect(fileUnavailableCopy("not-media").label).toBe("Not a real image");
    expect(fileUnavailableCopy("sensitive").label).toBe("Blocked as sensitive");
    expect(fileUnavailableCopy("missing").label).toBe("File not available");
    expect(fileUnavailableCopy("too-large").label).toBe("Too large to open here");
  });

  test("a refused fetch reports why, and isn't cached", async () => {
    const realFetch = globalThis.fetch;
    let answer: Response = Response.json({ reason: "outside-workspace" }, { status: 403 });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return answer;
    }) as unknown as typeof fetch;
    try {
      clearSessionFileCache();
      expect(await fetchSessionFile("s1", "C:/x/notes.txt", "tok")).toEqual({ unavailable: "outside-workspace" });
      answer = new Response("Not found", { status: 404 });
      expect(await fetchSessionFile("s1", "C:/x/notes.txt", "tok")).toEqual({ unavailable: "missing" });
      expect(calls).toBe(2);
      globalThis.fetch = (async () => {
        throw new TypeError("offline");
      }) as unknown as typeof fetch;
      expect(await fetchSessionFile("s1", "C:/x/notes.txt", "tok")).toEqual({ unavailable: "unreachable" });
      expect(await fetchSessionFile("s1", "C:/x/notes.txt", "")).toEqual({ unavailable: "missing" });

      // A chip checks ahead with a HEAD, which carries the reason as a header.
      const methods: string[] = [];
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        methods.push(init?.method ?? "GET");
        return new Response(null, { status: 403, headers: { "X-Teacode-File-Refusal": "denied-name" } });
      }) as unknown as typeof fetch;
      expect(await probeSessionFile("s1", "C:/x/.env", "tok")).toBe("sensitive");
      expect(await probeSessionFile("s1", "C:/x/.env", "tok")).toBe("sensitive");
      expect(methods).toEqual(["HEAD"]); // Remembered for a while.
      globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
      expect(await probeSessionFile("s1", "C:/x/fine.txt", "tok")).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
      clearSessionFileCache();
    }
  });
});

const POPCORN =
  "C:/Users/cayde/.gemini/antigravity-cli/brain/6144b41f-f313-49f9-8a1b-7f33cb296540/popcorn_empire_embroidery.png";

describe("file links", () => {
  test("a file:// link is a file chip with a picture preview, never a navigating link", () => {
    const html = renderMarkdown(
      `All set! Your finished embroidery artwork is saved at [popcorn_empire_embroidery.png](file:///${POPCORN}).`,
    );
    expect(html).toContain(`class="md-chip md-chip-file" data-tc-file="${POPCORN}"`);
    expect(html).toContain('data-ico="image"');
    expect(html).toContain('<span class="md-chip-label">popcorn_empire_embroidery.png</span></button>.');
    expect(html).toContain(`<div class="md-previews"><span class="md-embed md-embed-quiet" data-tc-img="${POPCORN}"`);
    expect(html).not.toContain("href=");
  });

  test("paths, relative files and percent-escapes; non-pictures get no preview", () => {
    const html = renderMarkdown("[notes](/home/me/notes%20one.md) and [src](./src/app.rs) and [w](C:\\x\\y.txt)");
    expect(html).toContain('data-tc-file="/home/me/notes one.md"');
    expect(html).toContain('data-tc-file="./src/app.rs"');
    expect(html).toContain('data-ico="file"');
    expect(html).not.toContain("md-previews");
  });

  test("links without a scheme are web links unless they look like a path", () => {
    const html = renderMarkdown(
      "[site](www.example.com) [guide](example.com/guide) [readme](README.md) [main](src/main.ts) [dir](src/lib) [p](~/notes.txt)",
    );
    expect(html).toContain('<a href="https://www.example.com" target="_blank" rel="noopener noreferrer">site</a>');
    expect(html).toContain('<a href="https://example.com/guide" target="_blank" rel="noopener noreferrer">guide</a>');
    // The desktop's rule: a bare name is a web address, a path needs a separator and an extension.
    expect(html).toContain('<a href="https://README.md" target="_blank" rel="noopener noreferrer">readme</a>');
    expect(html).toContain('data-tc-script="src/main.ts"');
    expect(html).toContain("<span>dir</span>");
    expect(html).toContain('data-tc-file="~/notes.txt"');
  });

  test("an explicit picture embeds once, even when also linked", () => {
    const html = renderMarkdown("![cube](file:///C:/x/cube.svg)\n\nSee [cube.svg](file:///C:/x/cube.svg).");
    expect(html.match(/data-tc-img=/g)?.length).toBe(1);
    expect(html).toContain('data-tc-img="C:/x/cube.svg" data-alt="cube"');
  });

  test("web pictures are links (the app loads only its own)", () => {
    const html = renderMarkdown("![logo](https://example.com/logo.png)");
    expect(html).toContain('<a href="https://example.com/logo.png" target="_blank" rel="noopener noreferrer">logo</a>');
    expect(html).not.toContain("<img");
  });

  test("the client's refs match what the daemon computes", () => {
    expect(fileLinkPath(`file:///${POPCORN}`)).toBe(POPCORN);
    expect(fileLinkPath("file://localhost/tmp/a%20b.png#frag")).toBe("/tmp/a b.png");
    expect(fileLinkPath("\\\\server\\share\\x.png")).toBeNull();
    expect(fileLinkPath("https://example.com")).toBeNull();
    expect(fileRefId(POPCORN)).toBe(createHash("sha256").update(POPCORN).digest("hex").slice(0, 32));
    expect(referencedFilePaths(`[p](file:///${POPCORN}) ![x](<./a b.png> "t") [w](https://e.com)`)).toEqual([
      POPCORN,
      "./a b.png",
    ]);
  });
});

describe("unsafe URLs stay neutralised", () => {
  test("javascript:, data: and vbscript: links render as text", () => {
    const html = renderMarkdown(
      "[a](javascript:alert(1)) [b](JAVASCRIPT:alert(1)) [c](data:text/html,<b>x</b>) [d](vbscript:msgbox) <javascript:alert(1)>",
    );
    expect(html).not.toMatch(/href="(?:javascript|data|vbscript):/i);
    expect(html).not.toContain("data-tc-file");
    expect(html).not.toContain("<b>");
  });

  test("raw HTML is escaped and attributes can't be broken out of", () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> [x"><script>](file:///C:/a"b.png) `"><svg onload=alert(1)>`');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toMatch(/<svg/);
    expect(html).toContain('data-tc-file="C:/a&quot;b.png"');
  });

  test("an <svg> block is carried as escaped data, never as markup", () => {
    const html = renderMarkdown('<svg onload="alert(1)"><script>alert(1)</script></svg>');
    expect(html).toContain('class="md-embed md-svg" data-tc-svg="&lt;svg onload=&quot;alert(1)&quot;&gt;');
    expect(html).not.toContain("<script");
  });

  test("web links open safely in a new tab", () => {
    const html = renderMarkdown("[ok](https://example.com) and https://teacode.dev");
    expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener noreferrer">ok</a>');
    expect(html).toContain('href="https://teacode.dev"');
    expect(isSafeUrl("#section")).toBe(true);
    expect(isSafeUrl("file:///C:/x.png")).toBe(false);
  });
});

describe("desktop chips in replies", () => {
  test("reply, prompt, script and tab targets", () => {
    const html = renderMarkdown(
      '[Approve]("Looks great, ship it!") [Retry](Try again with more detail.) [Tune](Set {a|*b} to {@hex}.) [Run tests](scripts/test.sh --fast) [Preview](tab:s-1:browser:b-3) s-1:term:t-2',
    );
    expect(html).toContain('class="md-chip md-chip-reply" data-tc-reply="Looks great, ship it!"');
    expect(html).toContain('data-tc-reply="Try again with more detail."');
    expect(html).toContain('class="md-chip md-chip-prompt" data-tc-prompt="Set {a|*b} to {@hex}."');
    expect(html).toContain('class="md-chip md-chip-script" data-tc-script="scripts/test.sh --fast"');
    expect(html).toContain('class="md-chip md-chip-tab-browser" data-tc-tab="s-1:browser:b-3"');
    expect(html).toContain('class="md-chip md-chip-tab-term" data-tc-tab="s-1:term:t-2"');
  });

  test("classification matches the desktop", () => {
    expect(classifyLinkTarget("https://example.com/app.js")).toBeNull();
    expect(classifyLinkTarget("file:///C:/x/notes.md")).toBeNull();
    expect(classifyLinkTarget("./update.py --c {*blue|@hex}")).toEqual({
      kind: "script",
      path: "./update.py",
      args: "--c {*blue|@hex}",
      template: true,
    });
    expect(classifyLinkTarget("s-1:chat")).toEqual({ kind: "tab", tabId: "s-1:chat" });
    expect(templateDefaultText("Set {a|*b} to {@hex}.")).toBe("Set b to {@hex}.");
  });

  test("task items, colour swatches and highlighted code", () => {
    const html = renderMarkdown("- [ ] one\n- [x] two #3b82f6\n\n```rust\nfn main() { let x = 42; }\n```");
    expect(html).toContain('<ul class="md-task-list">');
    expect(html).toContain('data-tc-task="0"');
    expect(html).toContain('aria-checked="true" aria-label="Done" data-tc-task="1" data-checked');
    expect(html).toContain('<span class="md-swatch" data-tc-color="rgba(59, 130, 246, 1)" aria-hidden="true"></span>#3b82f6');
    expect(html).toContain('<span class="md-code-lang">rust</span>');
    expect(html).toContain('<span class="hl-keyword">fn</span> <span class="hl-function">main</span>');
    expect(html).toContain('<span class="hl-number">42</span>');
  });

  test("highlighting keeps every character and escapes them", () => {
    const code = 'const s = "<b>"; // a & b\nif [ "$X" ]; then echo 1; fi';
    expect(tokenize("ts", code).map((t) => t[1]).join("")).toBe(code);
    expect(highlightToHtml("ts", code)).not.toContain("<b>");
    expect(highlightToHtml("brainfuck", "<x>")).toBe("&lt;x&gt;");
  });

  test("colour literals like the desktop", () => {
    const found = findColors("Use #3b82f6, #fff or rgba(0, 0, 0, 0.5) - not #123 or a#bad");
    expect(found.map((f) => f.start)).toEqual([4, 13, 21]);
  });
});

describe("sent messages", () => {
  const opts = {
    aliases: ["Claude", "Gemini"],
    files: [
      { label: "plan.md", path: "/work/plan.md" },
      { label: "docs/plan.md", path: "/work/docs/plan.md" },
    ],
    macroNames: ["licensing", "skill:review"],
    mediaNames: ["image #1"],
  };

  test("files, agents, macros, media and colours, by the desktop's rules", () => {
    const parts = tokenizeUserText("@Claude #2 compare @docs/plan.md:12-40 with @plan.md, $licensing [image #1] #ff0000", opts);
    expect(parts.filter((p) => p.kind !== "text")).toEqual([
      { kind: "agent", text: "@Claude #2", alias: "Claude" },
      { kind: "file", text: "@docs/plan.md", suffix: ":12-40", file: opts.files[1]! },
      { kind: "file", text: "@plan.md", suffix: "", file: opts.files[0]! },
      { kind: "macro", text: "$licensing", name: "licensing" },
      { kind: "media", text: "[image #1]", name: "image #1" },
      { kind: "color", text: "#ff0000", color: { r: 255, g: 0, b: 0, a: 1 } },
    ]);
    // Nothing is lost: the parts give back the message.
    expect(parts.map((p) => (p.kind === "file" ? p.text + p.suffix : p.text)).join("")).toBe(
      "@Claude #2 compare @docs/plan.md:12-40 with @plan.md, $licensing [image #1] #ff0000",
    );
  });

  test("not chips: unknown names, mid-word triggers, money", () => {
    const parts = tokenizeUserText("mail me@Claude.com, @Nobody, costs $50 or x$licensing", opts);
    expect(parts.every((p) => p.kind === "text")).toBe(true);
  });
});

describe("tables and ordered lists", () => {
  test("table column alignment uses classes, never inline styles (CSP)", () => {
    const html = renderMarkdown("| Name | Kind | Size |\n|:--|:-:|--:|\n| a | **b** | 3 |\n");
    expect(html).toContain("<table>");
    expect(html).not.toContain("style=");
    expect(html).toContain('<th class="md-align-left">Name</th>');
    expect(html).toContain('<th class="md-align-center">Kind</th>');
    expect(html).toContain('<td class="md-align-right">3</td>');
    expect(html).toContain('<td class="md-align-center"><strong>b</strong></td>');
  });

  test("ordered lists keep their start number and nest", () => {
    const html = renderMarkdown("3. three\n4. four\n   1. sub\n      - deep\n5. five\n");
    expect(html).toContain('<ol start="3">');
    expect(html).toMatch(/<li>four\s*<ol>\s*<li>sub\s*<ul>\s*<li>deep<\/li>/);
  });
});

describe("path chips", () => {
  test("a path in inline code is a file chip marked as a path; other code stays code", () => {
    const html = renderMarkdown("Edited `src/app.rs:12` and ran `cargo build` on `1.2.3`.");
    expect(html).toContain('data-tc-file="src/app.rs" data-tc-path data-tc-lines="12-12"');
    expect(html).toContain('<span class="md-chip-label">src/app.rs</span><span class="tc-chip-suffix">:12</span>');
    // A linked file's `#L` lines come along too, for the viewer.
    expect(renderMarkdown("[app](file:///C:/src/app.rs#L12-L40)")).toContain('data-tc-file="C:/src/app.rs" data-tc-lines="12-40"');
    expect(html).toContain("<code>cargo build</code>");
    expect(html).toContain("<code>1.2.3</code>");
  });

  test("Windows paths read with forward slashes; folders get the folder icon", () => {
    const html = renderMarkdown("See `C:\\work\\repo\\` and `C:\\work\\notes.txt`.");
    expect(html).toContain('data-tc-file="C:/work/repo/"');
    expect(html).toContain('data-ico="folder"');
    expect(html).toContain('<span class="md-chip-label">C:/work/notes.txt</span>');
  });

  test("a fence holding one path, and bare drive and home paths in prose", () => {
    expect(renderMarkdown("```\n~/notes/todo.md\n```\n")).toContain('data-tc-file="~/notes/todo.md" data-tc-path');
    expect(renderMarkdown("```sh\n~/notes/todo.md\n```\n")).not.toContain("data-tc-path");
    const prose = renderMarkdown("Saved to C:\\out\\report.pdf. Also ~/plans/q3.md, not a/b.");
    expect(prose).toContain('data-tc-file="C:/out/report.pdf"');
    expect(prose).toContain('data-tc-file="~/plans/q3.md"');
    expect(prose).toContain("report.pdf</span></button>. Also");
    expect(prose).toContain("not a/b.");
  });

  test("URLs are links, not path chips", () => {
    const html = renderMarkdown("`https://example.com/a/b.png` and https://example.com/c.md");
    expect(html).not.toContain("data-tc-path");
  });

  test("the daemon answers for the same paths the chips ask about", () => {
    const md = "Edited `src/app.rs:12`, `C:\\work\\notes.txt` and ~/plans/q3.md.";
    const asked = [...renderMarkdown(md).matchAll(/data-tc-file="([^"]+)"/g)].map((m) => m[1]!);
    expect(asked.sort()).toEqual(mentionedFilePaths(md).sort());
  });
});
