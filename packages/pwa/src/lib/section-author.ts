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

/**
 * Replies that follow one by the same author with nothing shown between
 * them: they leave out the byline the first already gave. `units` are the
 * transcript's rows in order; a closed fold shows nothing, so it is no break.
 */
export function continuingReplies(units: readonly TranscriptUnit[]): Set<string> {
  const out = new Set<string>();
  let prev: ChatSection | null = null;
  for (const unit of units) {
    if (unit.kind === "folded") {
      if (unit.open) prev = null;
      continue;
    }
    if (unit.item.kind !== "section") {
      prev = null;
      continue;
    }
    const section = unit.item.data as ChatSection;
    if (prev && sameAuthor(prev, section) && !section.pinned) out.add(section.id);
    prev = section;
  }
  return out;
}
