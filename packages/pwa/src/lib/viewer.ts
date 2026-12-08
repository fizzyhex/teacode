// The read-only file viewer (components/FileViewer.tsx): which file is open,
// and its text, read through the daemon's /files route (the same access
// rules as any linked file: owner devices open anything their transcript
// links; share-link guests get their stricter rules). Only the first
// VIEWER_MAX_BYTES are read; the rest of the stream is cancelled.

import { signal } from "@preact/signals";
import { fileLinkPath } from "@teacode/protocol/file-links";
import {
  decodeText,
  SNIFF_BYTES,
  sniffTextEncoding,
  VIEWER_MAX_BYTES,
  viewerLines,
} from "@teacode/protocol/file-viewer";
import { fileUnavailableFrom, sessionFileUrl, type FileUnavailable } from "./files.ts";
import { escapeHtml, MAX_HIGHLIGHT_CHARS, tokensNow } from "./highlight.ts";

export interface OpenFileView {
  sessionId: string;
  /** The path as the transcript names it (what /files is asked for). */
  path: string;
  /** How the chip read it (relative to the session folder), and the full path, for the header. */
  display: string;
  full: string;
  range: [number, number] | null;
}

/** The file the viewer shows, or null when it is closed. */
export const fileView = signal<OpenFileView | null>(null);

export function openFileView(view: OpenFileView): void {
  fileView.value = view;
}

export function closeFileView(): void {
  fileView.value = null;
}

export type ViewerLoad =
  | { kind: "text"; lines: string[]; truncated: boolean }
  | { kind: "binary" }
  | { kind: "unavailable"; reason: FileUnavailable };

/** Reads at most `max` bytes of a response body, then stops the download. */
async function readHead(res: Response, max: number): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const total = Number(res.headers.get("Content-Length") ?? NaN);
  const reader = res.body?.getReader();
  if (!reader) {
    const all = new Uint8Array(await res.arrayBuffer());
    return { bytes: all.slice(0, max), cut: all.length > max };
  }
  const parts: Uint8Array[] = [];
  let got = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (got >= max) {
      cut = got > max || (Number.isFinite(total) && total > max);
      void reader.cancel().catch(() => {});
      break;
    }
  }
  const bytes = new Uint8Array(Math.min(got, max));
  let at = 0;
  for (const p of parts) {
    const take = Math.min(p.length, bytes.length - at);
    bytes.set(p.subarray(0, take), at);
    at += take;
    if (at >= bytes.length) break;
  }
  return { bytes, cut };
}

/** A linked file's first lines, or that it is binary, or why it can't be read. */
export async function loadFileText(sessionId: string, rawPath: string, token: string): Promise<ViewerLoad> {
  const url = sessionFileUrl(sessionId, rawPath);
  if (!url || !token || !fileLinkPath(rawPath)) return { kind: "unavailable", reason: "missing" };
  let res: Response;
  try {
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  } catch {
    return { kind: "unavailable", reason: "unreachable" };
  }
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    return { kind: "unavailable", reason: fileUnavailableFrom(res.status, body) };
  }
  try {
    const { bytes, cut } = await readHead(res, VIEWER_MAX_BYTES);
    const encoding = sniffTextEncoding(bytes.subarray(0, SNIFF_BYTES));
    if (encoding === "binary") return { kind: "binary" };
    const { lines, truncated } = viewerLines(decodeText(bytes, encoding), { cut });
    return { kind: "text", lines, truncated };
  } catch {
    return { kind: "unavailable", reason: "unreachable" };
  }
}

/**
 * Each line as escaped HTML with `hl-…` spans, from the best tokens
 * available now (Tree-sitter's once `upgradeHighlight` has run, else the
 * keyword tokeniser). Tokens that span lines (block comments, strings) are
 * split at each line end.
 */
export function highlightLines(lang: string, lines: string[]): string[] {
  const code = lines.join("\n");
  if (!lang || code.length > MAX_HIGHLIGHT_CHARS) return lines.map(escapeHtml);
  const out: string[] = [""];
  for (const [kind, text] of tokensNow(lang, code)) {
    text.split("\n").forEach((part, i) => {
      if (i > 0) out.push("");
      if (part) out[out.length - 1] += kind ? `<span class="hl-${kind}">${escapeHtml(part)}</span>` : escapeHtml(part);
    });
  }
  return out;
}
