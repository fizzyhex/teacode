// A pair as the review list (Prose lab) shows it: the end of its context, not
// the whole prompt (the system prompt alone is several thousand characters).

import type { FineTuneMessage, FineTunePairInfo } from "@teacode/protocol";
import type { FineTuneRecord } from "./store.ts";

/** Messages of the context the review shows. */
const TAIL_MESSAGES = 6;
/** Longest text one of them keeps. */
const TAIL_CHARS = 1_500;

const clip = (s: string): string => (s.length > TAIL_CHARS ? `${s.slice(0, TAIL_CHARS - 1)}…` : s);

function shortened(m: FineTuneMessage): FineTuneMessage {
  if (m.role === "assistant") {
    const { thinking: _thinking, ...rest } = m;
    return { ...rest, ...(rest.content !== undefined ? { content: clip(rest.content) } : {}) };
  }
  return { ...m, content: clip(m.content) };
}

export function pairInfo(rec: FineTuneRecord): FineTunePairInfo {
  return {
    id: rec.id,
    status: rec.status,
    sessionId: rec.sessionId,
    turnId: rec.turnId,
    model: rec.model,
    effort: rec.effort,
    editor: rec.editor,
    context: rec.context,
    contextNotes: rec.contextNotes,
    tail: rec.prompt.filter((m) => m.role !== "system").slice(-TAIL_MESSAGES).map(shortened),
    promptMessages: rec.prompt.length,
    rejected: rec.rejected,
    chosen: rec.chosen,
    ...(rec.submitted !== rec.chosen ? { submitted: rec.submitted } : {}),
    hasThinking: Boolean(rec.thinking),
    replaces: rec.replaces,
    replacedBy: rec.replacedBy,
    createdAt: rec.createdAt,
    reviewedAt: rec.reviewedAt,
  };
}
