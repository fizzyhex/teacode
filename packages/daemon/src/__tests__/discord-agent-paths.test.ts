// Paths as the agent's shell writes them (sandbox ~, Git Bash /tmp and /c/) still
// embed in Discord: renderAnswer reads them from where they really are.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { renderAnswer } from "../discord/answer.ts";
import { hostPath } from "../sandbox/agent-paths.ts";
import { transcriptFileAbs } from "../server/web.ts";

// A 1x1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

let root: string;
const savedTmp = process.env.TEACODE_TMP_DIR;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "tc-agent-paths-"));
  // Uploads are pinned (copied) under the tmp root: keep them in the test's folder.
  process.env.TEACODE_TMP_DIR = join(root, "teacode-tmp");
});
afterAll(() => {
  if (savedTmp === undefined) delete process.env.TEACODE_TMP_DIR;
  else process.env.TEACODE_TMP_DIR = savedTmp;
  rmSync(root, { recursive: true, force: true });
});
const uploaded = (files: Map<string, string>) => [...files.values()].map((f) => basename(f));

describe("hostPath", () => {
  const dirs = { home: join("S", "home"), tmp: join("S", "tmp") };
  test("a sandboxed session's ~ is its sandbox home", () => {
    expect(hostPath("~/tmp/a.png", dirs, "linux")).toBe(join("S", "home", "tmp", "a.png"));
    expect(hostPath("~", dirs, "linux")).toBe(join("S", "home"));
  });
  test("~ is left alone without a sandbox", () => {
    expect(hostPath("~/a.png", undefined, "linux")).toBe("~/a.png");
  });
  test("/tmp on Windows is the sandbox tmp, or the daemon's temp folder", () => {
    expect(hostPath("/tmp/b/burger.png", dirs, "win32")).toBe(join("S", "tmp", "b", "burger.png"));
    expect(hostPath("/tmp", dirs, "win32")).toBe(join("S", "tmp"));
    expect(hostPath("/tmp/x.png", undefined, "win32")).toBe(join(tmpdir(), "x.png"));
    expect(hostPath("/tmpfile.png", undefined, "win32")).not.toContain(tmpdir());
  });
  test("/tmp elsewhere is the real /tmp", () => {
    expect(hostPath("/tmp/x.png", dirs, "linux")).toBe("/tmp/x.png");
  });
  test("Git Bash drive paths on Windows", () => {
    expect(hostPath("/c/Users/x.png", undefined, "win32").toLowerCase().replaceAll("\\", "/")).toBe("c:/users/x.png");
  });
});

describe("renderAnswer with a sandbox's shell folders", () => {
  test("a ~ image uploads from the sandbox home", () => {
    const sbx = join(root, "sbx1");
    mkdirSync(join(sbx, "home", "pics"), { recursive: true });
    writeFileSync(join(sbx, "home", "pics", "burger.png"), PNG);
    const shellDirs = { home: join(sbx, "home"), tmp: join(sbx, "tmp") };
    const r = renderAnswer("![burger](~/pics/burger.png)", { cwd: join(root, "work"), denyRoots: [], allowRoots: [sbx], shellDirs });
    expect(uploaded(r.files)).toEqual(["burger.png"]);
  });

  test.if(process.platform === "win32")("a /tmp image uploads from the sandbox tmp", () => {
    const sbx = join(root, "sbx2");
    mkdirSync(join(sbx, "tmp", "b"), { recursive: true });
    writeFileSync(join(sbx, "tmp", "b", "burger.png"), PNG);
    const shellDirs = { home: join(sbx, "home"), tmp: join(sbx, "tmp") };
    const r = renderAnswer("![burger](/tmp/b/burger.png)", { cwd: join(root, "work"), denyRoots: [], allowRoots: [sbx], shellDirs });
    expect(uploaded(r.files)).toEqual(["burger.png"]);
  });

  test("a path outside the allowed folders still doesn't upload", () => {
    const sbx = join(root, "sbx3");
    mkdirSync(join(sbx, "home"), { recursive: true });
    writeFileSync(join(sbx, "home", "x.png"), PNG);
    const shellDirs = { home: join(sbx, "home"), tmp: join(sbx, "tmp") };
    const r = renderAnswer("![x](~/x.png)", { cwd: join(root, "work"), denyRoots: [], allowRoots: [join(root, "elsewhere")], shellDirs });
    expect(r.files.size).toBe(0);
  });
});

describe("the apps' linked files (transcriptFileAbs)", () => {
  test("a sandboxed session's ~ and /tmp read from its sandbox", () => {
    const shellDirs = { home: join(root, "home"), tmp: join(root, "tmp") };
    expect(transcriptFileAbs("~/a.png", { shellDirs })).toBe(join(root, "home", "a.png"));
    if (process.platform === "win32") expect(transcriptFileAbs("/tmp/b/burger.png", { shellDirs })).toBe(join(root, "tmp", "b", "burger.png"));
  });
  test("unsandboxed sessions keep the real home", () => {
    expect(transcriptFileAbs("~/a.png", {})).toBe(resolve(homedir(), "a.png"));
  });
});
