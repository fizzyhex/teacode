import type { ChatSection, ModelInfo, UserMessage } from "./protocol.ts";

/** Who a reply card names: the agent alias, what to show, and the provider for its mark. */
export interface SectionByline {
  agent: string;
  label: string;
  provider?: string;
  effort?: ModelInfo["defaultReasoning"];
  /** Guessed from the user's messages: the section predates stored authorship. */
  guessed: boolean;
}

/**
 * The section's stored author when it has one. Sections from before the
 * daemon stored authors fall back to a guess: the first mention of the
 * latest user message at or before the section.
 */
export function sectionByline(
  section: ChatSection,
  messages: UserMessage[],
  models: ModelInfo[],
): SectionByline | null {
  const a = section.author;
  if (a) {
    return { agent: a.agent, label: a.label, provider: a.provider, effort: a.effort, guessed: false };
  }
  let latest: UserMessage | undefined;
  for (const m of messages) {
    if (m.timestamp > section.createdAt || m.mentions.length === 0) continue;
    if (!latest || m.timestamp >= latest.timestamp) latest = m;
  }
  const mention = latest?.mentions[0];
  if (!mention) return null;
  const model =
    (mention.model &&
      models.find((m) => m.id === mention.model && (!mention.provider || m.provider === mention.provider))) ||
    models.find((m) => m.agentAlias.toLowerCase() === mention.agent.toLowerCase());
  return {
    agent: mention.agent,
    label: model?.displayName ?? mention.agent,
    provider: model?.provider ?? mention.provider,
    effort: model?.supportsReasoning === false ? undefined : mention.reasoning,
    guessed: true,
  };
}

/** Two replies by the same model (or, without stored authors, the same agent), in the same conversation. */
export function sameAuthor(a: ChatSection, b: ChatSection): boolean {
  if (a.subagentId !== b.subagentId) return false;
  if (a.author && b.author) return a.author.provider === b.author.provider && a.author.model === b.author.model;
  return !a.author && !b.author && !!a.agentId && a.agentId === b.agentId;
}

type TranscriptUnit =
  | { kind: "item"; item: { kind: string; data: unknown } }
  | { kind: "folded"; open: boolean };

/** One model's message: its replies and the steps between and after them, in order. */
export interface ReplyGroup<U> {
  kind: "reply";
  /** Stable while it grows: the first reply's row key. */
  key: string;
  members: U[];
  sections: ChatSection[];
}

export type ReplyUnit<U> = ReplyGroup<U> | { kind: "unit"; unit: U };

/**
 * Gathers each run of replies by one model into one message (desktop:
 * crates/teacode-ui/src/app/reply_groups.rs). A reply joins the message above
 * when only that model's own steps sit between them: its tool calls, shown or
 * folded into the turn's line. Those steps sit in the message in order, as do
 * the ones right after its last reply. Anything else (a user message, a turn's
 * line, a handover, an ask, another model or agent) starts a new one. A reply
 * open in its own tab stays in its message, marked there. Display only: every
 * reply stays its own section.
 */
export function groupReplies<U extends TranscriptUnit>(units: readonly U[]): ReplyUnit<U>[] {
  const out: ReplyUnit<U>[] = [];
  let open: ReplyGroup<U> | null = null;
  for (const unit of units) {
    const item = unit.kind === "item" ? unit.item : null;
    if (item?.kind === "section") {
      const section = item.data as ChatSection;
      const last = open?.sections[open.sections.length - 1];
      if (open && last && sameAuthor(last, section)) {
        open.members.push(unit);
        open.sections.push(section);
        continue;
      }
      open = { kind: "reply", key: `s-${section.id}`, members: [unit], sections: [section] };
      out.push(open);
      continue;
    }
    // A fold of the turn's tool calls, or a tool call; a handover is another model's turn.
    const step = !item || (item.kind === "tool" && (item.data as { tool?: string }).tool !== "handover");
    if (open && step) {
      open.members.push(unit);
      continue;
    }
    if (!step) open = null;
    out.push({ kind: "unit", unit });
  }
  return out;
}

/** What Copy on a merged message gives: its replies, a blank line apart. */
export function replyText(sections: readonly ChatSection[]): string {
  if (sections.length === 1) return sections[0]!.content;
  return sections
    .map((s) => s.content.trim())
    .filter(Boolean)
    .join("\n\n");
}
