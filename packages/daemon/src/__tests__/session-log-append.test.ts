import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastEntryId } from "../storage/session-store.ts";

// Appending to a session's log names the entry before it, found from the file's end.

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tc-log-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const line = (id: string, text = "x") => `${JSON.stringify({ type: "note", id, text })}\n`;
async function lastOf(content: string, tail?: number): Promise<string | null> {
  const path = join(dir, "session.jsonl");
  await writeFile(path, content);
  return lastEntryId(path, tail);
}

test("no file, an empty one, or one with nothing readable: null", async () => {
  expect(await lastEntryId(join(dir, "none.jsonl"))).toBeNull();
  expect(await lastOf("")).toBeNull();
  expect(await lastOf("\n\r\n")).toBeNull();
  expect(await lastOf('{"id":"cut')).toBeNull();
});

test("the last entry, past blank lines and a line cut by a crash", async () => {
  expect(await lastOf(line("a") + line("b"))).toBe("b");
  expect(await lastOf(`${line("a")}${line("b").trimEnd()}\r\n\r\n`)).toBe("b");
  expect(await lastOf(`${line("a") + line("b")}{"id":"c","text":"cu`)).toBe("b");
});

test("entries longer than what is read first, and cut inside a character", async () => {
  const long = "é🍵".repeat(400);
  for (const tail of [16, 17, 18, 19, 64, 1000]) {
    expect(await lastOf(line("a", long) + line("b", long), tail)).toBe("b");
    expect(await lastOf(`${line("a", long) + line("b", long)}{"id":"c","text":"${long}`, tail)).toBe("b");
    expect(await lastOf(line("only", long), tail)).toBe("only");
  }
});
