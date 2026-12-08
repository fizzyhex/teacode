import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { GRAMMAR_DIR } from "../grammars.ts";
import {
  canonicalLang,
  canUpgrade,
  highlightToHtml,
  kindForCapture,
  setTreeHighlighter,
  sniffOutputLang,
  tokensNow,
  upgradeHighlight,
} from "../src/lib/highlight.ts";
import { isMermaidFence, PELE_THEME, renderMermaid, themed } from "../src/lib/mermaid.ts";
import { renderMarkdown } from "../src/lib/markdown.ts";
import { createTreeHighlighter } from "../src/lib/treesitter.ts";

const QUERY_DIR = path.resolve(import.meta.dir, "..", "..", "..", "assets", "highlight", "queries");
const RUNTIME = path.join(path.dirname(Bun.resolveSync("web-tree-sitter", path.resolve(import.meta.dir, ".."))), "tree-sitter.wasm");
const haveGrammars = existsSync(path.join(GRAMMAR_DIR, "tree-sitter-python.wasm"));

describe("languages", () => {
  test("maps fence aliases to the shared grammars", () => {
    expect(canonicalLang("py")).toBe("python");
    expect(canonicalLang("js")).toBe("javascript");
    expect(canonicalLang("sh")).toBe("bash");
    expect(canonicalLang("zsh")).toBe("bash");
    expect(canonicalLang("shell")).toBe("bash");
    expect(canonicalLang("console")).toBe("bash");
    expect(canonicalLang("ps1")).toBe("powershell");
    expect(canonicalLang("yml")).toBe("yaml");
    expect(canonicalLang("C#")).toBe("c_sharp");
    expect(canonicalLang("rust,ignore")).toBe("rust");
    expect(canonicalLang("Python title=x.py")).toBe("python");
    expect(canonicalLang("luau")).toBe("luau");
    expect(canonicalLang("brainfuck")).toBeNull();
    expect(canonicalLang("")).toBeNull();
  });

  test("SQL and C# use the shared keyword fallback (as the desktop does)", () => {
    const kindOf = (toks: Array<[string | null, string]>, text: string) => toks.find(([, t]) => t.trim() === text)?.[0] ?? null;
    const code = "select name, 'it''s' -- why\nFROM users WHERE id = 42 AND count(x) IS NULL;";
    const sql = tokensNow("sql", code);
    expect(sql.map(([, t]) => t).join("")).toBe(code);
    expect(kindOf(sql, "select")).toBe("keyword");
    expect(kindOf(sql, "FROM")).toBe("keyword");
    expect(kindOf(sql, "'it''s'")).toBe("string");
    expect(kindOf(sql, "-- why")).toBe("comment");
    expect(kindOf(sql, "42")).toBe("number");
    expect(kindOf(sql, "count")).toBe("function");
    expect(kindOf(sql, "NULL")).toBe("number");
    expect(kindOf(sql, "users")).toBeNull();
    const cs = tokensNow("cs", 'public class A { string X() => "a\\"b"; } // done');
    expect(kindOf(cs, "public")).toBe("keyword");
    expect(kindOf(cs, "string")).toBe("type");
    expect(kindOf(cs, '"a\\"b"')).toBe("string");
    expect(kindOf(cs, "// done")).toBe("comment");
  });

  test("names a capture's colour by its most specific palette entry", () => {
    expect(kindForCapture("keyword")).toBe("keyword");
    expect(kindForCapture("keyword.function")).toBe("keyword");
    expect(kindForCapture("string.escape")).toBe("number");
    expect(kindForCapture("function.method.call")).toBe("function");
    expect(kindForCapture("diff.plus")).toBe("added");
    expect(kindForCapture("variable")).toBeNull();
  });

  test("sniffs JSON and diffs in command output", () => {
    expect(sniffOutputLang("cat x.json", '{"a": [1, 2]}')).toBe("json");
    expect(sniffOutputLang("rg --json x", '{"type":"begin"}\n{"type":"end"}\n')).toBe("json");
    expect(sniffOutputLang("git diff", "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n")).toBe("diff");
    expect(sniffOutputLang("ls", "a.txt\nb.txt\n")).toBeNull();
    expect(sniffOutputLang("echo", "{not json")).toBeNull();
  });

  test("falls back to the regex highlighter, and plain text past the cap", () => {
    expect(highlightToHtml("rust", "fn main() {}")).toContain('<span class="hl-keyword">fn</span>');
    expect(highlightToHtml("python", "a < b")).toBe("a &lt; b");
    expect(tokensNow("python", "x".repeat(300 * 1024))).toEqual([[null, "x".repeat(300 * 1024)]]);
  });
});

describe.skipIf(!haveGrammars)("tree-sitter", () => {
  const tree = createTreeHighlighter(
    async (file) =>
      file.endsWith(".scm") ? readFile(path.join(QUERY_DIR, file), "utf8") : new Uint8Array(await readFile(path.join(GRAMMAR_DIR, file))),
    () => new Uint8Array(require("node:fs").readFileSync(RUNTIME)),
  );
  afterAll(() => setTreeHighlighter(null));

  test("colours python like the desktop", async () => {
    const tokens = (await tree.highlight("python", "tree-sitter-python.wasm", 'def greet(name):\n    return f"hi {name}"  # say hi\n'))!;
    expect(tokens.map(([, t]) => t).join("")).toBe('def greet(name):\n    return f"hi {name}"  # say hi\n');
    const kindOf = (text: string) => tokens.find(([, t]) => t === text)?.[0];
    expect(kindOf("def")).toBe("keyword");
    expect(kindOf("greet")).toBe("function");
    expect(kindOf("return")).toBe("keyword");
    expect(kindOf("# say hi")).toBe("comment");
  });

  test("colours diffs and luau", async () => {
    const diff = (await tree.highlight("diff", "tree-sitter-diff.wasm", "@@ -1 +1 @@\n-old\n+new\n"))!;
    expect(diff.find(([, t]) => t.includes("-old"))?.[0]).toBe("removed");
    expect(diff.find(([, t]) => t.includes("+new"))?.[0]).toBe("added");
    const luau = (await tree.highlight("luau", "tree-sitter-luau.wasm", "local x: number = 1"))!;
    expect(luau.find(([, t]) => t === "local")?.[0]).toBe("keyword");
    expect(luau.find(([, t]) => t === "1")?.[0]).toBe("number");
  });

  test("upgrades rendered blocks once a grammar has loaded", async () => {
    setTreeHighlighter(tree);
    const code = "SELECT 1; package main\nfunc main() {}";
    expect(canUpgrade("go", code)).toBe(true);
    expect(await upgradeHighlight("go", code)).toBe(true);
    expect(canUpgrade("go", code)).toBe(false);
    expect(highlightToHtml("go", code)).toContain('<span class="hl-keyword">func</span>');
    // No grammar in the browser for SQL: stays as it was.
    expect(await upgradeHighlight("sql", "SELECT 1")).toBe(false);
  });
});

describe("mermaid", () => {
  test("detects mermaid fences", () => {
    expect(isMermaidFence("mermaid")).toBe(true);
    expect(isMermaidFence("Mermaid title=x")).toBe(true);
    expect(isMermaidFence("mmd")).toBe(false);
    expect(isMermaidFence("")).toBe(false);
  });

  test("leaves a placeholder carrying the source, not a code block", () => {
    const html = renderMarkdown("```mermaid\nflowchart LR\n  A --> B\n```\n");
    expect(html).toContain('class="md-code md-mermaid"');
    expect(html).toContain('data-tc-mermaid="flowchart LR\n  A --&gt; B"');
    expect(html).not.toContain("<pre>");
  });

  test("other fences carry their language for the Tree-sitter upgrade", () => {
    expect(renderMarkdown("```py\nx = 1\n```\n")).toContain('<code data-hl="py">');
    expect(renderMarkdown("```\nx = 1\n```\n")).not.toContain("data-hl");
  });

  test("writes the palette into the SVG's root style and fixes its size", () => {
    const out = themed('<svg id="m" width="100%" style="max-width:100%" viewBox="0 0 320.5 180">…</svg>', 320.5, 180);
    expect(out.width).toBe(321);
    expect(out.height).toBe(180);
    expect(out.svg).toContain('width="321" height="180">');
    expect(out.svg).not.toContain('width="100%"');
    expect(out.svg).toContain(`style="--pele-bg:${PELE_THEME["--pele-bg"]};`);
    expect(out.svg).toContain(";max-width:100%\"");
    // Without a style of its own, it gets one.
    expect(themed('<svg viewBox="0 0 1 1"></svg>', 1, 1).svg).toContain('style="--pele-bg:');
  });

  test("draws the common diagram kinds with Pele, in teacode's colours", async () => {
    const sources = {
      flowchart: "flowchart LR\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]",
      sequence: "sequenceDiagram\n  Alice->>Bob: Hi\n  Bob-->>Alice: Hello",
      class: "classDiagram\n  Animal <|-- Dog\n  Animal : +name",
      state: "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy",
      gantt: "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Task :a1, 2024-01-01, 5d",
    };
    for (const [kind, code] of Object.entries(sources)) {
      const d = await renderMermaid(code);
      expect(d.svg.startsWith("<svg"), kind).toBe(true);
      expect(d.svg, kind).toContain("--pele-surface:#141416");
      expect(d.width, kind).toBeGreaterThan(0);
      expect(d.height, kind).toBeGreaterThan(0);
      expect(d.svg, kind).not.toContain("<script");
    }
  });

  test("rejects what Pele can't draw, so the source is shown instead", async () => {
    await expect(renderMermaid("flowchart LR\n  A -->")).rejects.toThrow();
    await expect(renderMermaid("not a diagram at all")).rejects.toThrow();
  });
});
