import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearNativeMemory, nativeMemoryDir, nativeMemoryStats, nativeSlug } from "./lib/native-memory.ts";
import { nativeMemoryNotes } from "./lib/report.ts";
import type { Row } from "./lib/runner.ts";

test("the slug is derived the way Claude Code names its project folders", () => {
  // Observed on disk for this cwd (every non-alphanumeric character becomes one dash).
  if (process.platform === "win32") {
    expect(nativeSlug("C:/Users/cayde/teacode-evals/memory/pilot-2026-12-10_10-17-17/notes__sonnet/work")).toBe(
      "C--Users-cayde-teacode-evals-memory-pilot-2026-12-10-10-17-17-notes--sonnet-work",
    );
  }
  expect(nativeSlug("/home/a/b_c/work")).toMatch(/^[A-Za-z0-9-]+$/);
});

test("clearing removes the memory folder and keeps the transcripts next to it", () => {
  const cfg = mkdtempSync(join(tmpdir(), "evals-native-"));
  try {
    const cwd = join(cfg, "w");
    const dir = nativeMemoryDir(cwd, cfg);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "MEMORY.md"), "- note");
    writeFileSync(join(dir, "..", "session.jsonl"), "{}");
    expect(nativeMemoryStats(cwd, cfg)).toEqual({ files: 1, bytes: 6 });
    expect(clearNativeMemory(cwd, cfg).cleared).toBe(true);
    expect(nativeMemoryStats(cwd, cfg)).toEqual({ files: 0, bytes: 0 });
    expect(readdirSync(join(dir, ".."))).toEqual(["session.jsonl"]);
    expect(clearNativeMemory(cwd, cfg).cleared).toBe(false); // nothing left: no error
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

const row = (cell: string, condition: string, phase: "A" | "B", index: number, memBytes: number, nativeMemBytes: number) =>
  ({ cell, condition, phase, index, memBytes, nativeMemBytes }) as Row;

test("a notes cell that ends with native memory and no teacode memory is flagged", () => {
  const notes = nativeMemoryNotes([
    row("none__sonnet", "none", "A", 1, 0, 900), row("none__sonnet", "none", "B", 1, 0, 0),
    row("notes__sonnet", "notes", "A", 1, 0, 1200), row("notes__sonnet", "notes", "B", 1, 0, 1200),
    row("notes__qwen4", "notes", "A", 1, 800, 0),
  ]);
  expect(notes).toHaveLength(2);
  expect(notes.find((n) => n.startsWith("notes__sonnet"))).toContain("CONFOUNDED");
  expect(notes.find((n) => n.startsWith("none__sonnet"))).toContain("clears it before every task");
});
