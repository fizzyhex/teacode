// What is still running in a session, as the tree the running-tasks pill
// above the composer opens (components/RunningTasks.tsx; desktop:
// crates/teacode-ui/src/app/running_tasks.rs builds the same tree).
//
// - Running subagents, nested under the subagent that started them.
// - Backgrounded shells, under the subagent that started them; the main
//   agent's (and those of a subagent that already finished) sit in their own
//   "Background commands" group.
// - Every unanswered `tc ask` question, under the subagent that asked it,
//   else in a "Questions" group at the top. They come first in the summary
//   too: they are what needs the user.
// Finished things drop out; with nothing left the pill is gone.

/** The bits of a shell this needs (`ToolRunInfo` has them). */
export interface TaskToolInfo {
  id: string;
  title: string;
  status: string;
  command?: string | null;
  logPath?: string | null;
  startedAt: string;
}

/** The bits of a subagent this needs (`SubagentDetail` has them). */
export interface TaskSubagentInfo {
  id: string;
  parentSubagentId?: string;
  title: string;
  model: string;
  displayName?: string;
  status: string;
  createdAt: string;
  tools: TaskToolInfo[];
}

/** The bits of an ask this needs (`AskInfo` has them). */
export interface TaskAskInfo {
  id: string;
  subagentId?: string;
  status: string;
  background?: boolean;
  createdAt: string;
  questions: { question: string; header?: string }[];
}

export interface TaskSessionInfo {
  tools: TaskToolInfo[];
  subagents: TaskSubagentInfo[];
  asks?: TaskAskInfo[];
}

export type TaskNode =
  | {
      kind: "subagent";
      id: string;
      title: string;
      /** The model, when it says more than the title. */
      model?: string;
      /** It waits on the user (an unanswered question). */
      waiting: boolean;
      startedAt: string;
      children: TaskNode[];
    }
  | {
      kind: "shell";
      id: string;
      subagentId?: string;
      /** The command's first line, else the tool's title. */
      title: string;
      /** The finished subagent that left it running. */
      owner?: string;
      logPath?: string;
      startedAt: string;
      children: TaskNode[];
    }
  | {
      kind: "ask";
      id: string;
      subagentId?: string;
      title: string;
      startedAt: string;
      children: TaskNode[];
    };

export interface RunningTasks {
  subagents: TaskNode[];
  commands: TaskNode[];
  questions: TaskNode[];
  counts: { subagents: number; commands: number; questions: number };
}

const isBackgroundShell = (t: TaskToolInfo) => t.status === "backgrounded";
const isPendingAsk = (a: TaskAskInfo) => a.status === "pending";

function shellNode(t: TaskToolInfo, subagentId?: string, owner?: string): TaskNode {
  const first = t.command?.split(/\r?\n/)[0]?.trim();
  return {
    kind: "shell",
    id: t.id,
    subagentId,
    title: first || t.title,
    owner,
    logPath: t.logPath ?? undefined,
    startedAt: t.startedAt,
    children: [],
  };
}

function askTitle(a: TaskAskInfo): string {
  const q = a.questions[0];
  return q?.question.trim() || q?.header?.trim() || "A question";
}

function askNode(a: TaskAskInfo): TaskNode {
  return { kind: "ask", id: a.id, subagentId: a.subagentId, title: askTitle(a), startedAt: a.createdAt, children: [] };
}

function subagentTitle(s: TaskSubagentInfo): string {
  return s.title.trim() || s.displayName || s.model;
}

function modelLabel(s: TaskSubagentInfo): string | undefined {
  const label = (s.displayName?.trim() || s.model.split("/").pop() || "").trim();
  return label && label.toLowerCase() !== subagentTitle(s).toLowerCase() ? label : undefined;
}

export function buildRunningTasks(session: TaskSessionInfo): RunningTasks {
  const running = session.subagents.filter((s) => s.status === "running");
  const runningIds = new Set(running.map((s) => s.id));
  const asks = session.asks ?? [];
  const waitingSubs = new Set(asks.filter((a) => a.status === "pending" && a.subagentId).map((a) => a.subagentId!));

  const asksBySub = new Map<string, TaskAskInfo[]>();
  const questions: TaskNode[] = [];
  let questionCount = 0;
  for (const a of asks) {
    if (!isPendingAsk(a)) continue;
    questionCount++;
    if (a.subagentId && runningIds.has(a.subagentId)) {
      asksBySub.set(a.subagentId, [...(asksBySub.get(a.subagentId) ?? []), a]);
    } else {
      questions.push(askNode(a));
    }
  }

  const childrenOf = new Map<string, TaskSubagentInfo[]>();
  const roots: TaskSubagentInfo[] = [];
  for (const s of running) {
    const parent = s.parentSubagentId;
    if (parent && parent !== s.id && runningIds.has(parent)) {
      childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), s]);
    } else {
      roots.push(s);
    }
  }

  let commandCount = 0;
  const seen = new Set<string>();
  const build = (s: TaskSubagentInfo): TaskNode | null => {
    if (seen.has(s.id)) return null;
    seen.add(s.id);
    const children: TaskNode[] = [];
    for (const c of childrenOf.get(s.id) ?? []) {
      const node = build(c);
      if (node) children.push(node);
    }
    for (const t of s.tools.filter(isBackgroundShell)) {
      commandCount++;
      children.push(shellNode(t, s.id));
    }
    // Questions first among a subagent's children: they wait on the user.
    children.unshift(...(asksBySub.get(s.id) ?? []).map(askNode));
    return {
      kind: "subagent",
      id: s.id,
      title: subagentTitle(s),
      model: modelLabel(s),
      waiting: waitingSubs.has(s.id),
      startedAt: s.createdAt,
      children,
    };
  };

  const subagents: TaskNode[] = [];
  // Roots first; then anything only reachable through a cycle of parent links.
  for (const s of [...roots, ...running]) {
    const node = build(s);
    if (node) subagents.push(node);
  }

  const commands: TaskNode[] = [];
  for (const t of session.tools.filter(isBackgroundShell)) {
    commandCount++;
    commands.push(shellNode(t));
  }
  for (const s of session.subagents) {
    if (runningIds.has(s.id)) continue;
    for (const t of s.tools.filter(isBackgroundShell)) {
      commandCount++;
      commands.push(shellNode(t, s.id, subagentTitle(s)));
    }
  }

  return {
    subagents,
    commands,
    questions,
    counts: { subagents: running.length, commands: commandCount, questions: questionCount },
  };
}

export function hasRunningTasks(t: RunningTasks): boolean {
  return t.counts.subagents + t.counts.commands + t.counts.questions > 0;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export type SummaryPart = { kind: "question" | "subagent" | "command"; text: string };

/** The summary's pieces, questions first: "1 question", "2 subagents", "1 command". */
export function runningTasksParts(t: RunningTasks): SummaryPart[] {
  const parts: SummaryPart[] = [];
  if (t.counts.questions) parts.push({ kind: "question", text: plural(t.counts.questions, "question", "questions") });
  if (t.counts.subagents) parts.push({ kind: "subagent", text: plural(t.counts.subagents, "subagent", "subagents") });
  if (t.counts.commands) parts.push({ kind: "command", text: plural(t.counts.commands, "command", "commands") });
  return parts;
}

/** "1 question · 2 subagents · 1 command". */
export function runningTasksLabel(t: RunningTasks): string {
  return runningTasksParts(t)
    .map((p) => p.text)
    .join(" · ");
}

/** Everything under a node that stopping it stops too. */
export function descendantCount(node: TaskNode): number {
  return node.children.reduce((n, c) => n + 1 + descendantCount(c), 0);
}

/** "42s", "18m", "2h 5m". */
export function formatElapsed(fromIso: string, nowMs = Date.now()): string {
  const from = Date.parse(fromIso);
  if (!Number.isFinite(from)) return "";
  const secs = Math.max(0, Math.floor((nowMs - from) / 1000));
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}
