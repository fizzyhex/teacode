import { modelLabel, scanModelHandles, fallbackHandleLabel, type Mention, type ModelInfo } from "@teacode/protocol";

/**
 * A message's model handles (`@model:"claude-code/opus"`, see
 * packages/protocol/src/mentions.ts) read three ways.
 */
export interface ExpandedHandles {
  /**
   * Each handle as `@<agentAlias>`: the legacy form the routing code reads
   * (leading mentions answer, later ones are only named).
   */
  routing: string;
  /** Each handle as `@<label>` (nickname or display name): what people and agents read. */
  labelText: string;
  /**
   * What the agent reads: labelText without the addressee in front (as
   * legacy `@Agent text` loses its `@Agent`).
   */
  agentText: string;
  /** One per handle, in text order: the exact model (and reasoning) it names. */
  mentions: Mention[];
}

/** A word the legacy `@Alias` patterns match (`[A-Za-z][A-Za-z0-9._-]*`, or `X Researcher`). */
function routingAlias(model: ModelInfo | undefined, id: string): string {
  const alias = model?.agentAlias ?? "";
  if (/^[A-Za-z][A-Za-z0-9._-]*(?:\s+Researcher)?$/.test(alias)) return alias;
  const word = (alias || id).replace(/[^A-Za-z0-9._-]+/g, "");
  return /^[A-Za-z]/.test(word) ? word : `M${word}`;
}

/** One leading legacy mention (`@Claude`, `@Gemini Researcher #2,`), as the routing code reads them. */
const LEADING_MENTION = /^\s*@[A-Za-z][A-Za-z0-9._-]*(?:\s+Researcher)?(?:\s+#\d+)?[,:]?(?=\s|$)/i;

/**
 * A new session's title from its first message (raw, with its model
 * handles): without the models it starts by addressing, pills and legacy
 * `@Name` alike, so `@Beta 2 hello there` is titled "hello there". Models
 * named later read as their labels. A message that is only mentions keeps them.
 */
export function sessionTitleFrom(
  text: string,
  find: (provider: string, id: string) => ModelInfo | undefined,
  max = 60,
): string {
  const tokens = scanModelHandles(text);
  let at = 0;
  for (;;) {
    const ws = /^\s*/.exec(text.slice(at))![0].length;
    const token = tokens.find((t) => t.start === at + ws);
    if (token) {
      at = token.end + (/^[,:]/.test(text.slice(token.end)) ? 1 : 0);
      continue;
    }
    const legacy = LEADING_MENTION.exec(text.slice(at));
    if (!legacy) break;
    at += legacy[0].length;
  }
  const rest = expandModelHandles(text.slice(at), find).labelText.trim();
  const title = rest || expandModelHandles(text, find).labelText.trim();
  return title.slice(0, max).trim();
}

/** Rewrites `text`'s model handles; `find` looks a model up by provider and id. */
export function expandModelHandles(
  text: string,
  find: (provider: string, id: string) => ModelInfo | undefined,
): ExpandedHandles {
  const tokens = scanModelHandles(text);
  if (tokens.length === 0) return { routing: text, labelText: text, agentText: text, mentions: [] };
  let routing = "";
  let labelText = "";
  let at = 0;
  const mentions: Mention[] = [];
  // Where the first handle's label ends in labelText, when it opens the message.
  let leadEnd: number | null = null;
  for (const t of tokens) {
    const { provider, model: id, reasoning } = t.handle;
    const model = find(provider, id);
    const alias = routingAlias(model, id);
    const between = text.slice(at, t.start);
    routing += `${between}@${alias}`;
    labelText += `${between}@${model ? modelLabel(model) : fallbackHandleLabel(t.handle)}`;
    if (mentions.length === 0 && /^\s*$/.test(text.slice(0, t.start))) leadEnd = labelText.length;
    mentions.push({ agent: alias, provider, model: id, ...(reasoning ? { reasoning } : {}) });
    at = t.end;
  }
  routing += text.slice(at);
  labelText += text.slice(at);

  let agentText = labelText;
  if (leadEnd !== null) {
    const rest = /^[,:]?\s+([\s\S]+)$/.exec(labelText.slice(leadEnd));
    if (rest) agentText = rest[1]!;
  }
  return { routing, labelText, agentText, mentions };
}
