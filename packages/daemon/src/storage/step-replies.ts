import type { ChatSection, ModelInfo } from "@teacode/protocol";
import type { SessionLogEntry } from "./session-store.ts";

/** The id a log-only reply goes by: its assistant entry's. */
const STEP_REPLY_PREFIX = "reply-";

/**
 * Text a model said in the same step as tool calls ("Let me fix the tests:").
 * Daemons before `sectionId` was kept never wrote it to a section, so it was
 * only in the log, and clients showed it while it streamed, then lost it.
 * Such entries come back here as replies with no file (`path` empty).
 */
export function legacyStepReplies(entries: readonly SessionLogEntry[], subagentId?: string): ChatSection[] {
  const out: ChatSection[] = [];
  for (const e of entries) {
    if (e.type !== "assistant" || e.sectionId || !e.toolCalls?.length) continue;
    const text = e.text.trim();
    if (!text) continue;
    const slash = e.model.indexOf("/");
    const provider = slash > 0 ? e.model.slice(0, slash) : "";
    const model = slash > 0 ? e.model.slice(slash + 1) : e.model;
    out.push({
      id: `${STEP_REPLY_PREFIX}${e.id}`,
      path: "",
      displayPath: "",
      content: text,
      pinned: false,
      agentId: e.agent,
      author: { agent: e.agent, provider, model, label: e.agent },
      ...(subagentId ? { subagentId } : {}),
      createdAt: e.timestamp,
      updatedAt: e.timestamp,
    });
  }
  return out;
}

/** Merges log-only replies into the file-backed ones, in time order. */
export function withStepReplies(sections: ChatSection[], replies: ChatSection[]): ChatSection[] {
  if (replies.length === 0) return sections;
  return [...sections, ...replies].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * Names a log-only reply's author as the model list does; a model this
 * daemon doesn't list is named from its id ("qwen3.5-9b:Q4_K_M").
 */
export function labelStepReplies(
  sections: ChatSection[],
  findModel: (provider: string, id: string) => ModelInfo | undefined,
  nameFromId: (id: string) => string,
): void {
  for (const s of sections) {
    if (s.path || !s.author) continue;
    const label = findModel(s.author.provider, s.author.model)?.displayName ?? nameFromId(s.author.model);
    if (label) s.author = { ...s.author, label };
  }
}

/**
 * Replies a step wrote before its last one: a vendor agent's "Let me look"
 * before its tools, say. A surface that posts only a turn's answer (Discord)
 * leaves them out; the transcript shows them in place.
 */
export function interimReplyIds(entries: readonly SessionLogEntry[]): Set<string> {
  const out = new Set<string>();
  for (const e of entries) {
    if (e.type !== "assistant" || !e.sectionIds || e.sectionIds.length < 2) continue;
    for (const id of e.sectionIds.slice(0, -1)) out.add(id);
  }
  return out;
}
