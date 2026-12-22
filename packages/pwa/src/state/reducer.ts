import type {
  ChatSection,
  CompactionInfo,
  DaemonEvent,
  PermissionRequest,
  ScheduleState,
  SessionDetail,
  SessionSummary,
  SubagentDetail,
  ToolRunInfo,
  UserMessage,
} from "../lib/protocol.ts";

export interface StreamingThinking {
  turnId: string;
  agent?: string;
  /** The reasoning since the turn's latest reply or tool: what comes next, not the whole turn's. */
  text: string;
  /** A reply began after `text`: the next reasoning starts afresh. */
  stale?: boolean;
}

/**
 * Live reasoning follows the turn: it belongs after the latest reply or
 * tool, so a reply that lands or a tool that starts ends it, and one that
 * starts streaming makes the next reasoning start afresh.
 */
function settleThinking(
  thinkingByKey: Record<string, StreamingThinking>,
  key: string,
  how: "clear" | "stale",
): Record<string, StreamingThinking> {
  const prev = thinkingByKey[key];
  if (!prev || (how === "clear" ? !prev.text && !prev.stale : prev.stale || !prev.text)) return thinkingByKey;
  return { ...thinkingByKey, [key]: how === "clear" ? { ...prev, text: "", stale: false } : { ...prev, stale: true } };
}

export interface SessionViewPatch {
  session: SessionDetail | null;
  sessions: SessionSummary[];
  permissions: PermissionRequest[];
  thinkingByKey: Record<string, StreamingThinking>;
  toolOutputs: Record<string, string>;
}

export function turnKey(sessionId: string, subagentId?: string): string {
  return subagentId ? `${sessionId}:${subagentId}` : sessionId;
}

/**
 * The replies still being written (`sessionId/sectionId`) after `event`: one is from its first
 * delta until it lands (section.updated), is dropped, or its turn ends. The same set comes back
 * when nothing changed.
 */
export function trackStreamingSections(writing: ReadonlySet<string>, event: DaemonEvent): ReadonlySet<string> {
  const without = (drop: (key: string) => boolean) => {
    const next = new Set([...writing].filter((k) => !drop(k)));
    return next.size === writing.size ? writing : next;
  };
  switch (event.type) {
    case "section.delta": {
      const key = `${event.sessionId}/${event.sectionId}`;
      return writing.has(key) ? writing : new Set([...writing, key]);
    }
    case "section.updated":
      return without((k) => k === `${event.sessionId}/${event.section.id}`);
    case "section.dropped":
      return without((k) => k === `${event.sessionId}/${event.sectionId}`);
    case "turn.finished":
      return event.subagentId ? writing : without((k) => k.startsWith(`${event.sessionId}/`));
    case "session.deleted":
      return without((k) => k.startsWith(`${event.sessionId}/`));
    default:
      return writing;
  }
}

/** The replies still being written once `detail` is shown: of its session, the ones it says are. */
export function streamingAfter(writing: ReadonlySet<string>, detail: SessionDetail): ReadonlySet<string> {
  const others = [...writing].filter((k) => !k.startsWith(`${detail.id}/`));
  const open = [detail, ...detail.subagents].flatMap((d) => d.sections.filter((s) => s.streaming).map((s) => `${detail.id}/${s.id}`));
  return new Set([...others, ...open]);
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

function updateSubagent(
  session: SessionDetail,
  subagentId: string,
  updater: (sub: SubagentDetail) => SubagentDetail,
): SessionDetail {
  const idx = session.subagents.findIndex((s) => s.id === subagentId);
  if (idx === -1) return session;
  const nextSubs = session.subagents.slice();
  nextSubs[idx] = updater(nextSubs[idx]);
  return { ...session, subagents: nextSubs };
}

function upsertSessionSummary(list: SessionSummary[], summary: SessionSummary): SessionSummary[] {
  const idx = list.findIndex((s) => s.id === summary.id);
  const next = idx === -1 ? [summary, ...list] : list.map((s, i) => (i === idx ? summary : s));
  return next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function upsertScheduleState(list: ScheduleState[], incoming: ScheduleState): ScheduleState[] {
  const key = incoming.subagentId ?? "";
  const filtered = list.filter((s) => (s.subagentId ?? "") !== key);
  if (incoming.items.length === 0 && !incoming.paused) {
    return filtered;
  }
  return [...filtered, incoming];
}

export function applyDaemonEvent(state: SessionViewPatch, event: DaemonEvent): SessionViewPatch {
  switch (event.type) {
    case "session.updated": {
      const sessions = upsertSessionSummary(state.sessions, event.session);
      const session =
        state.session && state.session.id === event.session.id
          ? // `pendingCwd`, `cwdAuto` and `adapters` leave the summary when they stop applying: a spread alone would keep the old ones.
            { ...state.session, ...event.session, pendingCwd: event.session.pendingCwd, cwdAuto: event.session.cwdAuto, approvalMode: event.session.approvalMode, sandboxed: event.session.sandboxed, adapters: event.session.adapters }
          : state.session;
      return { ...state, sessions, session };
    }

    case "session.deleted": {
      const id = event.sessionId;
      const strip = <T,>(rec: Record<string, T>): Record<string, T> => {
        const out: Record<string, T> = {};
        for (const [k, v] of Object.entries(rec)) if (k !== id && !k.startsWith(`${id}:`)) out[k] = v;
        return out;
      };
      return {
        ...state,
        sessions: state.sessions.filter((s) => s.id !== id),
        session: state.session?.id === id ? null : state.session,
        permissions: state.permissions.filter((p) => p.sessionId !== id),
        thinkingByKey: strip(state.thinkingByKey),
      };
    }

    case "user.message": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const msg: UserMessage = event.message;
      const session = event.subagentId
        ? updateSubagent(state.session, event.subagentId, (sub) => ({
            ...sub,
            messages: upsertById(sub.messages, msg),
          }))
        : { ...state.session, messages: upsertById(state.session.messages, msg) };
      return { ...state, session };
    }

    case "message.updated": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const updateMessages = (msgs: UserMessage[]) => {
        if (!event.message) {
          return msgs.filter((m) => m.id !== event.messageId);
        }
        return upsertById(msgs, event.message);
      };
      const session = event.subagentId
        ? updateSubagent(state.session, event.subagentId, (sub) => ({
            ...sub,
            messages: updateMessages(sub.messages),
          }))
        : { ...state.session, messages: updateMessages(state.session.messages) };
      return { ...state, session };
    }

    case "turn.started": {
      const key = turnKey(event.sessionId, event.subagentId);
      const thinkingByKey = {
        ...state.thinkingByKey,
        [key]: { turnId: event.turnId, agent: event.agent, text: "" },
      };
      let session = state.session;
      if (session && session.id === event.sessionId && !event.subagentId) {
        session = { ...session, activeTurn: true };
      }
      return { ...state, session, thinkingByKey };
    }

    case "thinking.delta": {
      const key = turnKey(event.sessionId, event.subagentId);
      const prev = state.thinkingByKey[key];
      const nextText = (prev?.turnId === event.turnId && !prev.stale ? prev.text : "") + event.delta;
      return {
        ...state,
        thinkingByKey: {
          ...state.thinkingByKey,
          [key]: { turnId: event.turnId, agent: prev?.agent, text: nextText },
        },
      };
    }

    case "turn.finished": {
      const key = turnKey(event.sessionId, event.subagentId);
      const thinkingByKey = { ...state.thinkingByKey };
      delete thinkingByKey[key];
      let session = state.session;
      if (session && session.id === event.sessionId) {
        const turnInfo = {
          id: event.turnId,
          startedAt: event.startedAt ?? new Date().toISOString(),
          finishedAt: event.finishedAt ?? new Date().toISOString(),
          durationMs: event.durationMs,
          tokensUsed: event.tokensUsed,
          usagePercent: event.usagePercent,
          usageLabel: event.usageLabel,
          error: event.error,
          subagentId: event.subagentId,
          model: event.model,
          perf: event.perf,
        };
        if (event.subagentId) {
          session = updateSubagent(session, event.subagentId, (sub) => ({
            ...sub,
            turns: upsertById(sub.turns, turnInfo),
          }));
        } else {
          session = {
            ...session,
            activeTurn: false,
            turns: upsertById(session.turns, turnInfo),
          };
        }
      }
      return { ...state, session, thinkingByKey };
    }

    case "section.delta": {
      const thinkingByKey = settleThinking(state.thinkingByKey, turnKey(event.sessionId, event.subagentId), "stale");
      if (!state.session || state.session.id !== event.sessionId) return thinkingByKey === state.thinkingByKey ? state : { ...state, thinkingByKey };
      const now = new Date().toISOString();
      // The daemon's clock, so the reply sits among the turn's tools (stamped by it) where it began.
      const began = event.createdAt ?? now;
      const applyDelta = (sections: ChatSection[]): ChatSection[] => {
        const idx = sections.findIndex((s) => s.id === event.sectionId);
        if (idx === -1) {
          return [
            ...sections,
            {
              id: event.sectionId,
              path: event.displayPath,
              displayPath: event.displayPath,
              content: event.delta,
              pinned: false,
              // A streaming reply names its author like a landed one.
              ...(event.author ? { agentId: event.author.agent, author: event.author } : {}),
              subagentId: event.subagentId,
              createdAt: began,
              updatedAt: now,
            },
          ];
        }
        const next = sections.slice();
        next[idx] = {
          ...next[idx],
          content: next[idx].content + event.delta,
          updatedAt: now,
        };
        return next;
      };

      const session = event.subagentId
        ? updateSubagent(state.session, event.subagentId, (sub) => ({
            ...sub,
            sections: applyDelta(sub.sections),
          }))
        : { ...state.session, sections: applyDelta(state.session.sections) };
      return { ...state, session, thinkingByKey };
    }

    case "section.updated": {
      const sec = event.section;
      const thinkingByKey = settleThinking(state.thinkingByKey, turnKey(event.sessionId, sec.subagentId), "clear");
      if (!state.session || state.session.id !== event.sessionId) return thinkingByKey === state.thinkingByKey ? state : { ...state, thinkingByKey };
      const session = sec.subagentId
        ? updateSubagent(state.session, sec.subagentId, (sub) => ({
            ...sub,
            sections: upsertById(sub.sections, sec),
          }))
        : { ...state.session, sections: upsertById(state.session.sections, sec) };
      return { ...state, session, thinkingByKey };
    }

    case "section.dropped": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const drop = (sections: ChatSection[]) => sections.filter((s) => s.id !== event.sectionId);
      const session = event.subagentId
        ? updateSubagent(state.session, event.subagentId, (sub) => ({ ...sub, sections: drop(sub.sections) }))
        : { ...state.session, sections: drop(state.session.sections) };
      return { ...state, session };
    }

    case "section.pinned": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const sections = state.session.sections.map((s) =>
        s.path === event.sectionPath || s.displayPath === event.sectionPath
          ? { ...s, pinned: event.pinned }
          : s,
      );
      return { ...state, session: { ...state.session, sections } };
    }

    case "tool.started":
    case "tool.finished": {
      // A tool that starts (not one nested in another) ends the reasoning before it.
      const thinkingByKey =
        event.type === "tool.started" && !event.tool.parentToolId
          ? settleThinking(state.thinkingByKey, turnKey(event.sessionId, event.subagentId), "clear")
          : state.thinkingByKey;
      if (!state.session || state.session.id !== event.sessionId) return thinkingByKey === state.thinkingByKey ? state : { ...state, thinkingByKey };
      const tool: ToolRunInfo = event.tool;
      const session = event.subagentId
        ? updateSubagent(state.session, event.subagentId, (sub) => ({
            ...sub,
            tools: upsertById(sub.tools, tool),
          }))
        : { ...state.session, tools: upsertById(state.session.tools, tool) };
      return { ...state, session, thinkingByKey };
    }

    case "tool.backgrounded": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const markBg = (tools: ToolRunInfo[]) =>
        tools.map((t) =>
          t.id === event.toolId ? { ...t, status: "backgrounded" as const, logPath: event.logPath } : t,
        );
      const session = event.subagentId
        ? updateSubagent(state.session, event.subagentId, (sub) => ({
            ...sub,
            tools: markBg(sub.tools),
          }))
        : { ...state.session, tools: markBg(state.session.tools) };
      return { ...state, session };
    }

    case "tool.output": {
      const prev = state.toolOutputs[event.toolId] ?? "";
      // Keep tail to avoid unbounded memory growth on long outputs
      const combined = prev + event.chunk;
      const capped = combined.length > 16_000 ? combined.slice(-16_000) : combined;
      return {
        ...state,
        toolOutputs: { ...state.toolOutputs, [event.toolId]: capped },
      };
    }

    case "subagent.spawned": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const existing = state.session.subagents.find((s) => s.id === event.subagentId);
      if (existing) return state;
      const sub: SubagentDetail = {
        id: event.subagentId,
        sessionId: event.sessionId,
        parentSubagentId: event.parentSubagentId,
        title: event.title ?? event.displayName ?? event.model,
        model: event.model,
        displayName: event.displayName,
        effort: event.effort,
        ...(event.vendor ? { vendor: event.vendor } : {}),
        ...(event.agentType ? { agentType: event.agentType } : {}),
        prompt: event.prompt,
        status: "running",
        createdAt: event.createdAt ?? new Date().toISOString(),
        compactions: [],
        messages: [],
        sections: [],
        tools: [],
        turns: [],
      };
      return {
        ...state,
        session: {
          ...state.session,
          subagents: [...state.session.subagents, sub],
        },
      };
    }

    case "subagent.finished": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const status = event.error ? "failed" : event.stopped ? "stopped" : "completed";
      const session = updateSubagent(state.session, event.subagentId, (sub) => ({
        ...sub,
        status,
        finishedAt: new Date().toISOString(),
      }));
      return { ...state, session };
    }

    case "schedule.updated": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const schedules = upsertScheduleState(state.session.schedules ?? [], event.schedule);
      return { ...state, session: { ...state.session, schedules } };
    }

    case "ask.created":
    case "ask.updated":
    case "ask.answered": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const asks = upsertById(state.session.asks ?? [], event.ask);
      return { ...state, session: { ...state.session, asks } };
    }

    case "compaction.finished": {
      // The transcript's divider for it (see Transcript's CompactionBreak).
      if (!state.session || state.session.id !== event.sessionId || !event.compaction) return state;
      const compactions = upsertById(state.session.compactions ?? [], event.compaction);
      return { ...state, session: { ...state.session, compactions } };
    }

    case "context.cleared": {
      // `/clear`: a divider in the main transcript, or the subagent's.
      if (!state.session || state.session.id !== event.sessionId) return state;
      if (event.subagentId) {
        const subagents = state.session.subagents.map((s) =>
          s.id === event.subagentId ? { ...s, compactions: upsertById(s.compactions ?? [], event.compaction) } : s,
        );
        return { ...state, session: { ...state.session, subagents } };
      }
      const compactions = upsertById(state.session.compactions ?? [], event.compaction);
      return { ...state, session: { ...state.session, compactions } };
    }

    case "context.restored": {
      if (!state.session || state.session.id !== event.sessionId) return state;
      const drop = (list: CompactionInfo[] | undefined) => (list ?? []).filter((c) => c.id !== event.clearId);
      if (event.subagentId) {
        const subagents = state.session.subagents.map((s) => (s.id === event.subagentId ? { ...s, compactions: drop(s.compactions) } : s));
        return { ...state, session: { ...state.session, subagents } };
      }
      return { ...state, session: { ...state.session, compactions: drop(state.session.compactions) } };
    }

    case "permission.requested": {
      const exists = state.permissions.some((p) => p.requestId === event.request.requestId);
      const permissions = exists ? state.permissions : [...state.permissions, event.request];
      return { ...state, permissions };
    }

    case "permission.resolved": {
      const permissions = state.permissions.filter((p) => p.requestId !== event.requestId);
      return { ...state, permissions };
    }

    default:
      return state;
  }
}
