// A sent message drawn as markdown: mentions stay chips in paragraphs, list items and
// tables, and stay as typed in code; plain prose stays plain; nothing from the text becomes live HTML.
import { describe, expect, test } from "bun:test";
import { isPlainUserMarkdown, renderUserMarkdown } from "../src/lib/markdown.ts";
import type { FileRef, ModelInfo } from "../src/lib/protocol.ts";
import { codeRanges, isSlotChar, maskRanges, planUserMarkdown, slotChar, slotIndex, type UserMdContext } from "../src/lib/user-md.ts";

const model = (over: Partial<ModelInfo>): ModelInfo => ({
  id: "m",
  provider: "p",
  transport: "pi-ai",
  displayName: "M",
  agentAlias: "M",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "medium",
  supportsPromptCache: false,
  ...over,
});

const OPUS = model({ id: "opus", provider: "claude-code", displayName: "Opus 5.5", agentAlias: "ClaudeCode", transport: "claude-code" });
const OPUS_H = '@model:"claude-code/opus"';
const SUB_H = '@agent:"sub-a1b2"';
const FILE: FileRef = { label: "src/app.rs", path: "/w/src/app.rs" } as FileRef;

const ctx = (over: Partial<UserMdContext> = {}): UserMdContext => ({
  models: [OPUS],
  subagents: [{ id: "a1b2", createdAt: "2026-01-01T00:00:00Z" }],
  aliases: ["ClaudeCode"],
  files: [FILE],
  macroNames: ["review"],
  mediaNames: ["image #1"],
  ...over,
});

const slotsIn = (html: string) => [...html].filter(isSlotChar).map(slotIndex);

describe("code ranges", () => {
  const texts = (s: string) => codeRanges(s).map((r) => s.slice(r.start, r.end));

  test("inline spans, fences and unclosed fences", () => {
    expect(texts("a `b c` d ``e ` f`` g")).toEqual(["`b c`", "``e ` f``"]);
    expect(texts("```py\nx = 1\n```\nafter")).toEqual(["```py\nx = 1\n```"]);
    expect(texts("text\n~~~\nopen forever")).toEqual(["~~~\nopen forever"]);
    expect(texts("a ` lone tick, then no close")).toEqual([]);
    expect(texts("not \\`code\\` here")).toEqual([]);
  });

  test("a code span never crosses a blank line, and a longer fence closes only with as many", () => {
    expect(texts("a `b\n\nc` d")).toEqual([]);
    expect(texts("````\n```\nstill code\n```\n````\nout")).toEqual(["````\n```\nstill code\n```\n````"]);
  });

  test("masking keeps every offset", () => {
    const s = "go `@Claude` now";
    const masked = maskRanges(s, codeRanges(s));
    expect(masked.length).toBe(s.length);
    expect(masked).not.toContain("@Claude");
  });
});

describe("mentions in markdown", () => {
  test("a pill in a list item and a paragraph becomes a slot, in order", () => {
    const text = `# Plan\n\n- ask ${OPUS_H} about it\n- then ${SUB_H}\n\nthanks @ClaudeCode`;
    const plan = planUserMarkdown(text, ctx());
    expect(plan.slots.map((s) => s.kind)).toEqual(["pill", "pill", "agent"]);
    const first = plan.slots[0]!;
    expect(first.kind === "pill" && first.label).toBe("@Opus 5.5");
    const second = plan.slots[1]!;
    expect(second.kind === "pill" && second.instance).toBe("a1b2");
    const html = renderUserMarkdown(plan.source);
    expect(html).toContain("<h1>Plan</h1>");
    expect(html).toMatch(/<li>ask  about it<\/li>/);
    expect(html).toMatch(/<li>then <\/li>/);
    expect(html).toMatch(/<p>thanks <\/p>/);
    expect(slotsIn(html)).toEqual([0, 1, 2]);
  });

  test("files, macros and media keep their chips inside markdown", () => {
    const text = "**read** @src/app.rs:12-40 then $review and [image #1]";
    const plan = planUserMarkdown(text, ctx());
    expect(plan.slots.map((s) => s.kind)).toEqual(["file", "macro", "media"]);
    expect(renderUserMarkdown(plan.source)).toContain("<strong>read</strong>  then  and ");
  });

  test("a mention in a table cell is a slot", () => {
    const html = renderUserMarkdown(planUserMarkdown("| who |\n|---|\n| @ClaudeCode |", ctx()).source);
    expect(html).toMatch(/<td><\/td>/);
  });

  test("mentions in code spans and fences stay as typed", () => {
    const text = `use \`${OPUS_H}\` or \`@ClaudeCode\`\n\n\`\`\`sh\necho @ClaudeCode ${SUB_H}\n\`\`\`\n\nbut ${OPUS_H} here`;
    const plan = planUserMarkdown(text, ctx());
    // Only the one outside code.
    expect(plan.slots).toHaveLength(1);
    const html = renderUserMarkdown(plan.source);
    expect(html).toContain(`<code>${OPUS_H.replaceAll('"', "&quot;")}</code>`);
    expect(html).toContain("<code>@ClaudeCode</code>");
    // The fence is highlighted (tags between its words); its words are as typed.
    const fenced = /<pre><code[^>]*>(.*?)<\/code><\/pre>/s.exec(html)![1]!.replace(/<[^>]+>/g, "");
    expect(fenced).toBe(`echo @ClaudeCode ${SUB_H.replaceAll('"', "&quot;")}`);
    expect(slotsIn(html)).toEqual([0]);
  });

  test("a mermaid block's text is left alone", () => {
    const text = "```mermaid\ngraph TD\n  A[@ClaudeCode] --> B\n```\n- @ClaudeCode";
    const plan = planUserMarkdown(text, ctx());
    expect(plan.slots).toHaveLength(1);
    const html = renderUserMarkdown(plan.source);
    expect(html).toContain("data-tc-mermaid");
    expect(html).toContain("A[@ClaudeCode] --&gt; B");
  });

  test("handles before a code span don't move it", () => {
    const text = `${OPUS_H} \`x @ClaudeCode y\` ${OPUS_H}`;
    const plan = planUserMarkdown(text, ctx());
    expect(plan.slots).toHaveLength(2);
    expect(renderUserMarkdown(plan.source)).toContain("<code>x @ClaudeCode y</code>");
  });

  test("a mention that ends up in an indented code block says its words again", () => {
    const plan = planUserMarkdown("para\n\n    @ClaudeCode indented", ctx());
    expect(plan.slots[0]!.raw).toBe("@ClaudeCode");
    expect(renderUserMarkdown(plan.source)).toContain("<pre><code> indented");
  });

  test("private-use characters typed by the sender can't pose as slots", () => {
    const plan = planUserMarkdown("hello  there", ctx());
    expect(plan.slots).toHaveLength(0);
    expect(plan.source).not.toContain("");
  });

  test("the slot characters count up from the first private-use one", () => {
    expect(slotChar(0)).toBe("");
    expect(slotIndex(slotChar(7))).toBe(7);
    expect(isSlotChar("a")).toBe(false);
  });
});

describe("plain messages stay plain", () => {
  test.each([
    "hello there",
    "line one\nline two",
    "first\n\nsecond",
    "see src/app.rs please",
    "a * b and snake_case_word",
    "ok #fff00a looks fine",
  ])("%j", (text) => {
    expect(isPlainUserMarkdown(planUserMarkdown(text, ctx()).source)).toBe(true);
  });

  test.each([
    "**bold**",
    "# Title",
    "- one\n- two",
    "1. one\n2. two",
    "use `code`",
    "```py\nx\n```",
    "> quoted",
    "| a |\n|---|\n| b |",
    "[link](https://example.com)",
    "visit https://example.com now",
  ])("%j is markdown", (text) => {
    expect(isPlainUserMarkdown(planUserMarkdown(text, ctx()).source)).toBe(false);
  });

  test("a mention alone is still plain", () => {
    expect(isPlainUserMarkdown(planUserMarkdown(`${OPUS_H} hi`, ctx()).source)).toBe(true);
  });
});

describe("a sent message can't smuggle HTML or agent chips", () => {
  const PAYLOADS = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    '[x](javascript:alert(1))',
    "[x](JaVaScRiPt:alert(1))",
    '<a href="javascript:alert(1)">x</a>',
    "<svg onload=alert(1)></svg>",
    "![x](javascript:alert(1))",
    '[a"><img src=x onerror=alert(1)>](https://x.example)',
  ];
  for (const md of PAYLOADS) {
    test(JSON.stringify(md), () => {
      const html = renderUserMarkdown(planUserMarkdown(md, ctx()).source);
      expect(html).not.toMatch(/<(?:script|img|iframe|object|embed)\b/i);
      expect(html.replace(/"[^"]*"/g, '""')).not.toMatch(/<[^>]+\son[a-z]+\s*=/i);
      for (const m of html.matchAll(/\shref="([^"]*)"/g)) expect(m[1]).toMatch(/^(?:https?:\/\/|mailto:)/i);
    });
  }

  test("reply, prompt and script links are the agent's, not a message's", () => {
    const html = renderUserMarkdown('[Go]("delete it") [P](Set {a|*b}.) [S](./run.sh --x)');
    expect(html).not.toMatch(/data-tc-(?:reply|prompt|script)/);
  });

  test("web links still work", () => {
    expect(renderUserMarkdown("[x](https://x.example/a)")).toContain('href="https://x.example/a"');
  });
});
