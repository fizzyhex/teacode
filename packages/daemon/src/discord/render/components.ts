// Builders for the raw Components V2 JSON the renderer emits, plus Discord's limits.

import {
  ButtonStyle,
  ComponentType,
  SeparatorSpacingSize,
  type APIActionRowComponent,
  type APIButtonComponent,
  type APIComponentInMessageActionRow,
  type APIMediaGalleryComponent,
  type APIMessageTopLevelComponent,
  type APISectionComponent,
  type APISeparatorComponent,
  type APITextDisplayComponent,
} from "discord-api-types/v10";

/** Message flags the adapter sets (the renderer itself sets none). */
export const IS_COMPONENTS_V2 = 1 << 15;
export const SUPPRESS_NOTIFICATIONS = 1 << 12;

export const LIMITS = {
  /** Components per V2 message, counting nested ones. */
  components: 40,
  /** Characters across all text displays of one message. */
  text: 4000,
  rowButtons: 5,
  buttonLabel: 80,
  galleryItems: 10,
} as const;

export type ActionRow = APIActionRowComponent<APIComponentInMessageActionRow>;

/**
 * Discord's Collapsible (Components V2, IS_COMPONENTS_V2 only). discord-api-types
 * 0.38.62 doesn't have it yet. Reference: "Collapsible" in
 * https://github.com/discord/discord-api-docs/blob/main/developers/components/reference.mdx
 * (added by discord-api-docs PR #8780, 2026-12-17): type 24, `items` (1 to 10),
 * each `{ label (1-100, plain text), description?, expanded? (default false),
 * components }`; an item holds action rows, sections, text displays, media
 * galleries, files and separators. The Collapsible and the components in its
 * items count toward the 40-component limit (the items don't), and their text
 * displays toward the 4000 characters. Top level or in a Container, never in
 * another Collapsible; expanding it is the viewer's own and sends nothing.
 */
export const COLLAPSIBLE = 24;
export const COLLAPSIBLE_LABEL_CHARS = 100;

export interface CollapsibleItem {
  label: string;
  description?: string;
  expanded?: boolean;
  components: APIMessageTopLevelComponent[];
}

export interface APICollapsibleComponent {
  type: typeof COLLAPSIBLE;
  id?: number;
  items: CollapsibleItem[];
}

/** A Collapsible of one item, collapsed. Typed as a top-level component for the message unions it goes in. */
export const collapsible = (label: string, components: APIMessageTopLevelComponent[]): APIMessageTopLevelComponent =>
  ({
    type: COLLAPSIBLE,
    items: [{ label: label.slice(0, COLLAPSIBLE_LABEL_CHARS), components }],
  }) satisfies APICollapsibleComponent as unknown as APIMessageTopLevelComponent;

const asCollapsible = (c: APIMessageTopLevelComponent): APICollapsibleComponent | null =>
  (c.type as number) === COLLAPSIBLE ? (c as unknown as APICollapsibleComponent) : null;

export const textDisplay = (content: string): APITextDisplayComponent => ({ type: ComponentType.TextDisplay, content });

export const separator = (): APISeparatorComponent => ({
  type: ComponentType.Separator,
  divider: true,
  spacing: SeparatorSpacingSize.Small,
});

export const actionRow = (buttons: APIButtonComponent[]): ActionRow => ({
  type: ComponentType.ActionRow,
  components: buttons,
});

export const gallery = (items: { url: string; description?: string }[]): APIMediaGalleryComponent => ({
  type: ComponentType.MediaGallery,
  items: items.map((i) => ({ media: { url: i.url }, ...(i.description ? { description: i.description } : {}) })),
});

export const thumbnailSection = (text: string, url: string, description?: string): APISectionComponent => ({
  type: ComponentType.Section,
  components: [textDisplay(text)],
  accessory: { type: ComponentType.Thumbnail, media: { url }, ...(description ? { description } : {}) },
});

/** Clips a button label to Discord's limit (never empty). */
export function clipLabel(label: string): string {
  const t = label.replace(/\s+/g, " ").trim() || "Open";
  return t.length <= LIMITS.buttonLabel ? t : `${t.slice(0, LIMITS.buttonLabel - 1)}…`;
}

export const linkButton = (label: string, url: string): APIButtonComponent => ({
  type: ComponentType.Button,
  style: ButtonStyle.Link,
  label: clipLabel(label),
  url,
});

export const actionButton = (label: string, customId: string): APIButtonComponent => ({
  type: ComponentType.Button,
  style: ButtonStyle.Secondary,
  label: clipLabel(label),
  custom_id: customId,
});

/** The cost of a top-level component in the 40-component budget (itself plus everything nested). */
export function componentCost(c: APIMessageTopLevelComponent): number {
  const folded = asCollapsible(c);
  if (folded) return 1 + folded.items.reduce((n, i) => n + i.components.reduce((m, x) => m + componentCost(x), 0), 0);
  switch (c.type) {
    case ComponentType.ActionRow:
      return 1 + c.components.length;
    case ComponentType.Section:
      return 2 + c.components.length;
    case ComponentType.MediaGallery:
      return 1 + c.items.length;
    default:
      return 1;
  }
}

/** Characters a top-level component spends from the 4000-character text budget. */
export function componentChars(c: APIMessageTopLevelComponent): number {
  const folded = asCollapsible(c);
  if (folded) return folded.items.reduce((n, i) => n + i.components.reduce((m, x) => m + componentChars(x), 0), 0);
  if (c.type === ComponentType.TextDisplay) return c.content.length;
  if (c.type === ComponentType.Section) return c.components.reduce((n, t) => n + t.content.length, 0);
  return 0;
}

/** `<:name:123>` / `<a:name:123>` as a button/select emoji object. */
export function parseEmoji(s: string | undefined): { id: string; name: string; animated?: boolean } | undefined {
  const m = s ? /^<(a?):(\w+):(\d+)>$/.exec(s) : null;
  return m ? { id: m[3]!, name: m[2]!, ...(m[1] ? { animated: true } : {}) } : undefined;
}
