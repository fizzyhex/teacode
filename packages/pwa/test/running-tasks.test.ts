import { describe, expect, test } from "bun:test";
import {
  buildRunningTasks,
  descendantCount,
  formatElapsed,
  hasRunningTasks,
  runningTasksLabel,
  runningTasksParts,
  type TaskNode,
  type TaskSubagentInfo,
  type TaskToolInfo,
} from "../src/lib/running-tasks.ts";

const T0 = "2026-12-08T01:00:00.000Z";
const shell = (id: string, status = "backgrounded", command = `sleep ${id}`): TaskToolInfo => ({
  id,
  title: "Run bash command",
  status,
  command,
  logPath: `~/.chat/x/${id}.log`,
  startedAt: T0,
});
const sub = (id: string, over: Partial<TaskSubagentInfo> = {}): TaskSubagentInfo => ({
  id,
  title: `Task ${id}`,
  model: "openai/gpt-x",
  status: "running",
  createdAt: T0,
  tools: [],
  ...over,
});
const shape = (nodes: TaskNode[]): unknown[] =>
  nodes.map((n) => (n.children.length ? { [n.id]: shape(n.children) } : n.id));

describe("running tasks tree", () => {
  test("nothing running: empty, no label", () => {
    const t = buildRunningTasks({
      tools: [shell("a", "completed")],
      subagents: [sub("s", { status: "completed" })],
    });
    expect(hasRunningTasks(t)).toBe(false);
    expect(runningTasksLabel(t)).toBe("");
  });

  test("nests subagents and their shells; the main agent's shells form their own group", () => {
    const t = buildRunningTasks({
      tools: [shell("main1"), shell("done", "completed")],
      subagents: [
        sub("p", { tools: [shell("pTool")] }),
        sub("c", { parentSubagentId: "p", tools: [shell("cTool"), shell("cOld", "failed")] }),
        sub("g", { parentSubagentId: "c" }),
        sub("other"),
      ],
    });
    expect(shape(t.subagents)).toEqual([{ p: [{ c: ["g", "cTool"] }, "pTool"] }, "other"]);
    expect(shape(t.commands)).toEqual(["main1"]);
    expect(t.counts).toEqual({ subagents: 4, commands: 3, questions: 0 });
    expect(runningTasksLabel(t)).toBe("4 subagents · 3 commands");
    expect(descendantCount(t.subagents[0]!)).toBe(4);
    expect(descendantCount(t.subagents[1]!)).toBe(0);
  });

  test("a child whose parent finished becomes a root; a finished subagent's shell names its owner", () => {
    const t = buildRunningTasks({
      tools: [],
      subagents: [
        sub("gone", { status: "completed", title: "Old work", tools: [shell("left")] }),
        sub("orphan", { parentSubagentId: "gone" }),
      ],
    });
    expect(shape(t.subagents)).toEqual(["orphan"]);
    expect(t.commands).toMatchObject([{ id: "left", owner: "Old work", subagentId: "gone", title: "sleep left" }]);
  });

  test("background questions nest under their subagent and mark it waiting", () => {
    const ask = (id: string, subagentId?: string, background = true) => ({
      id,
      subagentId,
      status: "pending",
      background,
      createdAt: T0,
      questions: [{ question: `Q ${id}?`, header: "H" }],
    });
    const t = buildRunningTasks({
      tools: [shell("cmd")],
      subagents: [sub("s", { tools: [shell("sTool")] }), sub("quiet")],
      asks: [ask("a1", "s"), ask("a2"), ask("a3", "quiet", false), { ...ask("a4"), status: "answered" }],
    });
    // A subagent's questions come before its commands.
    expect(shape(t.subagents)).toEqual([{ s: ["a1", "sTool"] }, { quiet: ["a3"] }]);
    expect(t.subagents.map((n) => n.kind === "subagent" && n.waiting)).toEqual([true, true]);
    expect(shape(t.questions)).toEqual(["a2"]);
    expect(t.questions[0]).toMatchObject({ title: "Q a2?" });
    expect(t.counts).toEqual({ subagents: 2, commands: 2, questions: 3 });
    expect(runningTasksLabel(t)).toBe("3 questions · 2 subagents · 2 commands");
    expect(runningTasksParts(t).map((p) => p.kind)).toEqual(["question", "subagent", "command"]);
  });

  test("only questions pending: the pill is just the question", () => {
    const t = buildRunningTasks({
      tools: [],
      subagents: [],
      asks: [{ id: "q", status: "pending", createdAt: T0, questions: [{ question: "Which?" }] }],
    });
    expect(hasRunningTasks(t)).toBe(true);
    expect(runningTasksLabel(t)).toBe("1 question");
    expect(shape(t.questions)).toEqual(["q"]);
  });

  test("one question, one subagent, one command", () => {
    const t = buildRunningTasks({
      tools: [shell("m")],
      subagents: [sub("s")],
      asks: [{ id: "q", status: "pending", createdAt: T0, questions: [{ question: "Which?" }] }],
    });
    expect(runningTasksLabel(t)).toBe("1 question · 1 subagent · 1 command");
  });

  test("a cycle of parent links still lists each subagent once", () => {
    const t = buildRunningTasks({
      tools: [],
      subagents: [sub("x", { parentSubagentId: "y" }), sub("y", { parentSubagentId: "x" }), sub("self", { parentSubagentId: "self" })],
    });
    expect(shape(t.subagents)).toEqual(["self", { x: ["y"] }]);
  });

  test("model label only when it adds something", () => {
    const t = buildRunningTasks({
      tools: [],
      subagents: [sub("a", { displayName: "GPT X" }), sub("b", { title: "gpt-x" }), sub("c", { title: "" , displayName: "Haiku"})],
    });
    expect(t.subagents.map((n) => (n.kind === "subagent" ? [n.title, n.model] : null))).toEqual([
      ["Task a", "GPT X"],
      ["gpt-x", undefined],
      ["Haiku", undefined],
    ]);
  });

  test("elapsed reads compactly", () => {
    const now = Date.parse(T0);
    expect(formatElapsed(T0, now + 42_000)).toBe("42s");
    expect(formatElapsed(T0, now + 18 * 60_000 + 5000)).toBe("18m");
    expect(formatElapsed(T0, now + 2 * 3600_000)).toBe("2h");
    expect(formatElapsed(T0, now + 2 * 3600_000 + 5 * 60_000)).toBe("2h 5m");
    expect(formatElapsed(T0, now - 5000)).toBe("0s");
    expect(formatElapsed("nope", now)).toBe("");
  });
});
