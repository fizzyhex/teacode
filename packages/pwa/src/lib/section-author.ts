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
