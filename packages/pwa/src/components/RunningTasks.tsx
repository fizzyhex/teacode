// The one pill above the composer ("1 question · 2 subagents · 1 command"):
// tap it and a card opens upward with what is still going on, as a tree
// (lib/running-tasks.ts). Questions come first and carry the accent: they
// need the user. Tap a row to open it (a subagent's tab; a shell's row in its
// owner's transcript, opened to its output; a question's card, scrolled to and
// focused), ■ to stop it; stopping something with running children asks once
// more. Anyone who may drive can stop a subagent or command. Desktop:
// crates/teacode-ui/src/app/running_tasks.rs.

import { computed, signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  buildRunningTasks,
  descendantCount,
  formatElapsed,
  hasRunningTasks,
  runningTasksParts,
  type TaskNode,
} from "../lib/running-tasks.ts";
import { activeSession, activeSubagentId, canChat, canDrive, rpc, showToast } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { drawTranscriptItem } from "./Transcript.tsx";
import { useConfirmTap } from "./useConfirmTap.ts";
import { useDismiss } from "./useDismiss.ts";

const runningTasks = computed(() => {
  const s = activeSession.value;
  return s ? buildRunningTasks(s) : null;
});

/** Open across re-renders; closes itself when nothing is left. */
const open = signal(false);

/** Ticks once a second while the card is open, for the elapsed times. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function canStop(node: TaskNode): boolean {
  if (node.kind !== "ask") return canDrive.value;
  return canChat.value;
}

async function stopNode(node: TaskNode): Promise<void> {
  const sessionId = activeSession.value?.id;
  if (!sessionId) return;
  navigator.vibrate?.(10);
  try {
    if (node.kind === "shell") await rpc.call("tool.stop", { sessionId, toolId: node.id });
    else if (node.kind === "subagent") await rpc.call("subagent.close", { sessionId, subagentId: node.id });
    else await rpc.call("ask.dismiss", { sessionId, askId: node.id });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not stop it.");
  }
}

/** Once the tab has rendered: bring an element of its transcript into view. */
function reveal(id: string, then?: (el: HTMLElement) => void, retry = true): void {
  setTimeout(() => {
    const el = document.getElementById(id);
    if (!el) {
      // Further back than the transcript is drawn: draw from there, then look once more.
      if (retry) {
        drawTranscriptItem(id.replace(/^(?:tool|ask)-/, ""));
        reveal(id, then, false);
      }
      return;
    }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    then?.(el);
  }, 60);
}

function openNode(node: TaskNode): void {
  open.value = false;
  if (node.kind === "subagent") {
    activeSubagentId.value = node.id;
  } else if (node.kind === "shell") {
    // Its row in the owner's transcript, opened: the command and its live output.
    activeSubagentId.value = node.subagentId ?? null;
    reveal(`tool-${node.id}`, (row) => {
      if (!row.querySelector(".tool-details")) row.querySelector<HTMLElement>(".tool-summary")?.click();
    });
  } else {
    activeSubagentId.value = node.subagentId ?? null;
    // As the old questions pill did: scroll to its card and focus it.
    reveal(`ask-${node.id}`, (card) => card.focus({ preventScroll: true }));
  }
}

function StatusMark({ node }: { node: TaskNode }) {
  const waiting = node.kind === "ask" || (node.kind === "subagent" && node.waiting);
  return <span class={waiting ? "rt-mark rt-mark-waiting" : "rt-mark"} aria-hidden="true" />;
}

function TaskRow({ node, depth, now }: { node: TaskNode; depth: number; now: number }) {
  const children = descendantCount(node);
  const [armed, tap] = useConfirmTap(() => void stopNode(node));
  const stoppable = canStop(node);
  const waiting = node.kind === "subagent" && node.waiting;
  const aside = node.kind === "subagent" ? node.model : node.kind === "shell" ? node.owner : undefined;
  return (
    <>
      <div
        class={`rt-row rt-row-${node.kind}`}
        role="treeitem"
        aria-level={depth + 1}
        tabIndex={0}
        onClick={() => openNode(node)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openNode(node);
          }
        }}
      >
        {Array.from({ length: depth }, (_, i) => (
          <span key={i} class={i === depth - 1 ? "rt-guide rt-guide-tick" : "rt-guide"} aria-hidden="true" />
        ))}
        <StatusMark node={node} />
        <span class="rt-title">{node.title}</span>
        {aside && <span class="rt-aside">{aside}</span>}
        {waiting && <span class="rt-waiting">waiting</span>}
        <span class="rt-elapsed">{formatElapsed(node.startedAt, now)}</span>
        {stoppable && (
          <button
            type="button"
            class={armed ? "rt-stop rt-stop-armed" : "rt-stop"}
            aria-label={armed ? `Stop it and ${children} more` : node.kind === "ask" ? "Dismiss" : "Stop"}
            title={node.kind === "ask" ? "Dismiss" : "Stop"}
            onClick={(e) => {
              e.stopPropagation();
              if (children > 0) tap();
              else void stopNode(node);
            }}
          >
            {armed ? <span>Stop {children + 1}?</span> : <Icon name="stop-fill" class="icon-xs" />}
          </button>
        )}
      </div>
      {node.children.map((c) => (
        <TaskRow key={`${c.kind}:${c.id}`} node={c} depth={depth + 1} now={now} />
      ))}
    </>
  );
}

function Group({ label, nodes, now }: { label?: string; nodes: TaskNode[]; now: number }) {
  if (nodes.length === 0) return null;
  return (
    <div class="rt-group" role="group">
      {label && <div class="rt-group-label">{label}</div>}
      {nodes.map((n) => (
        <TaskRow key={`${n.kind}:${n.id}`} node={n} depth={0} now={now} />
      ))}
    </div>
  );
}

export function RunningTasks() {
  const tasks = runningTasks.value;
  const any = tasks !== null && hasRunningTasks(tasks);
  const isOpen = open.value && any;
  const now = useNow(isOpen);
  const ref = useRef<HTMLDivElement | null>(null);
  useDismiss(ref, isOpen, () => (open.value = false));
  useEffect(() => {
    if (!any) open.value = false;
  }, [any]);
  if (!tasks || !any) return null;
  const asking = tasks.counts.questions > 0;
  return (
    <div class="running-tasks" ref={ref}>
      {isOpen && (
        <div class="rt-card" role="tree" aria-label="Running tasks">
          <Group label="Questions" nodes={tasks.questions} now={now} />
          <Group nodes={tasks.subagents} now={now} />
          <Group label="Background commands" nodes={tasks.commands} now={now} />
        </div>
      )}
      <button
        type="button"
        class={`running-tasks-pill${isOpen ? " running-tasks-pill-open" : ""}${asking ? " running-tasks-pill-asking" : ""}`}
        aria-expanded={isOpen}
        onClick={() => (open.value = !open.value)}
      >
        <span class="rt-pill-mark" aria-hidden="true" />
        <span>
          {runningTasksParts(tasks).map((p, i) => (
            <>
              {i > 0 && " · "}
              {p.kind === "question" ? <span class="rt-pill-question">{p.text}</span> : p.text}
            </>
          ))}
        </span>
        <Icon name={isOpen ? "caret-down" : "caret-up"} class="icon-xs rt-caret" />
      </button>
    </div>
  );
}
