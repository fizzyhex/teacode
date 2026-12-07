// Reply markdown from an agent must never become a link to a dangerous scheme,
// a network share, or live HTML. The desktop client mirrors these rules
// (crates/teacode-ui file_chips::safe_web_url).
import { describe, expect, test } from "bun:test";
import { renderMarkdown } from "../src/lib/markdown.ts";

const PAYLOADS = [
  "[x](javascript:alert(1))",
  "[x](JaVaScRiPt:alert(1))",
  "[x](java\tscript:alert(1))",
  "[x](&#106;avascript:alert(1))",
  "[x](data:text/html,<script>alert(1)</script>)",
  "[x](vbscript:msgbox)",
  "<javascript:alert(1)>",
  "[x](//evil.example)",
  "[x](\\\\evil\\share\\a.exe)",
  "[x](/\\evil\\share\\a.exe)",
  "[x](file:////evil/share/a.exe)",
  "[x](/%5Cevil%5Cshare%5Ca.exe)",
  "[x](ms-settings:)",
  "[x](search-ms:query=a)",
  "[x](ms-msdt:/id)",
  '![a](x.png" onerror="alert(1))',
  '[a"><img src=x onerror=alert(1)>](https://x.example)',
  "`#ff0000;background:url(//evil)`",
  "rgb(1,2,3);background:url(//evil)",
  '[x](www.evil.example"onmouseover="alert(1))',
  "<svg onload=alert(1)><script>alert(1)</script></svg>",
  "[x](<javascript:alert(1)>)",
  "[x](file:javascript:alert(1))",
  "[x](mailto:a@b.example?body=<script>)",
];

/** Every attribute value of `name` in the rendered HTML. */
function attrs(html: string, name: string): string[] {
  return [...html.matchAll(new RegExp(`\\s${name}="([^"]*)"`, "g"))].map((m) => m[1]!);
}

describe("agent markdown can't smuggle links or script", () => {
  for (const md of PAYLOADS) {
    test(JSON.stringify(md), () => {
      const html = renderMarkdown(md);
      // Only web and mail links are links.
      for (const href of attrs(html, "href")) expect(href).toMatch(/^(?:https?:\/\/|mailto:)/i);
      // No live HTML from the reply: tags and handlers stay escaped text.
      expect(html).not.toMatch(/<(?:script|img|iframe|object|embed)\b/i);
      // (Attribute values hold escaped text, so look at the tags without them.)
      expect(html.replace(/"[^"]*"/g, '""')).not.toMatch(/<[^>]+\son[a-z]+\s*=/i);
      // No file chip names a network share.
      for (const file of attrs(html, "data-tc-file")) expect(file.replaceAll("\\", "/")).not.toMatch(/^\/\//);
    });
  }

  test("safe links still render", () => {
    expect(attrs(renderMarkdown("[x](https://x.example/a)"), "href")).toEqual(["https://x.example/a"]);
    expect(attrs(renderMarkdown("[x](mailto:a@b.example)"), "href")).toEqual(["mailto:a@b.example"]);
  });
});
