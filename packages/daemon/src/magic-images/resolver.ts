import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OpenverseClient, type OpenverseImageResult } from "./openverse.ts";

export const MAGIC_IMAGE_PREFIX = "✨";
export const MAX_ORIGINAL_LONG_SIDE = 1600;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB safety cap
export const MAGIC_RESOLVE_CONCURRENCY = 4;
export const MAGIC_ITEM_TIMEOUT_MS = 5000;
export const ORIGINAL_DOWNLOAD_TIMEOUT_MS = 3500;
export const THUMBNAIL_HEAD_START_MS = 1200;

export interface MagicImageMatch {
  /** Full match string, e.g. `![Red kite](✨red kite flying)` */
  raw: string;
  /** Start offset in the source markdown. */
  start: number;
  /** End offset in the source markdown (exclusive). */
  end: number;
  /** Alt text from inside `[...]` (may be empty). */
  alt: string;
  /** Search words after `✨` (trimmed). */
  query: string;
}

export interface MagicImageFailure {
  query: string;
  reason: "no_results" | "rate_limited" | "download_failed" | "error";
}

export interface MagicResolveResult {
  content: string;
  changed: boolean;
  resolvedCount: number;
  failures: MagicImageFailure[];
  apiCalls: number;
  cacheHits: number;
  durationMs: number;
}

/** Fast check before running the full parser. */
export function hasMagicImageSyntax(markdown: string): boolean {
  return markdown.includes("](✨") || markdown.includes("]( ✨");
}

/**
 * Find all `![alt](✨query)` occurrences outside fenced code blocks and inline code spans.
 * Spaces are allowed inside `(✨...)`; balanced parentheses inside the query are supported.
 */
export function findMagicImages(markdown: string): MagicImageMatch[] {
  const matches: MagicImageMatch[] = [];
  const len = markdown.length;
  let i = 0;
  let lineStart = true;

  while (i < len) {
    // Skip fenced code blocks (``` or ~~~) at line starts.
    if (lineStart) {
      let ws = i;
      while (ws < len && (markdown[ws] === " " || markdown[ws] === "\t") && ws - i < 4) ws++;
      const ch = markdown[ws];
      if (ch === "`" || ch === "~") {
        let fenceLen = 0;
        while (ws + fenceLen < len && markdown[ws + fenceLen] === ch) fenceLen++;
        if (fenceLen >= 3) {
          // Advance to end of opening fence line
          let nl = markdown.indexOf("\n", ws + fenceLen);
          if (nl < 0) break;
          i = nl + 1;
          // Scan until closing fence of at least fenceLen of same char
          while (i < len) {
            let cws = i;
            while (cws < len && (markdown[cws] === " " || markdown[cws] === "\t") && cws - i < 4) cws++;
            let closeLen = 0;
            while (cws + closeLen < len && markdown[cws + closeLen] === ch) closeLen++;
            const lineEnd = markdown.indexOf("\n", i);
            const rest = markdown.slice(cws + closeLen, lineEnd < 0 ? len : lineEnd).trim();
            i = lineEnd < 0 ? len : lineEnd + 1;
            if (closeLen >= fenceLen && rest === "") break;
          }
          lineStart = true;
          continue;
        }
      }
    }

    const c = markdown[i]!;
    if (c === "\n") {
      lineStart = true;
      i++;
      continue;
    }

    // Skip inline code spans (`...`)
    if (c === "`") {
      let ticks = 0;
      while (i + ticks < len && markdown[i + ticks] === "`") ticks++;
      const closer = markdown.indexOf("`".repeat(ticks), i + ticks);
      if (closer >= 0) {
        i = closer + ticks;
        lineStart = false;
        continue;
      }
    }

    // Match ![alt](✨query)
    if (c === "!" && markdown[i + 1] === "[") {
      const altStart = i + 2;
      let altEnd = altStart;
      let bracketDepth = 1;
      while (altEnd < len && bracketDepth > 0) {
        const ac = markdown[altEnd]!;
        if (ac === "\\" && altEnd + 1 < len) {
          altEnd += 2;
          continue;
        }
        if (ac === "\n") break;
        if (ac === "[") bracketDepth++;
        else if (ac === "]") bracketDepth--;
        if (bracketDepth > 0) altEnd++;
      }

      if (bracketDepth === 0 && markdown[altEnd + 1] === "(") {
        const targetStart = altEnd + 2;
        let t = targetStart;
        let parenDepth = 1;
        while (t < len && parenDepth > 0) {
          const tc = markdown[t]!;
          if (tc === "\\" && t + 1 < len) {
            t += 2;
            continue;
          }
          if (tc === "\n") break;
          if (tc === "(") parenDepth++;
          else if (tc === ")") parenDepth--;
          if (parenDepth > 0) t++;
        }

        if (parenDepth === 0) {
          const rawTarget = markdown.slice(targetStart, t).trim();
          if (rawTarget.startsWith(MAGIC_IMAGE_PREFIX)) {
            const query = rawTarget.slice(MAGIC_IMAGE_PREFIX.length).trim();
            if (query) {
              matches.push({
                raw: markdown.slice(i, t + 1),
                start: i,
                end: t + 1,
                alt: markdown.slice(altStart, altEnd).trim(),
                query,
              });
              i = t + 1;
              lineStart = false;
              continue;
            }
          }
        }
      }
    }

    lineStart = false;
    i++;
  }

  return matches;
}

/** Format the credit line (`<sub>...</sub>`) for an Openverse image result. */
export function formatCreditLine(image: OpenverseImageResult): string {
  const licence = (image.license ?? "").trim().toLowerCase();
  const version = (image.license_version ?? "").trim();
  const sourceUrl =
    typeof image.foreign_landing_url === "string" && /^https?:\/\//i.test(image.foreign_landing_url)
      ? image.foreign_landing_url.trim()
      : null;
  const sourceLink = sourceUrl ? `[source](${sourceUrl})` : null;

  if (licence === "cc0" || licence === "pdm") {
    return sourceLink ? `<sub>Public domain · ${sourceLink}</sub>` : `<sub>Public domain</sub>`;
  }

  const parts: string[] = [];
  const title = cleanCreditText(image.title);
  const creator = cleanCreditText(image.creator);

  if (title && creator) {
    parts.push(`"${title}" by ${creator}`);
  } else if (title) {
    parts.push(`"${title}"`);
  } else if (creator) {
    parts.push(`Photo by ${creator}`);
  }

  if (licence) {
    const ccLabel = `CC ${licence.toUpperCase()}${version ? ` ${version}` : ""}`;
    if (parts.length > 0) {
      parts[parts.length - 1] = `${parts[parts.length - 1]}, ${ccLabel}`;
    } else {
      parts.push(ccLabel);
    }
  }

  const head = parts.join(" ").trim() || "Openverse image";
  return sourceLink ? `<sub>${head} · ${sourceLink}</sub>` : `<sub>${head}</sub>`;
}

function cleanCreditText(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** Infer image file extension from Content-Type header, Openverse `filetype`, or URL. */
export function inferImageExtension(contentType: string | null, image: OpenverseImageResult): string {
  const ct = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  if (ct === "image/jpeg" || ct === "image/jpg") return "jpg";
  if (ct === "image/png") return "png";
  if (ct === "image/webp") return "webp";
  if (ct === "image/gif") return "gif";

  const ft = (image.filetype ?? "").trim().toLowerCase().replace(/^\./, "");
  if (ft === "jpeg" || ft === "jpg") return "jpg";
  if (ft === "png" || ft === "webp" || ft === "gif") return "png" === ft ? "png" : ft;

  const urlExt = /\.([a-z0-9]{3,4})(?:[?#]|$)/i.exec(image.url)?.[1]?.toLowerCase();
  if (urlExt === "jpeg" || urlExt === "jpg") return "jpg";
  if (urlExt === "png" || urlExt === "webp" || urlExt === "gif") return urlExt;
  return "jpg";
}

/** Download an image into `<sessionChatDir>/magic/<hash>.<ext>`, racing slow original hosts against Openverse's thumbnail proxy. */
export async function downloadMagicImage(
  image: OpenverseImageResult,
  opts: {
    sessionChatDir: string;
    displayPrefix: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    originalTimeoutMs?: number;
    headStartMs?: number;
  },
): Promise<{ filePath: string; displayPath: string } | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const thumbTimeoutMs = opts.timeoutMs ?? MAGIC_ITEM_TIMEOUT_MS;
  const originalTimeoutMs = opts.originalTimeoutMs ?? Math.min(ORIGINAL_DOWNLOAD_TIMEOUT_MS, thumbTimeoutMs);
  const headStartMs = opts.headStartMs ?? THUMBNAIL_HEAD_START_MS;

  const longSide = Math.max(image.width ?? 0, image.height ?? 0);
  const hasThumbnail =
    typeof image.thumbnail === "string" &&
    /^https?:\/\//i.test(image.thumbnail) &&
    image.thumbnail !== image.url;

  const fetchOne = async (
    candidateUrl: string,
    limitMs: number,
  ): Promise<{ buf: Buffer; ct: string | null } | null> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), limitMs);
    try {
      const res = await fetchImpl(candidateUrl, {
        headers: {
          Accept: "image/*,*/*;q=0.8",
          "User-Agent": "teacode/magic-images",
        },
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const ct = res.headers.get("content-type");
      if (ct && !ct.toLowerCase().startsWith("image/")) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) return null;
      return { buf, ct };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  let fetched: { buf: Buffer; ct: string | null } | null = null;

  // Very large originals (>1600px) prefer Openverse's thumbnail proxy first.
  if (longSide > MAX_ORIGINAL_LONG_SIDE && hasThumbnail) {
    fetched = await fetchOne(image.thumbnail!, thumbTimeoutMs);
    if (!fetched) fetched = await fetchOne(image.url, originalTimeoutMs);
  } else if (hasThumbnail) {
    // Give the original host a short head start; if it's slow or fails, race it against Openverse's thumbnail proxy.
    fetched = await new Promise<{ buf: Buffer; ct: string | null } | null>((resolve) => {
      let settled = false;
      let pending = 1;
      let thumbStarted = false;
      let headStartTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = (val: { buf: Buffer; ct: string | null } | null) => {
        if (settled) return;
        if (val) {
          settled = true;
          if (headStartTimer) clearTimeout(headStartTimer);
          resolve(val);
          return;
        }
        pending--;
        if (!thumbStarted) {
          startThumb();
        } else if (pending <= 0) {
          settled = true;
          if (headStartTimer) clearTimeout(headStartTimer);
          resolve(null);
        }
      };

      const startThumb = () => {
        if (settled || thumbStarted) return;
        thumbStarted = true;
        if (headStartTimer) {
          clearTimeout(headStartTimer);
          headStartTimer = null;
        }
        pending++;
        void fetchOne(image.thumbnail!, thumbTimeoutMs).then(finish);
      };

      headStartTimer = setTimeout(startThumb, headStartMs);
      void fetchOne(image.url, originalTimeoutMs).then(finish);
    });
  } else {
    fetched = await fetchOne(image.url, originalTimeoutMs);
  }

  if (!fetched) return null;

  const ext = inferImageExtension(fetched.ct, image);
  const hash = createHash("sha256").update(fetched.buf).digest("hex").slice(0, 16);
  const magicDir = join(opts.sessionChatDir, "magic");
  await mkdir(magicDir, { recursive: true });
  const fileName = `${hash}.${ext}`;
  const filePath = join(magicDir, fileName);
  await writeFile(filePath, fetched.buf);
  const displayPath = `${opts.displayPrefix.replace(/\/+$/, "")}/magic/${fileName}`;
  return { filePath, displayPath };
}

/** Build the informational failure note sent to the agent when one or more magic images fail. */
export function magicImagesFailureNote(failures: readonly MagicImageFailure[]): string | null {
  if (failures.length === 0) return null;
  const lines = failures.map((f) =>
    f.reason === "rate_limited"
      ? `No image found for ✨${f.query} (Openverse rate limit reached), so it was left out.`
      : `No image found for ✨${f.query}, so it was left out.`,
  );
  return lines.join("\n");
}

/**
 * Resolve all `![alt](✨query)` links in `markdown`.
 * - Runs up to `MAGIC_RESOLVE_CONCURRENCY` resolutions in parallel.
 * - Replaces resolved links with local `~/.chat/<id>/magic/<hash>.<ext>` + `<sub>credit</sub>`.
 * - Removes failed links cleanly without leaving stray blank lines, and reports failures.
 */
export async function resolveMagicImages(
  markdown: string,
  opts: {
    client: OpenverseClient;
    sessionChatDir: string;
    displayPrefix: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    concurrency?: number;
  },
): Promise<MagicResolveResult> {
  const startedAt = Date.now();
  if (!hasMagicImageSyntax(markdown)) {
    return {
      content: markdown,
      changed: false,
      resolvedCount: 0,
      failures: [],
      apiCalls: 0,
      cacheHits: 0,
      durationMs: 0,
    };
  }

  const matches = findMagicImages(markdown);
  if (matches.length === 0) {
    return {
      content: markdown,
      changed: false,
      resolvedCount: 0,
      failures: [],
      apiCalls: 0,
      cacheHits: 0,
      durationMs: 0,
    };
  }

  const concurrency = Math.max(1, opts.concurrency ?? MAGIC_RESOLVE_CONCURRENCY);
  const timeoutMs = opts.timeoutMs ?? MAGIC_ITEM_TIMEOUT_MS;
  const replacements: (string | null)[] = new Array(matches.length).fill(null);
  const failures: MagicImageFailure[] = [];
  let resolvedCount = 0;
  let apiCalls = 0;
  let cacheHits = 0;

  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= matches.length) break;
      const m = matches[idx]!;
      const search = await opts.client.searchImage(m.query, timeoutMs);
      if (search.fromCache) cacheHits++;
      else if (search.ok || search.reason !== "rate_limited" || search.detail === "HTTP 429") apiCalls++;

      if (!search.ok) {
        failures.push({ query: m.query, reason: search.reason });
        replacements[idx] = null;
        continue;
      }

      const downloaded = await downloadMagicImage(search.image, {
        sessionChatDir: opts.sessionChatDir,
        displayPrefix: opts.displayPrefix,
        fetchImpl: opts.fetchImpl,
        timeoutMs,
      });
      if (!downloaded) {
        failures.push({ query: m.query, reason: "download_failed" });
        replacements[idx] = null;
        continue;
      }

      const effectiveAlt = m.alt || m.query;
      const credit = formatCreditLine(search.image);
      replacements[idx] = `![${effectiveAlt}](${downloaded.displayPath})\n${credit}`;
      resolvedCount++;
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, matches.length) }, () => worker()));

  // Reconstruct markdown from back to front so offsets stay valid.
  let out = markdown;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]!;
    const rep = replacements[i];
    if (rep !== null) {
      out = out.slice(0, m.start) + rep + out.slice(m.end);
    } else {
      // Remove the failed image cleanly; if it sat alone on a line, remove that whole line too.
      let removeStart = m.start;
      let removeEnd = m.end;
      const lineStartIdx = out.lastIndexOf("\n", removeStart - 1) + 1;
      const lineEndIdx = out.indexOf("\n", removeEnd);
      const beforeOnLine = out.slice(lineStartIdx, removeStart).trim();
      const afterOnLine = out.slice(removeEnd, lineEndIdx < 0 ? out.length : lineEndIdx).trim();
      if (beforeOnLine === "" && afterOnLine === "") {
        removeStart = lineStartIdx;
        removeEnd = lineEndIdx < 0 ? out.length : lineEndIdx + 1;
      }
      out = out.slice(0, removeStart) + out.slice(removeEnd);
    }
  }

  // Collapse 3+ consecutive newlines created by removing standalone failed image lines.
  out = out.replace(/\n{3,}/g, "\n\n").trimEnd();
  if (markdown.endsWith("\n") && !out.endsWith("\n")) out += "\n";

  return {
    content: out,
    changed: out !== markdown,
    resolvedCount,
    failures,
    apiCalls,
    cacheHits,
    durationMs: Date.now() - startedAt,
  };
}
