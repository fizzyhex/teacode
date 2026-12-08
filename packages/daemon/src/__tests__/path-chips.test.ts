import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Principal } from "@teacode/protocol";
import {
  codeSpanPath,
  displayPath,
  fencedPath,
  fileRefId,
  mentionedFilePaths,
  textPaths,
} from "@teacode/protocol/file-links";
import { METHOD_RULES } from "../auth/authorization.ts";
import { statTranscriptFiles } from "../server/file-stat.ts";
import { serveSessionFile, type SessionFileTranscript } from "../server/web.ts";

describe("paths named in inline code", () => {
  test("Windows paths, spaces and all", () => {
    expect(codeSpanPath("C:\\Users\\me\\notes.txt")).toEqual({ path: "C:/Users/me/notes.txt" });
    expect(codeSpanPath("C:/Program Files (x86)/Tool/tool.exe")).toEqual({ path: "C:/Program Files (x86)/Tool/tool.exe" });
    expect(codeSpanPath("E:\\Dev\\teacode\\")).toEqual({ path: "E:/Dev/teacode/" });
    expect(codeSpanPath("d:/src/app.rs:12-40")).toEqual({ path: "d:/src/app.rs", lines: [12, 40] });
  });

  test("POSIX paths", () => {
    expect(codeSpanPath("/etc/hosts")).toEqual({ path: "/etc/hosts" });
    expect(codeSpanPath("/Users/me/My Notes/todo.md")).toEqual({ path: "/Users/me/My Notes/todo.md" });
    expect(codeSpanPath("/srv/app/run.sh")).toEqual({ path: "/srv/app/run.sh" });
    expect(codeSpanPath("/home/me/project/")).toEqual({ path: "/home/me/project/" });
  });

  test("home paths", () => {
    expect(codeSpanPath("~")).toEqual({ path: "~" });
    expect(codeSpanPath("~/.teacode/settings.json")).toEqual({ path: "~/.teacode/settings.json" });
    expect(codeSpanPath("~\\Documents\\plan.md")).toEqual({ path: "~/Documents/plan.md" });
  });

  test("relative paths", () => {
    expect(codeSpanPath("src/app.rs")).toEqual({ path: "src/app.rs" });
    expect(codeSpanPath("src\\app.rs:12")).toEqual({ path: "src/app.rs", lines: [12, 12] });
    expect(codeSpanPath("src/app.rs#L3-L9")).toEqual({ path: "src/app.rs", lines: [3, 9] });
    expect(codeSpanPath("src/app.rs:12:4")).toEqual({ path: "src/app.rs", lines: [12, 12] });
    expect(codeSpanPath("./run.sh")).toEqual({ path: "./run.sh" });
    expect(codeSpanPath("../README")).toEqual({ path: "../README" });
    expect(codeSpanPath(".github/workflows/ci.yml")).toEqual({ path: ".github/workflows/ci.yml" });
    expect(codeSpanPath("packages/pwa/")).toEqual({ path: "packages/pwa/" });
    expect(codeSpanPath("config/.env")).toEqual({ path: "config/.env" });
  });

  test("false positives stay code", () => {
    for (const code of [
      "https://example.com/a/b.png",
      "file://host/share/x.txt",
      "//cdn.example.com/x.js",
      "\\\\server\\share\\x.txt",
      "1.2.3",
      "v1.2/3.4",
      "1/2",
      "a/b",
      "and/or",
      "km/h",
      "TCP/IP",
      "@types/node",
      "react-dom/client",
      "/api/users",
      "/tmp",
      "/",
      "./",
      "package.json",
      "std::fs::read",
      "src/*.ts",
      "$HOME/x.txt",
      "a | b/c.txt",
      "cd src/app.rs",
      "x = a/b.c",
      "{a,b}/c.txt",
      "~user/x.txt",
      "",
    ]) {
      expect(codeSpanPath(code)).toBeNull();
    }
  });
});

describe("paths in fences and prose", () => {
  test("a fence holding one path, and nothing else", () => {
    expect(fencedPath("", "C:\\work\\out.log\n")).toEqual({ path: "C:/work/out.log" });
    expect(fencedPath("text", "src/app.rs")).toEqual({ path: "src/app.rs" });
    expect(fencedPath("bash", "src/app.rs")).toBeNull();
    expect(fencedPath("", "src/app.rs\nsrc/lib.rs")).toBeNull();
    expect(fencedPath("", "cargo build")).toBeNull();
  });

  test("bare drive and home paths, without the sentence around them", () => {
    const text = "Wrote C:\\work\\notes.txt, and ~/plans/q3.md. Not C:\\work or a/b or https://x.dev/a.md.";
    expect(textPaths(text).map((p) => [p.path, text.slice(p.start, p.end)])).toEqual([
      ["C:/work/notes.txt", "C:\\work\\notes.txt"],
      ["~/plans/q3.md", "~/plans/q3.md"],
    ]);
    expect(textPaths("see(~/x.md)")).toHaveLength(1);
    expect(textPaths("abcC:/x.txt")).toHaveLength(0);
  });

  test("everything a reply names without a link", () => {
    const md = [
      "Changed `src/app.rs:12` and `C:\\Users\\me\\a b.txt`.",
      "",
      "```",
      "~/notes/todo.md",
      "```",
      "",
      "```ts",
      "import x from 'src/lib.ts';",
      "```",
      "",
      "See ~/plans/q3.md and `1.2.3`.",
    ].join("\n");
    expect(mentionedFilePaths(md).sort()).toEqual(
      ["C:/Users/me/a b.txt", "src/app.rs", "~/notes/todo.md", "~/plans/q3.md"].sort(),
    );
  });
});

describe("how a path chip reads", () => {
  const bases = { cwd: "C:/work/repo/app", repoRoot: "C:/work/repo", home: "C:/Users/me" };

  test("relative to the session folder, then the repo, then home, then in full", () => {
    expect(displayPath("C:\\work\\repo\\app\\src\\main.rs", bases)).toBe("src/main.rs");
    expect(displayPath("c:/WORK/repo/app/src/main.rs", bases)).toBe("src/main.rs");
    expect(displayPath("C:/work/repo/docs/plan.md", bases)).toBe("docs/plan.md");
    expect(displayPath("C:/Users/me/notes/todo.md", bases)).toBe("~/notes/todo.md");
    expect(displayPath("D:\\other\\x.txt", bases)).toBe("D:/other/x.txt");
  });

  test("POSIX bases are case-sensitive; relative and ~ paths read as written", () => {
    const posix = { cwd: "/home/me/repo", home: "/home/me" };
    expect(displayPath("/home/me/repo/src/a.ts", posix)).toBe("src/a.ts");
    expect(displayPath("/home/me/Repo/src/a.ts", posix)).toBe("~/Repo/src/a.ts");
    expect(displayPath("/etc/hosts", posix)).toBe("/etc/hosts");
    expect(displayPath("src\\a.ts", posix)).toBe("src/a.ts");
    expect(displayPath("~/x.md", posix)).toBe("~/x.md");
  });

  test("a folder keeps its slash; the base itself is not trimmed to nothing", () => {
    expect(displayPath("C:/work/repo/app/src/", bases)).toBe("src/");
    expect(displayPath("C:/work/repo/app", bases)).toBe("app");
    expect(displayPath("C:/Users/me", bases)).toBe("C:/Users/me");
    expect(displayPath("C:/x.txt", {})).toBe("C:/x.txt");
  });
});

describe("files.stat and /files for paths named in code", () => {
  let root: string;
  let ws: string;
  const transcript = (): SessionFileTranscript => ({
    cwd: ws,
    sections: [{ content: "Edited `src/app.ts`, `src/` and `config/.env`; see `src/missing.ts`." }],
    messages: [],
  });

  beforeAll(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "teacode-path-chips-")));
    ws = join(root, "repo", "app");
    mkdirSync(join(ws, "src"), { recursive: true });
    mkdirSync(join(ws, "config"), { recursive: true });
    mkdirSync(join(root, "repo", ".git"));
    writeFileSync(join(ws, "src", "app.ts"), "export {};");
    writeFileSync(join(ws, "config", ".env"), "SECRET=1");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("is owner-only", () => {
    expect(METHOD_RULES["files.stat"]).toEqual({ kind: "owner" });
  });

  test("answers for named paths only, with the folders labels are relative to", () => {
    const r = statTranscriptFiles(transcript(), ["src/app.ts", "src/", "src/missing.ts", "package.json", "C:/Windows/win.ini"]);
    expect(r.cwd).toBe(ws);
    expect(r.repoRoot).toBe(join(root, "repo"));
    expect(r.entries.map((e) => [e.path, e.exists, e.dir])).toEqual([
      ["src/app.ts", true, false],
      ["src/", true, true],
      ["src/missing.ts", false, false],
      // Not named by the transcript: never looked at.
      ["package.json", false, false],
      ["C:/Windows/win.ini", false, false],
    ]);
    expect(r.entries[0]!.absolutePath).toBe(join(ws, "src", "app.ts"));
    expect(r.entries[3]!.absolutePath).toBeUndefined();
  });

  test("a session with no folder resolves relative names in home, where its shell runs", async () => {
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = ws;
    try {
      const noCwd = (): SessionFileTranscript => ({
        sections: [{ content: "Created `src/app.ts`. ![app](./src/app.ts)" }],
        messages: [],
      });
      const r = statTranscriptFiles(noCwd(), ["src/app.ts"]);
      expect(r.entries[0]!.exists).toBe(true);
      expect(r.entries[0]!.absolutePath).toBe(join(ws, "src", "app.ts"));
      const ref = fileRefId("./src/app.ts");
      const res = await serveSessionFile(new Request(`http://x/files/s1/${ref}`), `/files/s1/${ref}`, {
        source: { transcript: async () => noCwd() },
        principal: { kind: "owner" } as Principal,
      });
      expect(res.status).toBe(200);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("/files serves a path named in code, and guests keep their stricter rules", async () => {
    const fetchAs = async (path: string, principal: Principal) => {
      const ref = fileRefId(path);
      const res = await serveSessionFile(new Request(`http://x/files/s1/${ref}`), `/files/s1/${ref}`, {
        source: { transcript: async () => transcript() },
        principal,
      });
      return res.status;
    };
    const owner = { id: "owner", kind: "owner", name: "me" } as Principal;
    const guest = { id: "inv1", kind: "guest", name: "g", level: "view", sessionId: "s1" } as Principal;
    expect(await fetchAs("src/app.ts", owner)).toBe(200);
    expect(await fetchAs("src/app.ts", guest)).toBe(200);
    expect(await fetchAs("config/.env", owner)).toBe(200);
    expect(await fetchAs("config/.env", guest)).toBe(403);
    expect(await fetchAs("unnamed.txt", owner)).toBe(404);
  });
});
