import { describe, expect, test } from "bun:test";
import {
  BODY_MAX,
  buildNotification,
  clip,
  leadSentences,
  notificationFileLine,
  notificationFileLines,
  notificationFileType,
  notificationTag,
  notificationText,
  plainText,
  replyFiles,
  roleLabel,
} from "./notification-content.ts";

const len = (s: string) => [...s].length;

describe("file typing", () => {
  test.each([
    ["report.pdf", "document", "📄 report.pdf"],
    ["notes/README.md", "document", "📄 README.md"],
    ["C:\\work\\letter.docx", "document", "📄 letter.docx"],
    ["findings.xlsx", "data", "📊 findings.xlsx"],
    ["out/data.CSV", "data", "📊 data.CSV"],
    ["results.json", "data", "📊 results.json"],
    ["shot.PNG", "image", "🖼️ shot.PNG"],
    ["logo.svg", "image", "🖼️ logo.svg"],
    ["demo.mp4", "video", "🎞️ demo.mp4"],
    ["voice.m4a", "audio", "🎵 voice.m4a"],
    ["release.tar.gz", "archive", "🗜️ release.tar.gz"],
    ["build.zip", "archive", "🗜️ build.zip"],
    ["src/auth.ts", "code", "‹› auth.ts"],
    ["crates/app/src/main.rs", "code", "‹› main.rs"],
    ["scripts/run.py", "code", "‹› run.py"],
    ["Dockerfile", "code", "‹› Dockerfile"],
    ["packages/pwa/", "folder", "📁 pwa"],
    ["LICENSE", "other", "LICENSE"],
    ["blob.xyz", "other", "blob.xyz"],
    [".env", "other", ".env"],
  ] as const)("%s is %s", (path, type, line) => {
    expect(notificationFileType(path)).toBe(type);
    expect(notificationFileLine(path)).toBe(line);
  });

  test("an explicit folder needs no trailing slash", () => {
    expect(notificationFileType("C:/work/assets", true)).toBe("folder");
    expect(notificationFileLine({ path: "C:/work/assets", folder: true })).toBe("📁 assets");
  });

  test("lines: at most three, then +N more; duplicates count once", () => {
    expect(notificationFileLines(["a.pdf", "b.xlsx"])).toEqual(["📄 a.pdf", "📊 b.xlsx"]);
    expect(notificationFileLines(["a.pdf", "b.xlsx", "c.png", "d.ts", "e.zip"])).toEqual([
      "📄 a.pdf",
      "📊 b.xlsx",
      "🖼️ c.png",
      "+2 more",
    ]);
    expect(notificationFileLines(["src/a.ts", "src\\a.ts", "SRC/A.ts", " ", "b.md"])).toEqual(["‹› a.ts", "📄 b.md"]);
    expect(notificationFileLines(undefined)).toEqual([]);
    expect(notificationFileLines(["a", "b", "c", "d"])).toEqual(["a", "b", "c", "+1 more"]);
  });

  test("replyFiles: links and path chips, in order, once", () => {
    const md = [
      "Wrote [the report](file:///C:/work/report.pdf) and `src/auth.ts`.",
      "See also <file:///C:/work/report.pdf> and ~/notes/todo.md, plus https://example.com/x.pdf.",
    ].join("\n");
    expect(replyFiles(md)).toEqual(["C:/work/report.pdf", "src/auth.ts", "~/notes/todo.md"]);
  });
});

describe("text", () => {
  test("plainText strips markdown and drops code fences and tables", () => {
    const md = [
      "# Done",
      "",
      "I **updated** the [parser](file:///x/parser.ts) and `auth.ts`, _carefully_.",
      "",
      "```ts",
      "const secret = 1;",
      "```",
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "- first item",
      "- [x] second item",
      "> quoted line",
      "---",
      "<details>",
    ].join("\n");
    const text = plainText(md);
    expect(text).toBe("Done. I updated the parser and auth.ts, carefully. first item. second item. quoted line");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("|");
  });

  test("clip cuts at a word boundary with an ellipsis", () => {
    expect(clip("short", 10)).toBe("short");
    const out = clip("The quick brown fox jumps over the lazy dog", 20);
    expect(out).toBe("The quick brown fox…");
    expect(len(out)).toBeLessThanOrEqual(20);
    // No space to cut at: a hard cut.
    expect(clip("a".repeat(30), 10)).toBe(`${"a".repeat(9)}…`);
    // Trailing punctuation goes before the ellipsis.
    expect(clip("Updated the parser, then the lexer and more", 20)).toBe("Updated the parser…");
  });

  test("leadSentences: the first sentence or two, headings skipped", () => {
    expect(leadSentences("## Summary\n\nI've finished the market analysis and generated the following files:\n\n- report.pdf")).toBe(
      "I've finished the market analysis and generated the following files:",
    );
    expect(leadSentences("Fixed it. Tests pass. Also refactored a lot of unrelated things.")).toBe("Fixed it. Tests pass.");
    expect(leadSentences("Updated auth.ts and resolved all 3 failing tests. Next I'd look at the cache layer.")).toBe(
      "Updated auth.ts and resolved all 3 failing tests. Next I'd look at the cache layer.",
    );
    const long = `${"word ".repeat(60)}end.`;
    const out = leadSentences(long);
    expect(len(out)).toBeLessThanOrEqual(BODY_MAX);
    expect(out.endsWith("…")).toBe(true);
    expect(leadSentences("```\nonly code\n```")).toBe("");
    expect(leadSentences("# Only a heading")).toBe("Only a heading");
  });

  test("roleLabel", () => {
    expect(roleLabel("researcher")).toBe("Research");
    expect(roleLabel("licensing")).toBe("Licensing");
    expect(roleLabel("default")).toBe("");
    expect(roleLabel(undefined)).toBe("");
    expect(roleLabel("development")).toBe("Development");
  });
});

describe("buildNotification", () => {
  test("handoff: the mock's first entry", () => {
    const n = buildNotification({
      kind: "handoff",
      sessionId: "s1",
      sessionTitle: "Market analysis",
      agent: { name: "Claude Code", nickname: "Atlas", role: "researcher" },
      text: "I've finished the market analysis and generated the following files:\n\n- [report.pdf](file:///C:/w/report.pdf)\n- [findings.xlsx](file:///C:/w/findings.xlsx)",
      files: ["C:/w/report.pdf", "C:/w/findings.xlsx"],
    });
    expect(n).toEqual({
      title: "Atlas (Research)",
      body: "I've finished the market analysis and generated the following files:",
      fileLines: ["📄 report.pdf", "📊 findings.xlsx"],
      tag: "teacode:s1",
      kind: "handoff",
      sessionId: "s1",
      actions: [
        { id: "open", title: "Open" },
        { id: "reply", title: "Reply" },
      ],
    });
    expect(notificationText(n)).toBe(
      "I've finished the market analysis and generated the following files:\n📄 report.pdf\n📊 findings.xlsx",
    );
  });

  test("title: name and session when there is no role; nickname wins; fallbacks", () => {
    expect(buildNotification({ kind: "handoff", sessionId: "s", sessionTitle: "Fix the build", agent: { name: "Codex" } }).title).toBe(
      "Codex · Fix the build",
    );
    expect(
      buildNotification({ kind: "handoff", sessionId: "s", sessionTitle: "Fix", agent: { name: "Codex", nickname: "Architect", role: "default" } })
        .title,
    ).toBe("Architect · Fix");
    expect(buildNotification({ kind: "handoff", sessionId: "s", sessionTitle: "Fix the build" }).title).toBe("Fix the build");
    expect(buildNotification({ kind: "handoff", sessionId: "s" }).title).toBe("teacode");
    // A long session title is clipped so the title stays short.
    const t = buildNotification({
      kind: "handoff",
      sessionId: "s",
      sessionTitle: "A very long session title that goes on and on about many things",
      agent: { name: "Claude" },
    }).title;
    expect(len(t)).toBeLessThanOrEqual(60);
    expect(t.startsWith("Claude · A very long session")).toBe(true);
    expect(t.endsWith("…")).toBe(true);
  });

  test("handoff with no text says it finished", () => {
    expect(buildNotification({ kind: "handoff", sessionId: "s", text: "```\ncode\n```" }).body).toBe("Finished. Your turn.");
  });

  test("question: Asked: plus short options", () => {
    const n = buildNotification({
      kind: "question",
      sessionId: "s",
      agent: { name: "Claude Code" },
      text: "Which database should I use?",
      options: ["Postgres", "SQLite", "Other"],
    });
    expect(n.body).toBe("Asked: Which database should I use? (Postgres / SQLite / Other)");
    expect(n.kind).toBe("question");
    expect(n.actions?.map((a) => a.id)).toEqual(["open", "reply"]);
    // Long options are left out.
    expect(
      buildNotification({
        kind: "question",
        sessionId: "s",
        text: "Pick one",
        options: ["A very long option label that keeps going", "B"],
      }).body,
    ).toBe("Asked: Pick one");
    // A long question is clipped to fit.
    const long = buildNotification({ kind: "question", sessionId: "s", text: "Why ".repeat(80), options: ["Yes", "No"] }).body;
    expect(len(long)).toBeLessThanOrEqual(BODY_MAX);
    expect(long.endsWith("… (Yes / No)")).toBe(true);
  });

  test("failure: Turn failed: <first line>, no files, no reply action", () => {
    const n = buildNotification({
      kind: "failure",
      sessionId: "s",
      agent: { name: "Codex" },
      text: "Turn failed: 429 rate limited\nstack trace line\nmore",
      files: ["a.ts"],
    });
    expect(n.body).toBe("Turn failed: 429 rate limited");
    expect(n.fileLines).toEqual([]);
    expect(n.actions).toEqual([{ id: "open", title: "Open" }]);
    expect(buildNotification({ kind: "failure", sessionId: "s" }).body).toBe("Turn failed.");
    expect(len(buildNotification({ kind: "failure", sessionId: "s", text: "x ".repeat(200) }).body)).toBeLessThanOrEqual(BODY_MAX);
  });

  test("preview off: no message content and no files", () => {
    const base = { sessionId: "s", text: "secret words in `secret.ts`", files: ["secret.ts"], preview: false } as const;
    const handoff = buildNotification({ ...base, kind: "handoff" });
    const question = buildNotification({ ...base, kind: "question", options: ["secret", "other"] });
    const failure = buildNotification({ ...base, kind: "failure" });
    for (const n of [handoff, question, failure]) {
      expect(JSON.stringify(n)).not.toContain("secret");
      expect(n.fileLines).toEqual([]);
    }
    expect(handoff.body).toBe("Finished. Your turn.");
    expect(question.body).toBe("Has a question for you.");
    expect(failure.body).toBe("Turn failed.");
  });

  test("grouping: every kind about one session shares one tag", () => {
    const tags = (["handoff", "question", "failure"] as const).map((kind) => buildNotification({ kind, sessionId: "@peer/s9" }).tag);
    expect(new Set(tags)).toEqual(new Set([notificationTag("@peer/s9")]));
    expect(notificationTag("a")).not.toBe(notificationTag("b"));
  });

  test("files beyond three collapse into +N more", () => {
    const n = buildNotification({ kind: "handoff", sessionId: "s", text: "Done.", files: ["a.pdf", "b.csv", "c.png", "d.mp3", "e.mov"] });
    expect(n.fileLines).toEqual(["📄 a.pdf", "📊 b.csv", "🖼️ c.png", "+2 more"]);
    expect(notificationText({ body: "Done.", fileLines: [] })).toBe("Done.");
  });
});
