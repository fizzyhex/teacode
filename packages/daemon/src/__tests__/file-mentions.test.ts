import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sectionEditedNote, withFilePaths } from "../context/system-prompt.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { SessionStore } from "../storage/session-store.ts";

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup) await c();
  cleanup = [];
});

describe("file mentions", () => {
  const files = [
    { label: "plan.md", path: "/work/plan.md" },
    { label: "docs/plan.md", path: "/work/docs/plan.md" },
  ];

  test("each @label becomes its absolute path", () => {
    expect(withFilePaths("Compare @plan.md, and @docs/plan.md.", files)).toBe(
      "Compare `/work/plan.md`, and `/work/docs/plan.md`.",
    );
  });

  test("only whole tokens are replaced, and agents are left alone", () => {
    expect(withFilePaths("@Claude read x@plan.md and @plan.mdx", files)).toBe(
      "@Claude read x@plan.md and @plan.mdx",
    );
  });

  test("a line suffix names lines next to the path", () => {
    expect(withFilePaths("See @plan.md:12-40, @plan.md:7 and @plan.md:9-3.", files)).toBe(
      "See `/work/plan.md` (lines 12-40), `/work/plan.md` (line 7) and `/work/plan.md` (lines 3-9).",
    );
    expect(withFilePaths("Fix @docs/plan.md:5- now", files)).toBe("Fix `/work/docs/plan.md` (line 5) now");
    expect(withFilePaths("Read @plan.md: then stop", files)).toBe("Read `/work/plan.md`: then stop");
  });

  test("no files, no change", () => {
    expect(withFilePaths("@plan.md", [])).toBe("@plan.md");
  });

  test("edits are announced by display path", () => {
    expect(sectionEditedNote("~/.chat/s1/response-00002.md")).toContain(
      "The user edited ~/.chat/s1/response-00002.md.",
    );
  });
});

describe("chat.send with files", () => {
  test("the agent reads paths, the log keeps the files, and edits are announced first", async () => {
    const root = await mkdtemp(join(tmpdir(), "teacode-files-test-"));
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    const engine = new SessionEngine({ store });
    cleanup.push(async () => {
      await engine.shutdown();
      await rm(root, { recursive: true, force: true });
    });
    // No provider: stop before the turn runs.
    (engine as unknown as { runAgentLoop: () => Promise<void> }).runAgentLoop = async () => {};

    const session = await engine.createSession({ title: "Files" });
    const plan = { label: "plan.md", path: join(root, "plan.md") };
    await engine.sendMessage({
      sessionId: session.id,
      text: "Tighten @plan.md please.",
      files: [plan],
      editedFiles: ["~/.chat/x/response-00001.md"],
    });

    const log = await store.readLog(session.id);
    const noteIx = log.findIndex((e) => e.type === "note");
    const userIx = log.findIndex((e) => e.type === "user");
    expect(noteIx).toBeGreaterThanOrEqual(0);
    expect(noteIx).toBeLessThan(userIx);
    const user = log[userIx]!;
    if (user.type !== "user") throw new Error("expected a user entry");
    expect(user.text).toBe("Tighten @plan.md please.");
    expect(user.agentText).toContain(`\`${plan.path}\``);
    expect(user.mentions.map((m) => m.agent)).not.toContain("plan.md");
    expect(user.files).toEqual([plan]);
  });
});
