import { constants } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { MediaKind } from "@teacode/protocol";

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024; // 50KB

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
};

export const VIDEO_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/x-m4v",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".3gp": "video/3gpp",
};

export const AUDIO_MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
  ".wma": "audio/x-ms-wma",
  ".weba": "audio/webm",
};

export function detectMediaType(filePath: string): { kind: MediaKind; mimeType: string } | null {
  const ext = extname(filePath).toLowerCase();
  if (IMAGE_MIME_BY_EXT[ext]) return { kind: "image", mimeType: IMAGE_MIME_BY_EXT[ext]! };
  if (VIDEO_MIME_BY_EXT[ext]) return { kind: "video", mimeType: VIDEO_MIME_BY_EXT[ext]! };
  if (AUDIO_MIME_BY_EXT[ext]) return { kind: "audio", mimeType: AUDIO_MIME_BY_EXT[ext]! };
  return null;
}

/**
 * A Git Bash (MSYS) path as Windows spells it: `/c/Users/me/a.png` is
 * `C:/Users/me/a.png`. Git Bash converts arguments it hands to a native program
 * itself, but not when the path sits inside quotes of a script, an option value or
 * an agent's own text, so what reaches us may still be the MSYS form. Only on
 * Windows, where no real folder is called `/c`. Other paths pass through.
 */
export function msysToWindowsPath(p: string, platform: string = process.platform): string {
  if (platform !== "win32") return p;
  const m = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(p);
  return m ? `${m[1]!.toUpperCase()}:/${m[2] ?? ""}` : p;
}

export function resolveFilePath(inputPath: string, cwd = process.cwd()): string {
  let trimmed = inputPath.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      trimmed = fileURLToPath(trimmed);
    } catch {
      // Not a file URL after all: treated as a plain path below.
    }
  }
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  trimmed = msysToWindowsPath(trimmed);
  return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function splitBom(text: string): { bom: string; text: string } {
  if (text.startsWith("\uFEFF")) {
    return { bom: "\uFEFF", text: text.slice(1) };
  }
  return { bom: "", text };
}

export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function getLineEndingAt(content: string, offset: number): "\r\n" | "\n" | "\r" {
  let lf = content.indexOf("\n", offset);
  if (lf === -1) lf = content.lastIndexOf("\n", offset);
  if (lf === -1) return content.includes("\r") ? "\r" : "\n";
  return content[lf - 1] === "\r" ? "\r\n" : "\n";
}

interface TextReplacement {
  matchIndex: number;
  matchLength: number;
  newText: string;
}

function applyReplacementsToOriginal(originalContent: string, replacements: TextReplacement[]): string {
  let crlfBefore = 0;
  let nextCrlf = originalContent.indexOf("\r\n");
  const toOriginal = (offset: number): number => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
      crlfBefore++;
      nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
    }
    return offset + crlfBefore;
  };

  const parts: string[] = [];
  let endsWithCr = false;
  const push = (part: string): void => {
    if (part.length === 0) return;
    if (endsWithCr && part[0] === "\n") parts.push("\n");
    parts.push(part);
    endsWithCr = part[part.length - 1] === "\r";
  };

  let position = 0;
  for (const r of replacements) {
    const start = toOriginal(r.matchIndex);
    push(originalContent.slice(position, start));
    const ending = getLineEndingAt(originalContent, start);
    push(ending === "\n" ? r.newText : r.newText.replaceAll("\n", ending));
    position = toOriginal(r.matchIndex + r.matchLength);
  }
  push(originalContent.slice(position));
  return parts.join("");
}

export function normalizeForFuzzyMatch(text: string): string {
  return text
    .normalize("NFKC")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function countLineNumber(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indices: number[] = [];
  if (!needle) return indices;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    indices.push(idx);
    pos = idx + 1;
  }
  return indices;
}

/**
 * Attempts a line-aligned fuzzy match and returns the exact character range in `normalizedContent`.
 */
function findFuzzyLineRange(
  normalizedContent: string,
  oldText: string,
): { start: number; length: number }[] {
  const fuzzyOld = normalizeForFuzzyMatch(oldText);
  const oldLines = fuzzyOld.split("\n");
  if (oldLines.length === 0) return [];

  const origLines = normalizedContent.split("\n");
  const fuzzyOrigLines = origLines.map((l) => normalizeForFuzzyMatch(l));

  // Precompute start offset of each line in normalizedContent
  const lineOffsets: number[] = [];
  let offset = 0;
  for (let i = 0; i < origLines.length; i++) {
    lineOffsets.push(offset);
    offset += origLines[i]!.length + 1; // +1 for '\n'
  }

  const matches: { start: number; length: number }[] = [];
  for (let i = 0; i <= fuzzyOrigLines.length - oldLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (fuzzyOrigLines[i + j] !== oldLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const start = lineOffsets[i]!;
      const lastLineIdx = i + oldLines.length - 1;
      const end = lineOffsets[lastLineIdx]! + origLines[lastLineIdx]!.length;
      matches.push({ start, length: end - start });
    }
  }
  return matches;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export interface ReadFileResult {
  isImage: boolean;
  isMedia: boolean;
  mediaKind?: MediaKind;
  absolutePath: string;
  mimeType?: string;
  sizeBytes: number;
  outputText: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  lineRange?: string;
  truncated: boolean;
}

export async function executeReadFile(opts: {
  path: string;
  cwd?: string;
  offset?: number;
  limit?: number;
  maxLines?: number;
  maxBytes?: number;
  /**
   * The file's bytes, already read (a sandboxed session's file, read from a
   * verified handle: see sandbox/safe-read.ts), and for a media file the
   * snapshot that later reads use. Nothing is read by path then.
   */
  preread?: { bytes: Buffer; mediaPath?: string };
}): Promise<ReadFileResult> {
  const absolutePath = resolveFilePath(opts.path, opts.cwd);
  let size: number;
  if (opts.preread) {
    size = opts.preread.bytes.length;
  } else {
    await access(absolutePath, constants.R_OK);
    const info = await stat(absolutePath);
    if (info.isDirectory()) {
      throw new Error(`Path is a directory, not a file: ${opts.path}`);
    }
    size = info.size;
  }

  const media = detectMediaType(absolutePath);
  if (media) {
    if (opts.preread && !opts.preread.mediaPath) throw new Error(`Couldn't keep a copy of ${opts.path} to show.`);
    return {
      isImage: media.kind === "image",
      isMedia: true,
      mediaKind: media.kind,
      absolutePath: opts.preread?.mediaPath ?? absolutePath,
      mimeType: media.mimeType,
      sizeBytes: size,
      outputText: `Read ${media.kind} ${opts.path} (${media.mimeType}, ${formatSize(size)})`,
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      truncated: false,
    };
  }

  const raw = opts.preread ? opts.preread.bytes.toString("utf8") : await readFile(absolutePath, "utf8");
  const normalized = normalizeToLF(raw);
  const allLines = normalized.length === 0 ? [] : normalized.split("\n");
  // Don't count a trailing empty element caused by a final newline as an extra line
  const hasTrailingNewline = normalized.endsWith("\n");
  if (hasTrailingNewline && allLines.length > 0) {
    allLines.pop();
  }
  const totalLines = allLines.length;

  const startLine1 = opts.offset !== undefined ? Math.max(1, Math.floor(opts.offset)) : 1;
  if (totalLines > 0 && startLine1 > totalLines) {
    throw new Error(`Offset ${startLine1} is beyond end of file (${totalLines} lines total)`);
  }

  if (totalLines === 0) {
    return {
      isImage: false,
      isMedia: false,
      absolutePath,
      sizeBytes: size,
      outputText: "",
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      lineRange: "0 / 0",
      truncated: false,
    };
  }

  const startIdx = startLine1 - 1;
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const requestedEndIdx =
    opts.limit !== undefined
      ? Math.min(startIdx + Math.max(0, Math.floor(opts.limit)), totalLines)
      : totalLines;

  const selected = allLines.slice(startIdx, requestedEndIdx);
  const outputLines: string[] = [];
  let outputBytes = 0;
  let truncatedBy: "lines" | "bytes" | null = null;
  let firstLineExceedsLimit = false;

  for (let i = 0; i < selected.length; i++) {
    const line = selected[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8") + (i > 0 ? 1 : 0);
    if (i === 0 && lineBytes > maxBytes) {
      firstLineExceedsLimit = true;
      truncatedBy = "bytes";
      break;
    }
    if (outputLines.length >= maxLines) {
      truncatedBy = "lines";
      break;
    }
    if (outputBytes + lineBytes > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    outputLines.push(line);
    outputBytes += lineBytes;
  }

  const endLine1 = startLine1 + outputLines.length - 1;
  const hasMoreAfterSelection = startIdx + outputLines.length < totalLines;
  const truncated = truncatedBy !== null;

  let outputText = outputLines.join("\n");
  if (firstLineExceedsLimit) {
    const firstBytes = Buffer.byteLength(selected[0] ?? "", "utf8");
    outputText = `[Line ${startLine1} is ${formatSize(firstBytes)}, exceeds ${formatSize(maxBytes)} limit. Use sed -n '${startLine1}p' ${opts.path} | head -c 4096 to inspect.]`;
  } else if (truncated) {
    const nextOffset = endLine1 + 1;
    const reason =
      truncatedBy === "bytes" ? `${formatSize(maxBytes)} limit` : `${maxLines} line limit`;
    outputText += `\n\n[Showing lines ${startLine1}-${endLine1} of ${totalLines} (${reason}). Use -o ${nextOffset} to continue.]`;
  } else if (hasMoreAfterSelection) {
    const nextOffset = endLine1 + 1;
    const remaining = totalLines - endLine1;
    outputText += `\n\n[${remaining} more lines in file. Use -o ${nextOffset} to continue.]`;
  }

  return {
    isImage: false,
    isMedia: false,
    absolutePath,
    sizeBytes: size,
    outputText,
    totalLines,
    startLine: startLine1,
    endLine: Math.max(startLine1, endLine1),
    lineRange: `${startLine1}-${Math.max(startLine1, endLine1)} / ${totalLines}`,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------

export interface EditReplacementInput {
  oldText: string;
  newText: string;
}

export interface EditFileResult {
  absolutePath: string;
  diff: string;
  addedLines: number;
  removedLines: number;
  firstChangedLine?: number;
  editCount: number;
}

/**
 * Computes a compact unified diff between `oldText` and `newText` (both LF-normalized).
 */
export function computeCompactDiff(
  oldText: string,
  newText: string,
  contextLines = 2,
): { diff: string; addedLines: number; removedLines: number; firstChangedLine?: number } {
  const a = oldText.length === 0 ? [] : oldText.split("\n");
  const b = newText.length === 0 ? [] : newText.split("\n");

  // Trim common prefix and suffix for speed on large files
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  type DiffOp = { type: "eq" | "del" | "add"; line: string; oldLine: number; newLine: number };
  const ops: DiffOp[] = [];

  // Fallback to simple hunk if middle slice is huge (>2000 lines) to stay O(1) memory
  if (aMid.length * bMid.length > 4_000_000) {
    let oldL = prefix + 1;
    let newL = prefix + 1;
    for (const line of aMid) ops.push({ type: "del", line, oldLine: oldL++, newLine: newL });
    for (const line of bMid) ops.push({ type: "add", line, oldLine: oldL, newLine: newL++ });
  } else {
    // Classic LCS DP on the trimmed middle region
    const m = aMid.length;
    const n = bMid.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    let oldL = prefix + 1;
    let newL = prefix + 1;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: "eq", line: aMid[i]!, oldLine: oldL++, newLine: newL++ });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        ops.push({ type: "del", line: aMid[i]!, oldLine: oldL++, newLine: newL });
        i++;
      } else {
        ops.push({ type: "add", line: bMid[j]!, oldLine: oldL, newLine: newL++ });
        j++;
      }
    }
    while (i < m) ops.push({ type: "del", line: aMid[i++]!, oldLine: oldL++, newLine: newL });
    while (j < n) ops.push({ type: "add", line: bMid[j++]!, oldLine: oldL, newLine: newL++ });
  }

  // Re-attach minimal surrounding context from prefix/suffix
  const fullOps: DiffOp[] = [];
  const prefixStart = Math.max(0, prefix - contextLines);
  for (let k = prefixStart; k < prefix; k++) {
    fullOps.push({ type: "eq", line: a[k]!, oldLine: k + 1, newLine: k + 1 });
  }
  fullOps.push(...ops);
  const suffixCount = Math.min(suffix, contextLines);
  for (let k = 0; k < suffixCount; k++) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    fullOps.push({ type: "eq", line: a[oldIdx]!, oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  let addedLines = 0;
  let removedLines = 0;
  let firstChangedLine: number | undefined;
  const changedIndices: number[] = [];

  for (let idx = 0; idx < fullOps.length; idx++) {
    const op = fullOps[idx]!;
    if (op.type === "add") {
      addedLines++;
      if (firstChangedLine === undefined) firstChangedLine = op.newLine;
      changedIndices.push(idx);
    } else if (op.type === "del") {
      removedLines++;
      if (firstChangedLine === undefined) firstChangedLine = op.newLine;
      changedIndices.push(idx);
    }
  }

  if (changedIndices.length === 0) {
    return { diff: "", addedLines: 0, removedLines: 0 };
  }

  // Group into hunks with `contextLines` around each change
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(fullOps.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const outLines: string[] = [];
  for (const hunk of hunks) {
    const slice = fullOps.slice(hunk.start, hunk.end + 1);
    const oldStart = slice[0]!.oldLine;
    const newStart = slice[0]!.newLine;
    const oldCount = slice.filter((o) => o.type !== "add").length;
    const newCount = slice.filter((o) => o.type !== "del").length;
    outLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefixChar = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
      outLines.push(`${prefixChar}${op.line}`);
    }
  }

  return {
    diff: outLines.join("\n"),
    addedLines,
    removedLines,
    firstChangedLine,
  };
}

export async function executeEditFile(opts: {
  path: string;
  edits: EditReplacementInput[];
  cwd?: string;
}): Promise<EditFileResult> {
  if (!Array.isArray(opts.edits) || opts.edits.length === 0) {
    throw new Error("At least one edit replacement is required.");
  }

  const absolutePath = resolveFilePath(opts.path, opts.cwd);
  try {
    await access(absolutePath, constants.R_OK | constants.W_OK);
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? ` (${(err as NodeJS.ErrnoException).code})` : "";
    throw new Error(`Could not edit file: ${opts.path}${code}`);
  }

  const rawContent = await readFile(absolutePath, "utf8");
  const { bom, text: content } = splitBom(rawContent);
  const normalizedContent = normalizeToLF(content);

  const matched: Array<TextReplacement & { editIndex: number }> = [];

  for (let i = 0; i < opts.edits.length; i++) {
    const edit = opts.edits[i]!;
    const oldText = normalizeToLF(edit.oldText);
    const newText = normalizeToLF(edit.newText);

    if (oldText.length === 0) {
      throw new Error(`Edit #${i + 1}: oldText must not be empty.`);
    }

    const exactMatches = findAllOccurrences(normalizedContent, oldText);
    if (exactMatches.length === 1) {
      matched.push({
        editIndex: i,
        matchIndex: exactMatches[0]!,
        matchLength: oldText.length,
        newText,
      });
      continue;
    }

    if (exactMatches.length > 1) {
      const lines = exactMatches.map((idx) => countLineNumber(normalizedContent, idx));
      throw new Error(
        `Edit #${i + 1}: Found ${exactMatches.length} occurrences of oldText in ${opts.path} (lines ${lines.join(", ")}). Include more surrounding context to make it unique.`,
      );
    }

    // Try line-aligned fuzzy match (trailing whitespace, smart quotes, unicode dashes/spaces)
    const fuzzyMatches = findFuzzyLineRange(normalizedContent, oldText);
    if (fuzzyMatches.length === 1) {
      matched.push({
        editIndex: i,
        matchIndex: fuzzyMatches[0]!.start,
        matchLength: fuzzyMatches[0]!.length,
        newText,
      });
      continue;
    }

    if (fuzzyMatches.length > 1) {
      const lines = fuzzyMatches.map((m) => countLineNumber(normalizedContent, m.start));
      throw new Error(
        `Edit #${i + 1}: Found ${fuzzyMatches.length} fuzzy matches for oldText in ${opts.path} (lines ${lines.join(", ")}). Include more surrounding context.`,
      );
    }

    // Helpful diagnostic if whitespace-trimmed first line exists
    const firstNonEmpty = oldText
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    let hint = "";
    if (firstNonEmpty) {
      const idx = normalizedContent.indexOf(firstNonEmpty);
      if (idx !== -1) {
        const lineNum = countLineNumber(normalizedContent, idx);
        hint = ` Found "${firstNonEmpty.slice(0, 60)}" near line ${lineNum} — check indentation/whitespace or surrounding lines.`;
      }
    }
    throw new Error(
      `Edit #${i + 1}: Could not find exact oldText in ${opts.path}.${hint}`,
    );
  }

  // Sort by matchIndex and check for overlaps
  matched.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matched.length; i++) {
    const prev = matched[i - 1]!;
    const curr = matched[i]!;
    if (prev.matchIndex + prev.matchLength > curr.matchIndex) {
      throw new Error(
        `Edits #${prev.editIndex + 1} and #${curr.editIndex + 1} overlap in ${opts.path}. Merge nearby changes into a single edit.`,
      );
    }
  }

  // Apply to normalized content for diffing
  let newNormalized = normalizedContent;
  for (let i = matched.length - 1; i >= 0; i--) {
    const r = matched[i]!;
    newNormalized =
      newNormalized.slice(0, r.matchIndex) +
      r.newText +
      newNormalized.slice(r.matchIndex + r.matchLength);
  }

  if (newNormalized === normalizedContent) {
    throw new Error(`No changes made to ${opts.path}: replacement produced identical content.`);
  }

  const diffResult = computeCompactDiff(normalizedContent, newNormalized);

  const finalContent =
    bom +
    (content === normalizedContent
      ? newNormalized
      : applyReplacementsToOriginal(content, matched));

  await writeFile(absolutePath, finalContent, "utf8");

  return {
    absolutePath,
    diff: diffResult.diff,
    addedLines: diffResult.addedLines,
    removedLines: diffResult.removedLines,
    firstChangedLine: diffResult.firstChangedLine,
    editCount: matched.length,
  };
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

export interface WriteFileResult {
  absolutePath: string;
  lines: number;
  bytes: number;
  outputText: string;
}

export async function executeWriteFile(opts: {
  path: string;
  content: string;
  cwd?: string;
}): Promise<WriteFileResult> {
  const absolutePath = resolveFilePath(opts.path, opts.cwd);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, opts.content, "utf8");
  const bytes = Buffer.byteLength(opts.content, "utf8");
  const lines =
    opts.content.length === 0
      ? 0
      : opts.content.endsWith("\n")
        ? opts.content.split("\n").length - 1
        : opts.content.split("\n").length;

  return {
    absolutePath,
    lines,
    bytes,
    outputText: `Wrote ${opts.path} (${lines} lines, ${formatSize(bytes)})`,
  };
}

// ---------------------------------------------------------------------------
// Stdin block parser for `teacode edit`
// ---------------------------------------------------------------------------

/**
 * Parses one or more search/replace blocks from stdin:
 *
 *   <<<OLD
 *   exact text to match
 *   ===
 *   replacement text
 *   >>>NEW
 *
 * Also accepts git-conflict style markers (`<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE`).
 */
export function parseEditBlocks(raw: string): EditReplacementInput[] {
  const normalized = normalizeToLF(raw);
  const lines = normalized.split("\n");
  const edits: EditReplacementInput[] = [];

  type State = "outside" | "old" | "new";
  let state: State = "outside";
  let oldBuf: string[] = [];
  let newBuf: string[] = [];

  const isOldStart = (l: string) => l === "<<<OLD" || /^<{7}\s*SEARCH\s*$/.test(l);
  const isSep = (l: string) => l === "===" || /^={7}\s*$/.test(l);
  const isNewEnd = (l: string) => l === ">>>NEW" || /^>{7}\s*REPLACE\s*$/.test(l);

  for (const line of lines) {
    if (state === "outside") {
      if (isOldStart(line)) {
        state = "old";
        oldBuf = [];
        newBuf = [];
      }
    } else if (state === "old") {
      if (isSep(line)) {
        state = "new";
      } else {
        oldBuf.push(line);
      }
    } else if (state === "new") {
      if (isNewEnd(line)) {
        edits.push({ oldText: oldBuf.join("\n"), newText: newBuf.join("\n") });
        state = "outside";
      } else {
        newBuf.push(line);
      }
    }
  }

  if (state !== "outside") {
    throw new Error("Unterminated edit block in stdin (expected <<<OLD ... === ... >>>NEW).");
  }

  return edits;
}
