import { open } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { SessionLogEntry } from "../storage/session-store.ts";
import { printedHashes } from "./commit-runs.ts";
import { addEntry, emptySummary, worthParsing, type LogSummary } from "./log-summary.ts";

/** A log's summary and how far into the file it goes. */
export interface ScannedLog {
  size: number;
  mtimeMs: number;
  since: string;
  /** Just past the last whole line read. */
  offset: number;
  /** The bytes before `offset`, to tell a log that grew from one that was replaced. */
  tail: string;
  summary: LogSummary;
}

/** Read and parsed at a time: about a millisecond's work, then others get their turn. */
const CHUNK = 256 * 1024;
const TAIL = 64;
/** How much of a command's output is searched for commits, at each end. */
const OUTPUT_END = 64 * 1024;

/**
 * Summarises the log at `path`, carrying on from `prev` when the file has only
 * grown since. Null when there is no such file. `prev` is left as it was.
 */
export async function scanLog(path: string, since: string, tmpRoot: string, prev?: ScannedLog): Promise<ScannedLog | null> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return null;
  try {
    const st = await file.stat();
    if (!st.isFile()) return null;
    if (prev && prev.since === since && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return prev;
    const readAt = async (position: number, length: number): Promise<Buffer> => {
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(buf, 0, length, position);
      return buf.subarray(0, bytesRead);
    };
    const grown =
      prev !== undefined &&
      prev.since === since &&
      st.size > prev.size &&
      (await readAt(Math.max(0, prev.offset - TAIL), Math.min(TAIL, prev.offset))).toString("base64") === prev.tail;
    const summary = grown ? structuredClone(prev.summary) : emptySummary();
    let offset = grown ? prev.offset : 0;
    let tail = grown ? prev.tail : "";

    let position = offset;
    let pieces: Buffer[] = [];
    while (position < st.size) {
      const chunk = await readAt(position, Math.min(CHUNK, st.size - position));
      if (chunk.length === 0) break;
      position += chunk.length;
      const end = chunk.lastIndexOf(10);
      if (end < 0) {
        pieces.push(chunk);
        continue;
      }
      const whole = Buffer.concat([...pieces, chunk.subarray(0, end + 1)]);
      pieces = [chunk.subarray(end + 1)];
      for (const line of whole.toString("utf8").split("\n")) {
        if (!worthParsing(line)) continue;
        try {
          addEntry(summary, JSON.parse(line) as SessionLogEntry, since);
        } catch {
          // A line cut short by a crash, or of a shape no version wrote.
        }
      }
      offset += whole.length;
      tail = whole.subarray(-TAIL).toString("base64");
      if (whole.length < TAIL) tail = (await readAt(Math.max(0, offset - TAIL), Math.min(TAIL, offset))).toString("base64");
      await readPrintedHashes(summary, tmpRoot);
    }
    return { size: st.size, mtimeMs: st.mtimeMs, since, offset, tail, summary };
  } finally {
    await file.close();
  }
}

/** The output of the commands that committed holds the commits' hashes. */
async function readPrintedHashes(summary: LogSummary, tmpRoot: string): Promise<void> {
  for (const run of summary.runs) {
    if (!run.log) continue;
    const text = await outputEnds(run.log, tmpRoot);
    delete run.log;
    run.hashes = [...new Set([...run.hashes, ...printedHashes(text)])];
  }
}

/** The start and end of a tool's output file; "" when it's gone or isn't one of ours. */
async function outputEnds(logPath: string, tmpRoot: string): Promise<string> {
  const root = resolve(tmpRoot);
  const path = logPath.startsWith("~/.tmp/") ? join(root, logPath.slice("~/.tmp/".length)) : resolve(logPath);
  if (!path.startsWith(root + sep)) return "";
  const file = await open(path, "r").catch(() => null);
  if (!file) return "";
  try {
    const { size } = await file.stat();
    const buf = Buffer.alloc(Math.min(size, OUTPUT_END));
    await file.read(buf, 0, buf.length, 0);
    let text = buf.toString("utf8");
    if (size > OUTPUT_END) {
      await file.read(buf, 0, buf.length, Math.max(OUTPUT_END, size - OUTPUT_END));
      text += `\n${buf.toString("utf8")}`;
    }
    return text;
  } catch {
    return "";
  } finally {
    await file.close();
  }
}
