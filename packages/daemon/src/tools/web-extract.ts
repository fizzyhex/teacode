import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

export interface ExtractOptions {
  /** Final URL of the page, used to resolve relative links. */
  url?: string;
  /** Optional focus query to keep only the most relevant sections. */
  focus?: string;
  /** Maximum output characters (default: 16000, or 12000 when focus is set). */
  maxChars?: number;
}

const NOISE_SELECTOR = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "object",
  "embed",
  "nav",
  "footer",
  "[role='navigation']",
  "[role='contentinfo']",
  "[aria-hidden='true']",
  "[hidden]",
  "[id*='onetrust' i]",
  "[id*='cookiebot' i]",
  "[id*='cookie-banner' i]",
  "[class*='cookie-banner' i]",
  "[class*='cookie-consent' i]",
].join(",");

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "aside",
  "blockquote",
  "figure",
  "figcaption",
  "address",
  "details",
  "summary",
]);

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "have",
  "has",
  "not",
  "but",
  "you",
  "your",
  "all",
  "any",
  "can",
  "what",
  "how",
  "when",
  "where",
  "who",
  "about",
]);

function resolveUrl(href: string, baseUrl?: string): string | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || /^javascript:/i.test(trimmed) || /^data:/i.test(trimmed)) {
    return null;
  }
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

function cleanInline(text: string): string {
  return text.replace(/\s+/g, " ");
}

function renderTable(table: any, baseUrl?: string): string {
  const rows: string[][] = [];
  const trs = table.querySelectorAll("tr");
  for (const tr of trs) {
    // Skip nested tables' rows if any
    if (tr.closest("table") !== table) continue;
    const cells: string[] = [];
    for (const cell of tr.children ?? []) {
      const tag = String(cell.tagName ?? "").toLowerCase();
      if (tag !== "th" && tag !== "td") continue;
      const text = renderChildren(cell, baseUrl, 0)
        .replace(/\s*\n\s*/g, " ")
        .replace(/\|/g, "\\|")
        .trim();
      cells.push(text);
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount === 0) return "";
  const pad = (r: string[]) => {
    const out = r.slice(0, colCount);
    while (out.length < colCount) out.push("");
    return `| ${out.join(" | ")} |`;
  };
  const header = pad(rows[0]!);
  const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
  const body = rows.slice(1).map(pad);
  return `\n\n${[header, sep, ...body].join("\n")}\n\n`;
}

function renderNode(node: any, baseUrl?: string, listDepth = 0): string {
  if (!node) return "";
  // Text node (nodeType === 3)
  if (node.nodeType === 3) {
    return cleanInline(node.nodeValue ?? "");
  }
  // Element node (nodeType === 1)
  if (node.nodeType !== 1) return "";

  const tag = String(node.tagName ?? "").toLowerCase();
  if (tag === "script" || tag === "style" || tag === "noscript" || tag === "svg" || tag === "template") {
    return "";
  }
  if (tag === "br") return "\n";
  if (tag === "hr") return "\n\n---\n\n";

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = renderChildren(node, baseUrl, listDepth).replace(/\s+/g, " ").trim();
    return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "";
  }

  if (tag === "a") {
    const label = renderChildren(node, baseUrl, listDepth).replace(/\s+/g, " ").trim();
    const href = node.getAttribute?.("href") ?? "";
    const resolved = resolveUrl(href, baseUrl);
    if (!resolved) return label;
    if (!label) return "";
    if (label === resolved) return resolved;
    return `[${label}](${resolved})`;
  }

  if (tag === "pre") {
    const code = (node.textContent ?? "").trim();
    return code ? `\n\n\`\`\`\n${code}\n\`\`\`\n\n` : "";
  }

  if (tag === "code") {
    const code = (node.textContent ?? "").trim();
    return code ? `\`${code}\`` : "";
  }

  if (tag === "strong" || tag === "b") {
    const inner = renderChildren(node, baseUrl, listDepth).trim();
    return inner ? `**${inner}**` : "";
  }

  if (tag === "table") {
    return renderTable(node, baseUrl);
  }

  if (tag === "ul" || tag === "ol") {
    const items: string[] = [];
    let idx = 1;
    for (const child of node.childNodes ?? []) {
      if (child.nodeType === 1 && String(child.tagName ?? "").toLowerCase() === "li") {
        const prefix = tag === "ol" ? `${idx++}. ` : "- ";
        const indent = "  ".repeat(listDepth);
        const body = renderChildren(child, baseUrl, listDepth + 1)
          .replace(/\n{2,}/g, "\n")
          .trim();
        if (body) items.push(`${indent}${prefix}${body}`);
      }
    }
    return items.length > 0 ? `\n\n${items.join("\n")}\n\n` : "";
  }

  if (tag === "dl") {
    const lines: string[] = [];
    let currentTerm = "";
    for (const child of node.childNodes ?? []) {
      if (child.nodeType !== 1) continue;
      const ctag = String(child.tagName ?? "").toLowerCase();
      if (ctag === "dt") {
        if (currentTerm) lines.push(`**${currentTerm}**`);
        currentTerm = renderChildren(child, baseUrl, listDepth).replace(/\s+/g, " ").trim();
      } else if (ctag === "dd") {
        const val = renderChildren(child, baseUrl, listDepth).replace(/\s+/g, " ").trim();
        if (currentTerm && val) {
          lines.push(`**${currentTerm}**: ${val}`);
          currentTerm = "";
        } else if (val) {
          lines.push(val);
        }
      }
    }
    if (currentTerm) lines.push(`**${currentTerm}**`);
    return lines.length > 0 ? `\n\n${lines.join("\n")}\n\n` : "";
  }

  const inner = renderChildren(node, baseUrl, listDepth);
  if (BLOCK_TAGS.has(tag)) {
    const trimmed = inner.trim();
    return trimmed ? `\n\n${trimmed}\n\n` : "";
  }
  return inner;
}

function renderChildren(node: any, baseUrl?: string, listDepth = 0): string {
  let out = "";
  for (const child of node.childNodes ?? []) {
    out += renderNode(child, baseUrl, listDepth);
  }
  return out;
}

function normalizeMarkdown(md: string): string {
  return md
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, (m) => (m.startsWith("\n  ") ? m : "\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function domToMarkdown(root: any, baseUrl?: string): string {
  return normalizeMarkdown(renderNode(root, baseUrl, 0));
}

export function applyFocusFilter(markdown: string, focus: string, maxChars: number): string {
  const cleanFocus = focus.trim();
  if (!cleanFocus || markdown.length <= Math.min(3_500, maxChars)) {
    return markdown;
  }

  const lowerFocus = cleanFocus.toLowerCase();
  const tokens = [
    ...new Set(
      lowerFocus
        .split(/[^a-z0-9£$€%+-]+/i)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !STOPWORDS.has(t)),
    ),
  ];
  if (tokens.length === 0) return markdown;

  // Split into heading-delimited sections, then subdivide huge sections by paragraphs.
  const rawSections = markdown.split(/\n(?=#{1,6}\s)/);
  const chunks: Array<{ index: number; text: string; heading: string }> = [];
  let idx = 0;
  for (const sec of rawSections) {
    const trimmed = sec.trim();
    if (!trimmed) continue;
    const firstLine = trimmed.split("\n", 1)[0] ?? "";
    const heading = /^#{1,6}\s/.test(firstLine) ? firstLine : "";
    if (trimmed.length <= 2_400) {
      chunks.push({ index: idx++, text: trimmed, heading });
    } else {
      const paras = trimmed.split(/\n{2,}/);
      let buf = "";
      for (const p of paras) {
        if (buf.length + p.length + 2 > 1_800 && buf.length > 0) {
          chunks.push({ index: idx++, text: buf.trim(), heading });
          buf = p;
        } else {
          buf = buf ? `${buf}\n\n${p}` : p;
        }
      }
      if (buf.trim()) chunks.push({ index: idx++, text: buf.trim(), heading });
    }
  }

  if (chunks.length <= 1) return markdown;

  const scored = chunks.map((c) => {
    const lower = c.text.toLowerCase();
    const lowerHeading = c.heading.toLowerCase();
    let score = 0;
    let distinct = 0;
    if (lower.includes(lowerFocus)) score += 10;
    for (const tok of tokens) {
      let count = 0;
      let pos = 0;
      while ((pos = lower.indexOf(tok, pos)) !== -1) {
        count++;
        pos += tok.length;
        if (count >= 6) break;
      }
      if (count > 0) {
        distinct++;
        score += 3 + count;
        if (lowerHeading.includes(tok)) score += 4;
      }
    }
    score += distinct * 2;
    return { ...c, score };
  });

  const maxScore = Math.max(...scored.map((s) => s.score));
  if (maxScore === 0) {
    return `[focus: no direct matches for "${cleanFocus}", showing page start]\n\n${markdown}`;
  }

  // Always keep chunk 0 (title/intro, capped to 800 chars) plus highest-scoring chunks in original order.
  const selected = new Set<number>([0]);
  const introLen = Math.min(chunks[0]!.text.length, 800);
  let used = introLen;

  const ranked = scored
    .filter((s) => s.index > 0 && s.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);

  for (const item of ranked) {
    if (used + item.text.length + 10 > maxChars) continue;
    selected.add(item.index);
    used += item.text.length + 10;
    if (used >= maxChars * 0.92) break;
  }

  const ordered = [...selected].sort((a, b) => a - b);
  const parts: string[] = [];
  let prev = -1;
  for (const i of ordered) {
    if (prev >= 0 && i > prev + 1) parts.push("[...]");
    const text = i === 0 && chunks[0]!.text.length > 800 ? `${chunks[0]!.text.slice(0, 800).trimEnd()}…` : chunks[i]!.text;
    parts.push(text);
    prev = i;
  }

  return parts.join("\n\n");
}

/**
 * Extracts clean, structured Markdown from HTML using linkedom + Readability
 * (with automatic fallback to `<main>`/`<body>` when Readability strips too much,
 * such as on venue homepages, directories, or listing pages).
 */
export function extractReadableMarkdown(html: string, opts: ExtractOptions = {}): string {
  const maxChars = opts.maxChars ?? (opts.focus?.trim() ? 12_000 : 16_000);
  const { document } = parseHTML(html);
  const title = (document.querySelector("title")?.textContent ?? "").replace(/\s+/g, " ").trim();

  // Strip noise elements from the working DOM before measuring full content.
  for (const el of document.querySelectorAll(NOISE_SELECTOR)) {
    el.remove();
  }

  const mainRoot = document.querySelector("main, [role='main']") ?? document.body ?? document.documentElement;
  const fullMd = mainRoot ? domToMarkdown(mainRoot, opts.url) : "";

  let chosenMd = fullMd;

  // Try Mozilla Readability on a fresh parse; keep it only if it preserves a healthy fraction
  // of the page's content (avoids stripping hours/menus/tables on non-article pages).
  try {
    const { document: rDoc } = parseHTML(html);
    const parsed = new Readability(rDoc as unknown as Document).parse();
    if (parsed?.content) {
      const { document: artDoc } = parseHTML(parsed.content);
      const artMd = artDoc.body ? domToMarkdown(artDoc.body, opts.url) : "";
      if (artMd.length >= 300 && (fullMd.length === 0 || artMd.length >= fullMd.length * 0.45)) {
        chosenMd = artMd;
      }
    }
  } catch {
    // Fall back to cleaned DOM markdown
  }

  if (title && !chosenMd.toLowerCase().includes(title.toLowerCase().slice(0, 40))) {
    chosenMd = `# ${title}\n\n${chosenMd}`;
  }

  if (opts.focus?.trim()) {
    chosenMd = applyFocusFilter(chosenMd, opts.focus, maxChars);
  }

  if (chosenMd.length > maxChars) {
    return `${chosenMd.slice(0, maxChars).trimEnd()}\n\n[truncated]`;
  }
  return chosenMd;
}
