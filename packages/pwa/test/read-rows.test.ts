import { describe, expect, test } from "bun:test";
import cases from "./fixtures/read-wrapper.json";
import { dropReadWrappers, imageRuns, isImageRead, isReadWrapper, isSingleTcCommand, type ReadRowItem } from "../src/lib/read-rows.ts";
import { planTurnTools, type FoldItem } from "../src/lib/turn-tools.ts";

const at = (s: string) => `2026-01-01T00:00:${s}Z`;
const tool = (id: string, s: string, over: Record<string, unknown> = {}): ReadRowItem & FoldItem => ({
  kind: "tool",
  sortKey: at(s),
  data: { id, tool: "bash", command: "ls", status: "completed", startedAt: at(s), ...over },
});
const read = (id: string, s: string, parent: string, over: Record<string, unknown> = {}) =>
  tool(id, s, { tool: "read", command: undefined, parentToolId: parent, ...over });
const ids = (items: readonly { kind: string; data?: unknown }[]) =>
  items.filter((i) => i.kind === "tool").map((i) => (i.data as { id: string }).id);

describe("which shell calls are only reads", () => {
  // The same cases the desktop is tested against (read_rows.rs).
  for (const [command, want] of cases as [string, boolean][]) {
    test(`${want ? "wrapper" : "kept"}: ${JSON.stringify(command)}`, () => {
      expect(isReadWrapper(command)).toBe(want);
    });
  }
});

describe("drawing a read as a read", () => {
  test("cd dir && tc read a.png: the read stands in for the call, in its place and time", () => {
    const items = [
      tool("sh", "10", { command: "cd /tmp/emb && tc read out.png" }),
      read("tc-1", "11", "sh", { imagePath: "/tmp/emb/out.png", mediaPath: "/tmp/emb/out.png", mediaKind: "image" }),
      tool("later", "20"),
    ];
    const out = dropReadWrappers(items);
    expect(ids(out)).toEqual(["tc-1", "later"]);
    expect((out[0]!.data as { startedAt: string }).startedAt).toBe(at("10"));
    expect(out[0]!.sortKey).toBe(at("10"));
    expect(isImageRead(out[0]!.data as never)).toBe(true);
  });

  test("several files: every read stands in, in order", () => {
    const items = [
      tool("sh", "10", { command: "tc read a.png b.png" }),
      read("r1", "11", "sh", { imagePath: "/w/a.png" }),
      read("r2", "12", "sh", { imagePath: "/w/b.png" }),
    ];
    expect(ids(dropReadWrappers(items))).toEqual(["r1", "r2"]);
  });

  test("a text read keeps its read row", () => {
    const items = [tool("sh", "10", { command: "cd src && tc read main.ts" }), read("r1", "11", "sh", { detail: "1-9 / 9" })];
    const out = dropReadWrappers(items);
    expect(ids(out)).toEqual(["r1"]);
    expect(isImageRead(out[0]!.data as never)).toBe(false);
  });

  test("a script, or anything beside the read, keeps its call", () => {
    for (const command of ["bash show.sh", "make && tc read out.png", "echo hi; tc read a.png"]) {
      const items = [tool("sh", "10", { command }), read("r1", "11", "sh", { imagePath: "/w/a.png" })];
      expect(ids(dropReadWrappers(items))).toEqual(["sh", "r1"]);
    }
  });

  test("a call with children that aren't all reads keeps its call", () => {
    const items = [
      tool("sh", "10", { command: "cd x && tc read a.png" }),
      read("r1", "11", "sh", { imagePath: "/w/a.png" }),
      tool("b", "12", { tool: "browser", command: undefined, parentToolId: "sh" }),
    ];
    expect(ids(dropReadWrappers(items))).toEqual(["sh", "r1", "b"]);
  });

  test("a read wrapper without its read yet (or a failed run) is untouched", () => {
    const items = [tool("sh", "10", { command: "cd nowhere && tc read a.png", status: "failed", exitCode: 1 })];
    expect(ids(dropReadWrappers(items))).toEqual(["sh"]);
  });

  test("images next to each other share one row of tiles; others stay out of it", () => {
    const items = [
      read("r1", "11", "x", { imagePath: "/w/a.png" }),
      read("r2", "12", "x", { mediaPath: "/w/b.png", mediaKind: "image" }),
      read("v", "13", "x", { mediaPath: "/w/c.mp4", mediaKind: "video" }),
      read("r3", "14", "x", { imagePath: "/w/d.png" }),
    ];
    const { lead, followers } = imageRuns(items);
    expect([...lead.keys()]).toEqual(["r1", "r3"]);
    expect(lead.get("r1")!.map((t) => t.id)).toEqual(["r1", "r2"]);
    expect([...followers]).toEqual(["r2"]);
  });
});

describe("folding a turn that holds an image read", () => {
  test("the image doesn't keep its shell call open, and stays itself", () => {
    const items = [
      tool("sh", "02", { command: "make && tc read out.png" }),
      read("r1", "03", "sh", { imagePath: "/w/out.png" }),
      { kind: "turn", data: { id: "t1", startedAt: at("00"), finishedAt: at("05") } } as FoldItem,
    ];
    const plan = planTurnTools(items, () => false);
    expect([...plan.hidden]).toEqual(["sh"]);
    expect(plan.turns.get("t1")!.count).toBe(1);
  });

  test("a wrapper's read stands in for it in the fold's count", () => {
    const stood = dropReadWrappers([
      tool("sh", "02", { command: "cd d && tc read notes.txt" }),
      read("r1", "03", "sh"),
      { kind: "turn", data: { id: "t1", startedAt: at("00"), finishedAt: at("05") } } as ReadRowItem & FoldItem,
    ]);
    const plan = planTurnTools(stood as FoldItem[], () => false);
    expect([...plan.hidden]).toEqual(["r1"]);
    expect(plan.turns.get("t1")!.count).toBe(1);
  });
});

describe("a tc memory call shows its memory row alone", () => {
  const mem = (id: string, s: string, parent: string) =>
    tool(id, s, { tool: "memory", command: undefined, parentToolId: parent, memoryUndo: { id: "u1" } });

  test("while the call still runs, only the memory row shows, in the call's place", () => {
    const items = [
      tool("sh", "10", { command: "tc memory save tabs -t feedback -d \"Use tabs\"", status: "running" }),
      mem("m1", "11", "sh"),
      tool("later", "20"),
    ];
    const out = dropReadWrappers(items);
    expect(ids(out)).toEqual(["m1", "later"]);
    expect((out[0]!.data as { startedAt: string }).startedAt).toBe(at("10"));
  });

  test("a heredoc body is part of the one command", () => {
    const items = [tool("sh", "10", { command: "tc memory save x -t project -d \"d\" <<'EOF'\nbody; more\nEOF" }), mem("m1", "11", "sh")];
    expect(ids(dropReadWrappers(items))).toEqual(["m1"]);
  });

  test("a chain, or a call before its memory row arrives, keeps the call", () => {
    expect(ids(dropReadWrappers([tool("sh", "10", { command: "cd x && tc memory list" }), mem("m1", "11", "sh")]))).toEqual(["sh", "m1"]);
    expect(ids(dropReadWrappers([tool("sh", "10", { command: "tc memory list", status: "running" })]))).toEqual(["sh"]);
  });

  test("the single-command rule matches the desktop's", () => {
    expect(isSingleTcCommand("tc memory list")).toBe(true);
    expect(isSingleTcCommand("teacode memory show a")).toBe(true);
    expect(isSingleTcCommand("tc memory list | head")).toBe(false);
    expect(isSingleTcCommand("echo hi; tc memory list")).toBe(false);
    expect(isSingleTcCommand("ls")).toBe(false);
  });
});
