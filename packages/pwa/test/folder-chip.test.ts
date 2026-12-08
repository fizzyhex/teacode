import { describe, expect, test } from "bun:test";
import { folderChip, pendingFolderLabel, sessionFolder, sessionRowFolder } from "../src/lib/format.ts";

describe("the composer's folder chip", () => {
  test("a new session shows its default folder as pending, with a way to unset it", () => {
    const chip = folderChip({ pendingCwd: "~/teacode/ab12cd34" });
    expect(chip.kind).toBe("pending");
    expect(chip.label).toBe("teacode/ab12cd34");
    expect(chip.title).toContain("Created when you send your first message");
    expect(chip.title).toContain("~/teacode/ab12cd34");
    expect(chip.clearable).toBe(true);
  });

  test("once made it is a folder like any other", () => {
    const chip = folderChip({ cwd: "C:\\Users\\me\\teacode\\2026-12-08-tennis-ball-ab12cd34" });
    expect(chip).toEqual({
      label: "2026-12-08-tennis-ball-ab12cd34",
      title: "C:\\Users\\me\\teacode\\2026-12-08-tennis-ball-ab12cd34",
      kind: "set",
      clearable: true,
    });
    expect(folderChip({ cwd: "/home/me/proj/", pendingCwd: undefined }).label).toBe("proj");
  });

  test("unset reads ~ with nothing left to unset", () => {
    expect(folderChip({ cwd: "~" })).toEqual({ label: "~", title: "Working folder: home", kind: "home", clearable: false });
    // A stale pending name never wins over the user's choice of home.
    expect(folderChip({ cwd: "~", pendingCwd: "~/teacode/ab12cd34" }).kind).toBe("home");
  });

  test("an older session with no folder is home too", () => {
    expect(folderChip({}).kind).toBe("home");
  });
});

describe("folder helpers", () => {
  test("sessionFolder treats ~ and blank as no folder", () => {
    expect(sessionFolder("~")).toBeUndefined();
    expect(sessionFolder(" ")).toBeUndefined();
    expect(sessionFolder(undefined)).toBeUndefined();
    expect(sessionFolder(" /a/b ")).toBe("/a/b");
  });

  test("pendingFolderLabel keeps the last two segments", () => {
    expect(pendingFolderLabel("~/teacode/ab12cd34")).toBe("teacode/ab12cd34");
    expect(pendingFolderLabel("C:\\Users\\me\\teacode\\ab12cd34")).toBe("teacode/ab12cd34");
    expect(pendingFolderLabel("~")).toBe("~");
  });

  test("the sidebar row names the folder, its pending default, or ~; older sessions keep no label", () => {
    expect(sessionRowFolder({ cwd: "/home/me/proj" })).toBe("…/me/proj");
    expect(sessionRowFolder({ cwd: "/work/proj" })).toBe("/work/proj");
    expect(sessionRowFolder({ cwd: "/home/me/work/proj" })).toBe("…/work/proj");
    expect(sessionRowFolder({ pendingCwd: "~/teacode/ab12cd34" })).toBe("teacode/ab12cd34");
    expect(sessionRowFolder({ cwd: "~" })).toBe("~");
    expect(sessionRowFolder({})).toBe("");
  });
});
