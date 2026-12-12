// Packs blocks into messages within Discord's per-message budgets.

import { ComponentType, type APIMessageTopLevelComponent } from "discord-api-types/v10";
import { LIMITS, actionRow, componentChars, componentCost, gallery, separator, textDisplay, thumbnailSection } from "./components.ts";
import type { ActionRow } from "./components.ts";
import { splitText } from "./split.ts";
import type { RenderedMessage } from "./types.ts";

export interface Assets {
  attachments?: { name: string; path: string }[];
  rasterJobs?: RenderedMessage["rasterJobs"];
}

/** A unit of the reply, in source order. */
export type Block = (
  | { t: "text"; text: string }
  | { t: "sep" }
  | { t: "row"; buttons: Parameters<typeof actionRow>[0] }
  | { t: "gallery"; items: { url: string; description?: string }[] }
  | { t: "section"; text: string; url: string; description?: string }
  /** A file attached and shown as one (`attachment://<name>`). */
  | { t: "file"; name: string }
) &
  Assets;

interface Part {
  comp: APIMessageTopLevelComponent;
  assets?: Assets;
}

interface Msg {
  parts: Part[];
  chars: number;
  cost: number;
}

const isText = (c: APIMessageTopLevelComponent | undefined) => c?.type === ComponentType.TextDisplay;

export class Packer {
  readonly msgs: Msg[] = [];

  private get cur(): Msg {
    return this.msgs[this.msgs.length - 1] ?? this.next();
  }

  private next(): Msg {
    const m: Msg = { parts: [], chars: 0, cost: 0 };
    this.msgs.push(m);
    return m;
  }

  add(block: Block): void {
    switch (block.t) {
      case "text":
        for (const piece of splitText(block.text, LIMITS.text)) this.addText(piece);
        return;
      case "sep":
        return this.addComp(separator(), block);
      case "row":
        return this.addComp(actionRow(block.buttons), block);
      case "gallery":
        return this.addComp(gallery(block.items), block);
      case "section":
        return this.addComp(thumbnailSection(block.text.slice(0, LIMITS.text), block.url, block.description), block);
      case "file":
        return this.addComp({ type: ComponentType.File, file: { url: `attachment://${block.name}` } }, block);
    }
  }

  /** Text joins a preceding text display (one component for a run of prose) when it fits. */
  private addText(text: string): void {
    const last = this.cur.parts[this.cur.parts.length - 1];
    if (last && isText(last.comp)) {
      const c = last.comp as { content: string };
      if (this.cur.chars + 2 + text.length <= LIMITS.text) {
        c.content += `\n\n${text}`;
        this.cur.chars += 2 + text.length;
        return;
      }
    }
    this.addComp(textDisplay(text), {});
  }

  private addComp(comp: APIMessageTopLevelComponent, assets: Assets): void {
    const cost = componentCost(comp);
    const chars = componentChars(comp);
    let m = this.cur;
    if (m.parts.length && (m.cost + cost > LIMITS.components || m.chars + chars > LIMITS.text)) m = this.next();
    m.parts.push({ comp, assets });
    m.cost += cost;
    m.chars += chars;
  }
}

/** Appends a closing note to a message, dropping trailing components until it fits. */
export function appendNote(m: Msg, note: string): void {
  const fits = () => m.chars + note.length + (isText(m.parts.at(-1)?.comp) ? 2 : 0) <= LIMITS.text && m.cost + (isText(m.parts.at(-1)?.comp) ? 0 : 1) <= LIMITS.components;
  while (m.parts.length && !fits()) {
    const p = m.parts.pop()!;
    m.cost -= componentCost(p.comp);
    m.chars -= componentChars(p.comp);
  }
  const last = m.parts.at(-1);
  if (last && isText(last.comp)) {
    (last.comp as { content: string }).content += `\n\n${note}`;
    m.chars += 2 + note.length;
  } else {
    m.parts.push({ comp: textDisplay(note) });
    m.cost += 1;
    m.chars += note.length;
  }
}

export function finish(m: Msg): RenderedMessage {
  const attachments = new Map<string, { name: string; path: string }>();
  const jobs = new Map<string, RenderedMessage["rasterJobs"][number]>();
  for (const p of m.parts) {
    for (const a of p.assets?.attachments ?? []) attachments.set(a.name, a);
    for (const j of p.assets?.rasterJobs ?? []) jobs.set(j.name, j);
  }
  return { components: m.parts.map((p) => p.comp), attachments: [...attachments.values()], rasterJobs: [...jobs.values()] };
}

export type { ActionRow };
