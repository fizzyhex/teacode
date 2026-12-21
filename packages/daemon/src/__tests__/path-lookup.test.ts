import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { whichAll } from "../providers/platform.ts";

const EXT = process.platform === "win32" ? ".cmd" : "";
const savedPath = process.env.PATH;
const roots: string[] = [];

function pathDirs(...names: string[]): string[] {
  const root = mkdtempSync(join(tmpdir(), "teacode-path-"));
  roots.push(root);
  const dirs = names.map((n) => join(root, n));
  process.env.PATH = dirs.join(delimiter);
  return dirs;
}

function tool(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name + EXT);
  writeFileSync(file, "");
  chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  process.env.PATH = savedPath;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("whichAll", () => {
  test("every copy in PATH order; missing folders and folders of the same name are skipped", async () => {
    const [a, , c, d] = pathDirs("a", "missing", "c", "d") as [string, string, string, string];
    const first = tool(a, "mytool");
    mkdirSync(join(c, `mytool${EXT}`), { recursive: true });
    const second = tool(d, "mytool");
    expect(await whichAll("mytool")).toEqual([first, second]);
    expect(await whichAll("othertool")).toEqual([]);
  });

  test("a folder listed on PATH twice gives one hit", async () => {
    const [a] = pathDirs("a") as [string];
    const file = tool(a, "mytool");
    process.env.PATH = [a, a].join(delimiter);
    expect(await whichAll("mytool")).toEqual([file]);
  });
});
