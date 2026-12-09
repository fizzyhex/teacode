import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ToolRunInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { ModelRegistry } from "../models/registry.ts";
import { msysToWindowsPath, resolveFilePath } from "../tools/file-tools.ts";

const PNG = Buffer.from("89504e470d0a1a0a", "hex");

describe("resolving a path the way tc read does", () => {
  test("relative paths resolve against the given working directory, not the process's", () => {
    const cwd = resolve(tmpdir(), "somewhere");
    expect(resolveFilePath("out.png", cwd)).toBe(join(cwd, "out.png"));
    expect(resolveFilePath("./a/../out.png", cwd)).toBe(join(cwd, "out.png"));
    expect(resolveFilePath("  spaced name.png ", cwd)).toBe(join(cwd, "spaced name.png"));
  });

  test("~ and ~/ are the home folder", () => {
    expect(resolveFilePath("~", "/elsewhere")).toBe(homedir());
    expect(resolveFilePath("~/pics/a.png", "/elsewhere")).toBe(join(homedir(), "pics", "a.png"));
    expect(resolveFilePath("~\\pics\\a.png", "/elsewhere")).toBe(join(homedir(), "pics", "a.png"));
  });

  test("a Git Bash /c/... path is the Windows C:/... path, on Windows only", () => {
    expect(msysToWindowsPath("/c/Users/me/a.png", "win32")).toBe("C:/Users/me/a.png");
    expect(msysToWindowsPath("/d", "win32")).toBe("D:/");
    expect(msysToWindowsPath("/c/Users/me/a.png", "linux")).toBe("/c/Users/me/a.png");
    // Real folders of a POSIX path aren't taken for a drive.
    expect(msysToWindowsPath("/tmp/emb/a.png", "win32")).toBe("/tmp/emb/a.png");
    expect(msysToWindowsPath("/cc/x", "win32")).toBe("/cc/x");
    expect(msysToWindowsPath("C:\\Users\\me\\a.png", "win32")).toBe("C:\\Users\\me\\a.png");
  });

  test("file:// URLs resolve to their file", () => {
    const abs = resolve(tmpdir(), "u.png");
    expect(resolveFilePath(`file:///${abs.replace(/\\/g, "/").replace(/^\//, "")}`, "/elsewhere")).toBe(abs);
  });
});

describe("tc read inside a shell call reports what it read, linked to that call", () => {
  let root: string;
  let server: DaemonRpcServer;
  let engine: SessionEngine;
  let sessionId: string;

  beforeEach(async () => {
    // The folder's real name: what a shell's `cd` lands in, and so what tc reports.
    root = await realpath(await mkdtemp(join(tmpdir(), "teacode-read-detect-")));
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    engine = new SessionEngine({ store, registry: new ModelRegistry({ enableAgyProbe: false }) });
    server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0 });
    server.start();
    sessionId = (await engine.createSession({ cwd: root })).id;
    await mkdir(join(root, "sub dir"), { recursive: true });
    await mkdir(join(root, "other"), { recursive: true });
    await writeFile(join(root, "sub dir", "out.png"), PNG);
    await writeFile(join(root, "sub dir", "b.png"), PNG);
    await writeFile(join(root, "other", "c.png"), PNG);
    await writeFile(join(root, "sub dir", "notes.txt"), "one\ntwo\n", "utf8");
    await writeFile(join(root, "top.png"), PNG);
  });

  afterEach(async () => {
    await server.stop();
    await engine.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  async function run(command: string): Promise<{ call: ToolRunInfo; reads: ToolRunInfo[]; output: string }> {
    const res = await engine.shells.runShell({ sessionId, command, yieldSeconds: 20, title: "Run", cwd: root });
    const detail = await engine.getSession(sessionId);
    const reads = (detail?.tools ?? []).filter((t) => t.parentToolId === res.tool.id);
    return { call: res.tool, reads, output: res.outputForAgent };
  }

  const sub = (name: string) => join(root, "sub dir", name);

  test("cd dir && tc read a.png: the read carries the file the shell's directory made it", async () => {
    const { call, reads } = await run(`cd "sub dir" && tc read out.png`);
    expect(call.status).toBe("completed");
    expect(reads).toHaveLength(1);
    const r = reads[0]!;
    expect(r.tool).toBe("read");
    expect(r.parentToolId).toBe(call.id);
    expect(r.path).toBe("out.png");
    expect(r.imagePath).toBe(sub("out.png"));
    expect(r.mediaPath).toBe(sub("out.png"));
    expect(r.mediaKind).toBe("image");
  });

  test("several files: one read row each, in order, each resolved", async () => {
    const { reads } = await run(`cd "sub dir" && tc read out.png b.png notes.txt`);
    expect(reads.map((r) => r.path)).toEqual(["out.png", "b.png", "notes.txt"]);
    expect(reads.map((r) => r.imagePath)).toEqual([sub("out.png"), sub("b.png"), undefined]);
    expect(reads[2]!.lineRange).toBe("1-2 / 2");
  });

  test("several text files say which is which in the output", async () => {
    await writeFile(join(root, "t1.txt"), "alpha\n", "utf8");
    await writeFile(join(root, "t2.txt"), "beta\n", "utf8");
    const { output, reads } = await run("tc read t1.txt t2.txt");
    expect(reads).toHaveLength(2);
    expect(output).toContain("==> t1.txt <==\nalpha");
    expect(output).toContain("==> t2.txt <==\nbeta");
  });

  test("a missing file among several fails its own row and the rest are still read", async () => {
    const { call, reads } = await run(`cd "sub dir" && tc read out.png nope.png b.png`);
    expect(call.status).toBe("failed");
    expect(reads.map((r) => [r.path, r.status])).toEqual([
      ["out.png", "completed"],
      ["nope.png", "failed"],
      ["b.png", "completed"],
    ]);
    expect(reads[1]!.imagePath).toBeUndefined();
  });

  test("chains and subshells: each read is resolved where its own cd put the shell", async () => {
    const chain = await run(`cd "sub dir" && tc read out.png ; cd ../other || exit 1 ; tc read c.png`);
    expect(chain.reads.map((r) => r.imagePath)).toEqual([sub("out.png"), join(root, "other", "c.png")]);

    // A subshell's cd doesn't leak: the second read is back where the call began.
    const subshell = await run(`(cd "sub dir" && tc read out.png) && tc read top.png`);
    expect(subshell.reads.map((r) => r.imagePath)).toEqual([sub("out.png"), join(root, "top.png")]);

    const orChain = await run(`tc read missing.png || tc read top.png`);
    expect(orChain.reads.map((r) => [r.status, r.imagePath])).toEqual([
      ["failed", undefined],
      ["completed", join(root, "top.png")],
    ]);
  });

  test("a script the agent runs: its reads are children of the call, resolved by where the script ran them", async () => {
    await writeFile(join(root, "show.sh"), `(cd "$1" && tc read out.png)\ntc read top.png\n`, "utf8");
    const { reads, call } = await run(`bash show.sh "sub dir"`);
    expect(reads.every((r) => r.parentToolId === call.id)).toBe(true);
    expect(reads.map((r) => r.imagePath)).toEqual([sub("out.png"), join(root, "top.png")]);
  });

  test("paths with quotes and spaces, absolute paths and a ~ path", async () => {
    await writeFile(join(root, "it's here.png"), PNG);
    const quoted = await run(`tc read "it's here.png" 'sub dir/out.png' "${sub("b.png")}"`);
    expect(quoted.reads.map((r) => r.imagePath)).toEqual([join(root, "it's here.png"), sub("out.png"), sub("b.png")]);

    // `~` quoted reaches tc as typed (an unquoted one is the shell's to expand).
    const home = await run(`tc read "~/teacode-no-such-folder/x.png"`);
    expect(home.reads[0]!.status).toBe("failed");
    expect(home.reads[0]!.path).toBe("~/teacode-no-such-folder/x.png");
  });

  test("a text read is a plain read row without media", async () => {
    const { reads } = await run(`cd "sub dir" && tc read notes.txt`);
    expect(reads).toHaveLength(1);
    expect(reads[0]!.imagePath).toBeUndefined();
    expect(reads[0]!.mediaPath).toBeUndefined();
    expect(reads[0]!.title).toBe("notes.txt");
  });
});
