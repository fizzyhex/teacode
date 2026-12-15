// "Apps → Fine Tune" (user, 2026-12-12): someone writes a better version of one
// of teapilot's answers, kept as a DPO preference pair (finetune/) for LoRA
// training: the model's final text is `rejected`, the rewrite `chosen`, and the
// prompt what the model was answering.
//  - On an answer only (any message of it), not a mirrored or pasted copy, not
//    one still being written; for the owner and friends.
//  - A form opens with the model's own final text in it (its first 4000
//    characters when longer, and the form says so).
//  - Saved: the owner's accepted at once, a friend's waits for the owner's
//    review (the Prose lab). The same person again replaces their earlier one.
//  - The answer shows the rewrite under its last message, in small text: one at
//    a time (a newer one takes its place), taken off when the owner drops it.
//    The message as posted is kept (discord.db finetune_shown) to rebuild from,
//    and keeps its format: a standard message's `content` (2000), a Components
//    V2 message's text displays (4000 across them).

import { randomUUID } from "node:crypto";
import {
  ComponentType,
  TextInputStyle,
  type APIMessage,
  type APIMessageApplicationCommandInteractionData,
  type APIMessageTopLevelComponent,
  type APIModalSubmitInteraction,
  type APIModalSubmissionComponent,
} from "discord-api-types/v10";
import type { FineTuneRecord, FineTuneStore } from "../../finetune/store.ts";
import { findTurnAnswer, turnContext, type TurnAnswer } from "../../finetune/context.ts";
import { displayName, type Speaker } from "../access.ts";
import { componentChars, componentCost, LIMITS, textDisplay } from "../render/components.ts";
import { isV2, PLAIN_CHARS } from "../render/plain.ts";
import type { FineTuneOriginal, FineTuneShownRow } from "../store.ts";
import type { CommandHost } from "./host.ts";
import type { Responder, Where } from "./interaction.ts";

export const FINETUNE_PREFIX = "tc:ft:";
/** A Fine Tune form waits this long for its submit (Discord's own interaction lifetime). */
const FORM_TTL_MS = 15 * 60_000;
/** Discord's limit on a text input's value. */
const MAX_INPUT = 4000;

const NOT_AN_ANSWER = "-# only teapilot's answers can be fine-tuned.";
const REFUSALS: Record<Exclude<TurnAnswer["kind"], "ok">, string> = {
  running: "-# that answer is still being written. try again once it's done.",
  missing: "-# that answer is gone.",
  "no-text": "-# that answer has no text of its own to rewrite.",
};

interface Form {
  userId: string;
  sessionId: string;
  turnId: string;
  /** What the form opened with. */
  prefill: string;
  expires: number;
}

export interface FineTuneDeps {
  host: CommandHost;
  /** `<home>/finetune.db` (null: not set up, e.g. a test without it). */
  store: () => FineTuneStore | null;
  now?: () => number;
  /** When the daemon started (tests). */
  daemonStartedAt?: number;
}

const lf = (s: string) => s.replace(/\r\n?/g, "\n");

/**
 * The rewrite as small text: every line its own `-#` line, the first with `⤷`.
 * Cut to `max` characters with "…"; null when nothing fits.
 */
export function rewriteBlock(text: string, max: number): string | null {
  const lines = lf(text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const block = lines.map((l, i) => `-# ${i === 0 ? "⤷ " : ""}${l}`).join("\n");
  if (block.length <= max) return block;
  const head = block
    .slice(0, Math.max(0, max - 1))
    .replace(/\n(-#\s*(⤷\s*)?)?$/, "")
    .trimEnd();
  return /^-# ⤷ \S/.test(head) ? `${head}…` : null;
}

/** A media item's URL back to `attachment://<name>` when it is one of the message's own uploads. */
function sanitizeComponents(components: readonly unknown[], attachments: APIMessage["attachments"]): unknown[] {
  const bare = (u: string) => u.split("?")[0];
  const byUrl = new Map(attachments.map((a) => [bare(a.url), a.filename]));
  const byId = new Map(attachments.map((a) => [a.id, a.filename]));
  const media = (m: unknown): { url: string } | unknown => {
    if (!m || typeof m !== "object") return m;
    const o = m as { url?: string; attachment_id?: string };
    const name = (o.attachment_id && byId.get(o.attachment_id)) || (o.url && byUrl.get(bare(o.url)));
    return { url: name ? `attachment://${name}` : (o.url ?? "") };
  };
  const walk = (c: unknown): unknown => {
    if (Array.isArray(c)) return c.map(walk);
    if (!c || typeof c !== "object") return c;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(c as Record<string, unknown>)) {
      if (k === "media" || k === "file") out[k] = media(v);
      else out[k] = walk(v);
    }
    // A file component's name and size are Discord's to say.
    if (out.type === ComponentType.File) {
      delete out.name;
      delete out.size;
    }
    return out;
  };
  return components.map(walk);
}

/** A posted message's own body, from Discord's copy. */
export function originalOf(msg: APIMessage): FineTuneOriginal {
  if (!isV2(msg.flags)) return { v2: false, content: msg.content ?? "" };
  return {
    v2: true,
    components: sanitizeComponents(msg.components ?? [], msg.attachments ?? []),
    attachmentIds: (msg.attachments ?? []).map((a) => a.id),
  };
}

/** The edit that puts the message back as it was posted. */
function restoreBody(o: FineTuneOriginal): Record<string, unknown> {
  return o.v2
    ? { components: o.components, attachments: o.attachmentIds.map((id) => ({ id })), allowed_mentions: { parse: [] } }
    : { content: o.content, allowed_mentions: { parse: [] } };
}

/** The edit that shows `rewrite` under the message as posted; null when no room is left. */
export function withRewrite(o: FineTuneOriginal, rewrite: string): Record<string, unknown> | null {
  if (!o.v2) {
    const sep = o.content ? 1 : 0;
    const block = rewriteBlock(rewrite, PLAIN_CHARS - o.content.length - sep);
    return block ? { content: o.content ? `${o.content}\n${block}` : block, allowed_mentions: { parse: [] } } : null;
  }
  const cs = o.components as APIMessageTopLevelComponent[];
  const used = cs.reduce((n, c) => n + componentChars(c), 0);
  const cost = cs.reduce((n, c) => n + componentCost(c), 0);
  if (cost + 1 > LIMITS.components) return null;
  const block = rewriteBlock(rewrite, LIMITS.text - used);
  if (!block) return null;
  return { components: [...cs, textDisplay(block)], attachments: o.attachmentIds.map((id) => ({ id })), allowed_mentions: { parse: [] } };
}

function formText(components: readonly APIModalSubmissionComponent[]): string | undefined {
  for (const c of components) {
    const inner = c.type === ComponentType.Label ? [c.component] : c.type === ComponentType.ActionRow ? c.components : [];
    for (const x of inner as { custom_id?: string; value?: unknown }[]) if (x.custom_id === "text" && typeof x.value === "string") return x.value;
  }
  return undefined;
}

export class FineTuneCommands {
  private readonly forms = new Map<string, Form>();

  constructor(private readonly deps: FineTuneDeps) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  handles(customId: string): boolean {
    return customId.startsWith(FINETUNE_PREFIX);
  }

  /** "Fine Tune" on a message: a form with the answer's final text in it. */
  async open(data: APIMessageApplicationCommandInteractionData, where: Where, r: Responder): Promise<void> {
    const { host } = this.deps;
    if (!this.deps.store()) return void (await r.note("-# fine tune isn't set up on this daemon."));
    const row = host.store.message(data.target_id);
    if (!row || row.role !== "answer" || !row.turnId) return void (await r.note(NOT_AN_ANSWER));
    const answer = await findTurnAnswer(host.engine, row.sessionId, row.turnId);
    if (answer.kind !== "ok") return void (await r.note(REFUSALS[answer.kind]));

    const now = this.now;
    for (const [k, f] of this.forms) if (f.expires < now) this.forms.delete(k);
    const nonce = randomUUID().replace(/-/g, "").slice(0, 16);
    const text = lf(answer.text).trim();
    const long = text.length > MAX_INPUT;
    const prefill = long ? text.slice(0, MAX_INPUT) : text;
    this.forms.set(nonce, { userId: where.user.id, sessionId: row.sessionId, turnId: row.turnId, prefill, expires: now + FORM_TTL_MS });
    await r.modal({
      custom_id: `${FINETUNE_PREFIX}${nonce}`,
      title: "Fine Tune",
      components: [
        {
          type: ComponentType.Label,
          label: long ? "A better answer (its start is below)" : "A better answer",
          description: long
            ? `The answer is longer than ${MAX_INPUT} characters: this holds its first ${MAX_INPUT}.`
            : "Rewrite it the way teapilot should have answered.",
          component: {
            type: ComponentType.TextInput,
            custom_id: "text",
            style: TextInputStyle.Paragraph,
            required: true,
            max_length: MAX_INPUT,
            value: prefill,
          },
        },
      ],
    });
  }

  /** The form's submit: save the pair, thank them, and show the rewrite under the answer. */
  async submit(i: APIModalSubmitInteraction, where: Where, speaker: Speaker, r: Responder): Promise<void> {
    const { host } = this.deps;
    const nonce = i.data.custom_id.slice(FINETUNE_PREFIX.length);
    const form = this.forms.get(nonce);
    if (!form || form.expires < this.now || form.userId !== where.user.id) {
      return void (await r.note("-# that form expired. try Fine Tune again."));
    }
    const store = this.deps.store();
    if (!store) return void (await r.note("-# fine tune isn't set up on this daemon."));
    const text = lf(formText(i.data.components) ?? "").trim();
    if (!text || text === form.prefill) return void (await r.note("-# nothing changed."));
    const answer = await findTurnAnswer(host.engine, form.sessionId, form.turnId);
    if (answer.kind !== "ok") return void (await r.note(REFUSALS[answer.kind]));
    if (text === lf(answer.text).trim()) return void (await r.note("-# nothing changed."));
    this.forms.delete(nonce);

    const ctx = await turnContext(host.engine, form.sessionId, answer, { daemonStartedAt: this.deps.daemonStartedAt });
    const messages = host.store.answerMessages(form.sessionId, form.turnId);
    const model = host.engine.registry.findModel(ctx.provider, ctx.modelId);
    const mention = host.store.defaultMention(form.sessionId);
    const effort = model?.supportsReasoning ? (mention?.reasoning ?? model.defaultReasoning ?? null) : null;
    const { record } = store.add({
      sessionId: form.sessionId,
      turnId: form.turnId,
      sectionId: answer.sectionId,
      model: answer.model,
      provider: ctx.provider,
      modelId: ctx.modelId,
      transport: ctx.transport,
      effort,
      messageIds: messages.map((m) => m.messageId),
      channelId: messages.at(-1)?.channelId ?? where.channelId,
      guildId: where.guildId,
      editor: { discordId: where.user.id, name: displayName(where.user, where.member), level: speaker.level },
      context: ctx.context,
      contextNotes: ctx.notes,
      prompt: ctx.prompt,
      tools: ctx.tools,
      rejected: answer.text,
      thinking: answer.thinking,
      chosen: text,
    });
    await r.note("-# thanks! saved.");
    // Where the bot isn't, it can't touch the answer's message.
    if (where.botAbsent) return;
    await this.show(form.sessionId, form.turnId, record).catch((err: unknown) =>
      host.log(`discord: fine tune: showing the rewrite failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  /**
   * Show `rec`'s rewrite under the answer's last message, in place of any other;
   * null: take the shown one off (the message as it was posted).
   */
  async show(sessionId: string, turnId: string, rec: FineTuneRecord | null): Promise<void> {
    const { host } = this.deps;
    let shown: FineTuneShownRow | null = host.store.fineTuneShown(sessionId, turnId);
    if (!rec) {
      if (!shown?.recordId) return;
      await host.rest.edit(shown.channelId, shown.messageId, restoreBody(shown.original));
      host.store.setFineTuneShown({ ...shown, recordId: null });
      return;
    }
    if (!shown) {
      const last = host.store.answerMessages(sessionId, turnId).at(-1);
      if (!last) return;
      const msg = await host.rest.message(last.channelId, last.messageId);
      shown = { sessionId, turnId, channelId: last.channelId, messageId: last.messageId, original: originalOf(msg), recordId: null };
      host.store.setFineTuneShown(shown);
    }
    const body = withRewrite(shown.original, rec.chosen);
    if (!body) return;
    await host.rest.edit(shown.channelId, shown.messageId, body);
    host.store.setFineTuneShown({ ...shown, recordId: rec.id });
  }

  /** After the owner's review: a dropped rewrite comes off its answer, an edited one shows as edited. */
  async reviewed(rec: FineTuneRecord): Promise<void> {
    const shown = this.deps.host.store.fineTuneShown(rec.sessionId, rec.turnId);
    if (shown?.recordId !== rec.id) return;
    await this.show(rec.sessionId, rec.turnId, rec.status === "dropped" ? null : rec);
  }
}
