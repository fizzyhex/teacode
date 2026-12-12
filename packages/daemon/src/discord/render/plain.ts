// Components V2 only when a message needs it. A message that is just text (any
// markdown Discord renders in `content`: prose, code blocks, lists, quotes,
// headings, `-#` lines, the mono-block tables) with, at most, attached files and
// rows of buttons after it goes as a standard message: `content`, its files as
// plain attachments (Discord plays audio and video there), and action rows.
// Galleries, thumbnails, sections, separators, files or buttons between text,
// or more than 2000 characters keep it V2.
//
// The V2 flag can't come off a message once it's set, so whatever edits a sent
// message has to keep that message's format (`isV2`).

import { ComponentType, type APIMessageTopLevelComponent } from "discord-api-types/v10";
import { IS_COMPONENTS_V2, type ActionRow } from "./components.ts";

/** A standard message's `content` limit. */
export const PLAIN_CHARS = 2000;
/** Action rows a standard message may carry. */
const PLAIN_ROWS = 5;

export interface PlainMessage {
  /** Empty: no text (only buttons). */
  content: string;
  components: ActionRow[];
}

/** The components as a standard message, or null when they need Components V2. */
export function asPlain(components: readonly APIMessageTopLevelComponent[]): PlainMessage | null {
  const texts: string[] = [];
  const rows: ActionRow[] = [];
  let files = 0;
  for (const c of components) {
    if (c.type === ComponentType.TextDisplay) {
      // A standard message shows its text, then its files, then its rows: text after either would move.
      if (rows.length || files) return null;
      texts.push(c.content);
    } else if (c.type === ComponentType.File) {
      // The message's own upload, shown as an attachment (not a spoiler: V2 only).
      if (rows.length || c.spoiler) return null;
      files++;
    } else if (c.type === ComponentType.ActionRow) {
      // Selects and the like stay with the layouts that were built for them.
      if (c.components.some((b) => b.type !== ComponentType.Button)) return null;
      rows.push(c as ActionRow);
    } else return null;
  }
  const content = texts.join("\n");
  if (content.length > PLAIN_CHARS || rows.length > PLAIN_ROWS) return null;
  if (!content.trim() && rows.length === 0 && files === 0) return null;
  return { content, components: rows };
}

/** The message body's format fields: `content` and rows when it can be standard, else V2. `flags`: the others it sets (silent, ephemeral). */
export function messageBody(
  components: readonly APIMessageTopLevelComponent[],
  flags = 0,
): { flags?: number; content?: string; components: APIMessageTopLevelComponent[] } {
  const plain = asPlain(components);
  if (!plain) return { flags: flags | IS_COMPONENTS_V2, components: [...components] };
  return {
    ...(flags ? { flags } : {}),
    ...(plain.content ? { content: plain.content } : {}),
    components: plain.components,
  };
}

/** A sent message's flags say it is Components V2. */
export const isV2 = (flags: number | null | undefined): boolean => ((flags ?? 0) & IS_COMPONENTS_V2) !== 0;
