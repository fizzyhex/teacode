import { modelLabel, scanHandles, fallbackHandleLabel, type Mention, type ModelInfo } from "@teacode/protocol";

/**
 * A message's handles read three ways: model handles
 * (`@model:"claude-code/opus"`) and subagent instance handles
 * (`@agent:"sub-a1b2c3"`, see packages/protocol/src/mentions.ts).
 */
export interface ExpandedHandles {
  /**
   * Each model handle as `@<agentAlias>`: the legacy form the routing code
   * reads (leading mentions answer, later ones are only named). Instance
   * handles read as their label without the `@`, so routing never takes them
   * for an agent alias.
   */
  routing: string;
  /** Each handle as `@<label>` (nickname or display name, `Subagent #1`): what people and agents read. */
  labelText: string;
  /**
   * What the agent reads: labelText without the addressee in front (as
   * legacy `@Agent text` loses its `@Agent`).
   */
  agentText: string;
  /** One per model handle, in text order: the exact model (and reasoning) it names. */
  mentions: Mention[];
  /** One per instance handle, in text order. */
  instances: { subagentId: string; label: string }[];
  /** Whether any handle was found. */
  any: boolean;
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
  const tokens = scanHandles(text);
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

/**
 * Rewrites `text`'s handles; `find` looks a model up by provider and id,
 * `instanceLabel` names a subagent (`Subagent #1`).
 */
export function expandModelHandles(
  text: string,
  find: (provider: string, id: string) => ModelInfo | undefined,
  instanceLabel: (subagentId: string) => string = () => "Subagent",
): ExpandedHandles {
  const tokens = scanHandles(text);
  if (tokens.length === 0) {
    return { routing: text, labelText: text, agentText: text, mentions: [], instances: [], any: false };
  }
  let routing = "";
  let labelText = "";
  let at = 0;
  const mentions: Mention[] = [];
  const instances: ExpandedHandles["instances"] = [];
  // Where the first model handle's label ends in labelText, when it opens the message.
  let leadEnd: number | null = null;
  for (const t of tokens) {
    const between = text.slice(at, t.start);
    at = t.end;
    if (t.kind === "agent") {
      const label = instanceLabel(t.subagentId);
      routing += `${between}${label}`;
      labelText += `${between}@${label}`;
      instances.push({ subagentId: t.subagentId, label });
      continue;
    }
    const { provider, model: id, reasoning } = t.handle;
    const model = find(provider, id);
    const alias = routingAlias(model, id);
    routing += `${between}@${alias}`;
    labelText += `${between}@${model ? modelLabel(model) : fallbackHandleLabel(t.handle)}`;
    if (mentions.length === 0 && instances.length === 0 && /^\s*$/.test(text.slice(0, t.start))) leadEnd = labelText.length;
    mentions.push({ agent: alias, provider, model: id, ...(reasoning ? { reasoning } : {}) });
  }
  routing += text.slice(at);
  labelText += text.slice(at);

  let agentText = labelText;
  if (leadEnd !== null) {
    const rest = /^[,:]?\s+([\s\S]+)$/.exec(labelText.slice(leadEnd));
    if (rest) agentText = rest[1]!;
  }
  return { routing, labelText, agentText, mentions, instances, any: true };
}
