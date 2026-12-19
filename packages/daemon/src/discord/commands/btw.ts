// `/btw` for Discord: quick one-off side questions that read the session's
// conversation read-only, run a single tool-less model call at low reasoning,
// and stay out of session.jsonl unless explicitly shared publicly.
//
//  - Slash command `/btw <question>`: ephemeral reply with a Follow Up button
//    and a Share dropdown (Share as Collapsible, Share as Button, Copy).
//  - Plain message `/btw …`: silent, no-ping reply in the channel with Follow Up
//    and Copy buttons (already public, still out of context).
//  - Follow Up opens a modal; the refine call sees the original question,
//    current answer and request, and updates the message in place (within
//    Discord's 15-minute interaction token window for ephemeral replies).
//  - Share as Collapsible and Share as Button post publicly and record a short
//    context note in the session; Copy reuses Share → /paste and stays out of
//    context.

import { randomUUID } from "node:crypto";
import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  Routes,
  TextInputStyle,
  type APIApplicationCommandInteraction,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type APIMessageTopLevelComponent,
  type APIModalSubmitInteraction,
  type APIModalSubmissionComponent,
  type APIStringSelectComponent,
} from "discord-api-types/v10";
import type { ModelInfo } from "@teacode/protocol";
import { formatNote } from "../../context/system-prompt.ts";
import { displayName, type Speaker } from "../access.ts";
import { prepareRendered, renderAnswer } from "../answer.ts";
import { buttonEmoji, catalogKey } from "../glyphs.ts";
import {
  actionRow,
  COLLAPSIBLE_LABEL_CHARS,
  collapsible,
  componentChars,
  componentCost,
  IS_COMPONENTS_V2,
  LIMITS,
  SUPPRESS_NOTIFICATIONS,
  textDisplay,
} from "../render/components.ts";
import { escapeText } from "../render/inline.ts";
import { messageBody } from "../render/plain.ts";
import { multipart, type UploadFile } from "../rest.ts";
import type { BtwRow } from "../store.ts";
import { routedSession, type CommandHost, type Place } from "./host.ts";
import type { Responder, Where } from "./interaction.ts";
import { currentModel, inModels } from "./models.ts";
import { VIEW_PREFIX } from "./share.ts";

export const BTW_PREFIX = "tc:btw:";
const FOLLOWUP_PREFIX = "tc:btw:f:";
const MODAL_PREFIX = "tc:btw:m:";
const SHARE_PREFIX = "tc:btw:s:";
const COPY_PREFIX = "tc:btw:c:";

/** Discord interaction tokens allow editing ephemeral messages for 15 minutes. */
export const BTW_TOKEN_TTL_MS = 15 * 60_000;

/** Max chars of the question shown in a public share header. */
const HEADER_QUESTION_CHARS = 180;
/** Max chars of a shared /btw answer included in the session's context note. */
const CONTEXT_NOTE_ANSWER_CHARS = 2_000;
const EXPIRED_NOTE = "-# That /btw reply expired (Discord only allows editing ephemeral messages for 15 minutes). Ask again with `/btw`.";
const COPIED_NOTE = "-# copied! transfer it anywhere with `/paste`.";

const costOf = (cs: readonly APIMessageTopLevelComponent[]) => cs.reduce((n, c) => n + componentCost(c), 0);
const charsOf = (cs: readonly APIMessageTopLevelComponent[]) => cs.reduce((n, c) => n + componentChars(c), 0);
const fits = (cs: readonly APIMessageTopLevelComponent[]) => costOf(cs) <= LIMITS.components && charsOf(cs) <= LIMITS.text;

/** Matches a plain message starting with `/btw` (after leading bot mention is stripped). */
export function parseBtwMessage(text: string): { question: string } | null {
  const m = /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  return { question: (m[1] ?? "").trim() };
}

/** Short context note recorded in session.jsonl when a `/btw` exchange is shared publicly. */
export function sharedBtwNote(userName: string, question: string, answer: string): string {
  const q = question.replace(/\s+/g, " ").trim();
  const a = answer.trim();
  const clipped = a.length > CONTEXT_NOTE_ANSWER_CHARS ? `${a.slice(0, CONTEXT_NOTE_ANSWER_CHARS - 1)}…` : a;
  return formatNote(`${userName} shared a /btw side exchange in the channel.\nQuestion: ${q}\nAnswer: ${clipped}`);
}

function clipText(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : `${single.slice(0, Math.max(0, max - 1))}…`;
}

function modalRequest(components: readonly APIModalSubmissionComponent[]): string {
  for (const c of components) {
    const inner = c.type === ComponentType.Label ? [c.component] : c.type === ComponentType.ActionRow ? c.components : [];
    for (const x of inner as { custom_id?: string; value?: unknown }[]) {
      if (x.custom_id === "request" && typeof x.value === "string") return x.value.trim();
    }
  }
  return "";
}

function isTokenExpiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: number; code?: number; rawError?: { code?: number } };
  const code = e.code ?? e.rawError?.code;
  return e.status === 401 || e.status === 404 || code === 10015 || code === 50027;
}

export interface BtwDeps {
  host: CommandHost;
  now?: () => number;
}

export class BtwCommands {
  constructor(private readonly deps: BtwDeps) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  handles(i: APIInteraction): boolean {
    if (i.type === InteractionType.MessageComponent) return i.data.custom_id.startsWith(BTW_PREFIX);
    if (i.type === InteractionType.ModalSubmit) return i.data.custom_id.startsWith(MODAL_PREFIX);
    return false;
  }

  /** Resolve the model that would answer `speaker` in `sessionId`. */
  private async pickModel(speaker: Speaker, sessionId: string | null): Promise<ModelInfo | null> {
    const { engine, store } = this.deps.host;
    const current = await currentModel(engine, store, sessionId);
    if (speaker.author.kind === "guest") {
      const allowed = this.deps.host.guestModels();
      if (current && inModels(allowed, current.model)) return current.model;
      return allowed[0] ?? null;
    }
    return current?.model ?? null;
  }

  /** Render markdown to one Components V2 body with trailing controls and optional overflow `response.md`. */
  private async buildMessage(
    sessionId: string | null,
    markdown: string,
    controls: APIMessageTopLevelComponent[],
  ): Promise<{ components: APIMessageTopLevelComponent[]; files: UploadFile[] }> {
    const host = this.deps.host;
    const emoji = host.emoji();
    const meta = sessionId ? await host.engine.store.loadMeta(sessionId).catch(() => null) : null;
    const allowRoots = sessionId ? await host.engine.sandboxRoots(sessionId).catch(() => []) : [];
    const rendered = renderAnswer(
      markdown,
      { cwd: meta?.cwd, denyRoots: [...host.denyRoots], ...(allowRoots ? { allowRoots } : {}), emoji: (k) => emoji.get(catalogKey(k)) },
      { maxMessages: 1 },
    );
    const [page] = await prepareRendered(rendered, (m) => host.log(m));
    let body: APIMessageTopLevelComponent[] = [...(page?.components ?? [textDisplay(markdown.slice(0, 3500))])];
    const files: UploadFile[] = [...(page?.files ?? [])];
    let overflowed = Boolean(rendered.overflow);

    // Ensure body + controls fit within Discord's 40-component and 4000-char V2 limits.
    while (body.length > 1 && !fits([...body, ...controls])) {
      body = body.slice(0, -1);
      overflowed = true;
    }
    if (body.length === 1 && !fits([...body, ...controls])) {
      const budget = Math.max(100, LIMITS.text - charsOf(controls) - 10);
      body = [textDisplay(`${markdown.slice(0, budget)}…`)];
      overflowed = true;
    }
    if (overflowed && files.length < 10) {
      const fileComp: APIMessageTopLevelComponent = { type: ComponentType.File, file: { url: "attachment://response.md" } };
      if (fits([...body, fileComp, ...controls])) {
        body.push(fileComp);
        files.push({ name: "response.md", data: new TextEncoder().encode(markdown), contentType: "text/markdown" });
      }
    }
    const shown = JSON.stringify(body);
    const keptFiles = files.filter((f) => shown.includes(`attachment://${f.name}`) || f.name === "response.md");
    return { components: [...body, ...controls], files: keptFiles };
  }

  /** Controls for an ephemeral `/btw` answer (Follow Up button + Share dropdown, unless already shared). */
  private ephemeralControls(btwId: string, shared: boolean): APIMessageTopLevelComponent[] {
    const followUp = actionRow([
      {
        type: ComponentType.Button,
        style: ButtonStyle.Secondary,
        label: "Follow Up",
        custom_id: `${FOLLOWUP_PREFIX}${btwId}`,
      },
    ]);
    if (shared) {
      return [textDisplay("-# Shared to the channel."), followUp];
    }
    const emoji = this.deps.host.emoji();
    const select: APIStringSelectComponent = {
      type: ComponentType.StringSelect,
      custom_id: `${SHARE_PREFIX}${btwId}`,
      placeholder: "Share…",
      options: [
        {
          label: "Share as Collapsible",
          value: "collapsible",
          description: "Posts this response as a column everyone else can expand.",
          emoji: buttonEmoji(emoji, "down"),
        },
        {
          label: "Share as Button",
          value: "button",
          description: "Posts a 'View Response' button that privately expands the response for whoever clicks it.",
          emoji: { name: "👁️" },
        },
        {
          label: "Copy",
          value: "copy",
          description: "Copies this response for use with `/paste`.",
          emoji: { name: "📋" },
        },
      ],
    };
    const selectRow = { type: ComponentType.ActionRow, components: [select] } as unknown as APIMessageTopLevelComponent;
    return [followUp, selectRow];
  }

  /** Controls for a plain-message `/btw …` reply (already public: Follow Up + Copy only). */
  private publicControls(btwId: string): APIMessageTopLevelComponent[] {
    return [
      actionRow([
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: "Follow Up",
          custom_id: `${FOLLOWUP_PREFIX}${btwId}`,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: "Copy",
          emoji: { name: "📋" },
          custom_id: `${COPY_PREFIX}${btwId}`,
        },
      ]),
    ];
  }

  /** `/btw <question>` slash command: ephemeral answer, out of context, non-blocking. */
  async command(i: APIApplicationCommandInteraction, where: Where, speaker: Speaker, r: Responder, question: string): Promise<void> {
    const host = this.deps.host;
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const routed = await routedSession(host, place, speaker, where.user.id, false);
    const sessionId = routed?.sessionId ?? null;
    const model = await this.pickModel(speaker, sessionId);
    if (!model) return void (await r.note("-# No model available."));

    const { text: answer } = await host.engine.askSideQuestion({ sessionId, model, question, surface: "discord" });
    const btwId = randomUUID().replace(/-/g, "").slice(0, 16);
    const row: BtwRow = {
      btwId,
      sessionId,
      channelId: where.channelId,
      guildId: where.guildId,
      userId: where.user.id,
      userName: displayName(where.user, where.member),
      question,
      answer,
      ephemeral: true,
      interactionToken: i.token,
      messageId: null,
      shared: false,
      createdAt: this.now,
    };
    host.store.addBtw(row);

    const { components, files } = await this.buildMessage(sessionId, answer, this.ephemeralControls(btwId, false));
    const msgId = await r.reply(
      { flags: IS_COMPONENTS_V2 | MessageFlags.Ephemeral, components, allowed_mentions: { parse: [] } },
      files,
    );
    if (msgId) host.store.setBtwMessage(btwId, msgId);
  }

  /** Plain message typed `/btw …`: silent, no-ping public reply, out of context, Follow Up + Copy. */
  async fromMessage(opts: {
    channelId: string;
    guildId: string | null;
    messageId: string;
    userId: string;
    userName: string;
    speaker: Speaker;
    sessionId: string | null;
    question: string;
  }): Promise<void> {
    const host = this.deps.host;
    const replySilent = (components: APIMessageTopLevelComponent[], files: UploadFile[] = []) =>
      host.rest.send(
        opts.channelId,
        {
          flags: IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
          components,
          allowed_mentions: { parse: [], replied_user: false },
          message_reference: { message_id: opts.messageId, fail_if_not_exists: false },
        },
        files,
      );

    if (!opts.question) {
      await replySilent([textDisplay("-# Ask a question after `/btw`.")]);
      return;
    }
    const model = await this.pickModel(opts.speaker, opts.sessionId);
    if (!model) {
      await replySilent([textDisplay("-# No model available.")]);
      return;
    }

    let answer: string;
    try {
      answer = (await host.engine.askSideQuestion({ sessionId: opts.sessionId, model, question: opts.question, surface: "discord" })).text;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 200);
      await replySilent([textDisplay(`-# ${msg || "That didn't work."}`)]);
      return;
    }

    const btwId = randomUUID().replace(/-/g, "").slice(0, 16);
    host.store.addBtw({
      btwId,
      sessionId: opts.sessionId,
      channelId: opts.channelId,
      guildId: opts.guildId,
      userId: opts.userId,
      userName: opts.userName,
      question: opts.question,
      answer,
      ephemeral: false,
      interactionToken: null,
      messageId: null,
      shared: false,
      createdAt: this.now,
    });

    const { components, files } = await this.buildMessage(opts.sessionId, answer, this.publicControls(btwId));
    const posted = await replySilent(components, files);
    host.store.setBtwMessage(btwId, posted.id);
  }

  /** Handle button presses (Follow Up, Copy) and Share dropdown selections. */
  async onComponent(i: APIMessageComponentInteraction, where: Where, speaker: Speaker | null, r: Responder): Promise<void> {
    const id = i.data.custom_id;
    if (id.startsWith(COPY_PREFIX)) {
      return this.onCopy(id.slice(COPY_PREFIX.length), where, r);
    }
    if (id.startsWith(FOLLOWUP_PREFIX)) {
      return this.onFollowUpButton(id.slice(FOLLOWUP_PREFIX.length), where, speaker, r);
    }
    if (id.startsWith(SHARE_PREFIX)) {
      const choice = i.data.component_type === ComponentType.StringSelect ? i.data.values[0] : undefined;
      return this.onShareSelect(i, id.slice(SHARE_PREFIX.length), choice, where, r);
    }
  }

  private async onCopy(btwId: string, where: Where, r: Responder): Promise<void> {
    const row = this.deps.host.store.btw(btwId);
    if (!row) return void (await r.note("-# That /btw reply is gone."));
    this.deps.host.store.setClipboard({
      userId: where.user.id,
      messageId: `btw:${row.btwId}`,
      sessionId: row.sessionId ?? "",
      turnId: null,
      sectionIds: [],
      markdown: row.answer,
      createdAt: this.now,
    });
    await r.note(COPIED_NOTE);
  }

  private async onFollowUpButton(btwId: string, where: Where, speaker: Speaker | null, r: Responder): Promise<void> {
    const row = this.deps.host.store.btw(btwId);
    if (!row) return void (await r.note("-# That /btw reply is gone."));
    if (where.user.id !== row.userId) return void (await r.note("-# Only the person who asked can follow up."));
    if (!speaker) return void (await r.note("-# You don't have access to teacode here."));
    if (row.ephemeral && this.now - row.createdAt >= BTW_TOKEN_TTL_MS) {
      return void (await r.note(EXPIRED_NOTE));
    }
    await r.modal({
      custom_id: `${MODAL_PREFIX}${row.btwId}`,
      title: "Follow up on /btw",
      components: [
        {
          type: ComponentType.Label,
          label: "How should it change?",
          component: {
            type: ComponentType.TextInput,
            custom_id: "request",
            style: TextInputStyle.Paragraph,
            required: true,
            max_length: 2000,
            placeholder: "e.g. tighten the wording, give an example…",
          },
        },
      ],
    });
  }

  /** Handle Follow Up modal submit: refine answer and update the message in place. */
  async onModal(i: APIModalSubmitInteraction, where: Where, speaker: Speaker | null, r: Responder): Promise<void> {
    const host = this.deps.host;
    const btwId = i.data.custom_id.slice(MODAL_PREFIX.length);
    const row = host.store.btw(btwId);
    if (!row) return void (await r.note("-# That /btw reply is gone."));
    if (where.user.id !== row.userId) return void (await r.note("-# Only the person who asked can follow up."));
    if (!speaker) return void (await r.note("-# You don't have access to teacode here."));

    const request = modalRequest(i.data.components);
    if (!request) return void (await r.note("-# Write what you'd like changed."));
    if (row.ephemeral && this.now - row.createdAt >= BTW_TOKEN_TTL_MS) {
      return void (await r.note(EXPIRED_NOTE));
    }

    const model = await this.pickModel(speaker, row.sessionId);
    if (!model) return void (await r.note("-# No model available."));

    // Defer the message update so the refine model call has time to finish.
    await host.rest.rest.post(Routes.interactionCallback(i.id, i.token), {
      body: { type: InteractionResponseType.DeferredMessageUpdate },
      auth: false,
    });

    let refined: string;
    try {
      refined = (
        await host.engine.askSideQuestion({
          sessionId: row.sessionId,
          model,
          question: row.question,
          refine: { originalQuestion: row.question, previousAnswer: row.answer, request },
          surface: "discord",
        })
      ).text;
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 200);
      await this.sendEphemeralFollowup(i.token, `-# ${msg || "That didn't work."}`);
      return;
    }

    host.store.updateBtwAnswer(row.btwId, refined);
    const controls = row.ephemeral ? this.ephemeralControls(row.btwId, row.shared) : this.publicControls(row.btwId);
    const { components, files } = await this.buildMessage(row.sessionId, refined, controls);
    const { attachments, raw } = multipart(files);
    const editBody = {
      flags: IS_COMPONENTS_V2,
      components,
      attachments,
      allowed_mentions: { parse: [] },
    };

    try {
      await host.rest.rest.patch(Routes.webhookMessage(host.applicationId, i.token, "@original"), {
        body: editBody,
        auth: false,
        ...(raw.length ? { files: raw } : {}),
      });
    } catch (err) {
      if (row.ephemeral && isTokenExpiredError(err)) {
        await this.sendEphemeralFollowup(i.token, EXPIRED_NOTE);
        return;
      }
      throw err;
    }
  }

  private async onShareSelect(
    i: APIMessageComponentInteraction,
    btwId: string,
    choice: string | undefined,
    where: Where,
    r: Responder,
  ): Promise<void> {
    const host = this.deps.host;
    const row = host.store.btw(btwId);
    if (!row) return void (await r.note("-# That /btw reply is gone."));
    if (where.user.id !== row.userId) return void (await r.note("-# Only the person who asked can share this."));

    if (choice === "copy") {
      return this.onCopy(btwId, where, r);
    }

    if (choice === "collapsible") {
      await this.shareAsCollapsible(row);
    } else if (choice === "button") {
      await this.shareAsButton(row);
    } else {
      return void (await r.note("-# Pick a share option."));
    }

    // Both public share options record a short context note in the session.
    if (row.sessionId) {
      await host.engine.injectNote(row.sessionId, sharedBtwNote(row.userName, row.question, row.answer)).catch(() => {});
    }
    host.store.markBtwShared(row.btwId);

    // Update the ephemeral copy to say it was shared and drop the dropdown.
    const { components, files } = await this.buildMessage(row.sessionId, row.answer, this.ephemeralControls(row.btwId, true));
    const { attachments, raw } = multipart(files);
    try {
      await host.rest.rest.post(Routes.interactionCallback(i.id, i.token), {
        body: {
          type: InteractionResponseType.UpdateMessage,
          data: { flags: IS_COMPONENTS_V2, components, attachments, allowed_mentions: { parse: [] } },
        },
        auth: false,
        ...(raw.length ? { files: raw } : {}),
      });
    } catch (err) {
      if (isTokenExpiredError(err)) {
        await r.note("-# Shared to the channel.").catch(() => {});
        return;
      }
      throw err;
    }
  }

  /** Option 1: post as a Components V2 Collapsible (type 24) to the channel. */
  private async shareAsCollapsible(row: BtwRow): Promise<void> {
    const host = this.deps.host;
    const emoji = host.emoji();
    const label = clipText(`${row.userName} asked /btw: ${row.question}`, COLLAPSIBLE_LABEL_CHARS);
    const meta = row.sessionId ? await host.engine.store.loadMeta(row.sessionId).catch(() => null) : null;
    const allowRoots = row.sessionId ? await host.engine.sandboxRoots(row.sessionId).catch(() => []) : [];
    const rendered = renderAnswer(
      row.answer,
      { cwd: meta?.cwd, denyRoots: [...host.denyRoots], ...(allowRoots ? { allowRoots } : {}), emoji: (k) => emoji.get(catalogKey(k)) },
      { maxMessages: 1 },
    );
    const [page] = await prepareRendered(rendered, (m) => host.log(m));
    let children: APIMessageTopLevelComponent[] = [...(page?.components ?? [textDisplay(row.answer.slice(0, 3500))])];
    const files: UploadFile[] = [...(page?.files ?? [])];
    if (rendered.overflow && files.length < 10) {
      children.push({ type: ComponentType.File, file: { url: "attachment://response.md" } });
      files.push({ name: "response.md", data: new TextEncoder().encode(row.answer), contentType: "text/markdown" });
    }
    const keepLast = rendered.overflow && children.at(-1)?.type === ComponentType.File ? 1 : 0;
    const totalCost = () => 1 + costOf(children);
    while (totalCost() > LIMITS.components && children.length > 1 + keepLast) {
      children.splice(children.length - 1 - keepLast, 1);
    }
    const card = collapsible(label, children);
    await host.rest.send(
      row.channelId,
      { flags: IS_COMPONENTS_V2, components: [card], allowed_mentions: { parse: [] } },
      files,
    );
  }

  /** Option 2: post a short public header with a 'View Response' button backed by discord.db. */
  private async shareAsButton(row: BtwRow): Promise<void> {
    const host = this.deps.host;
    const pasteId = randomUUID().replace(/-/g, "").slice(0, 16);
    host.store.addPaste({
      pasteId,
      sessionId: row.sessionId ?? "",
      sectionIds: [],
      userId: row.userId,
      markdown: row.answer,
    });
    const header = `-# ${escapeText(row.userName)} asked /btw: ${escapeText(clipText(row.question, HEADER_QUESTION_CHARS))}`;
    const btn = actionRow([
      {
        type: ComponentType.Button,
        style: ButtonStyle.Secondary,
        label: "View Response",
        custom_id: `${VIEW_PREFIX}${pasteId}:0`,
      },
    ]);
    await host.rest.send(row.channelId, {
      ...messageBody([textDisplay(header), btn]),
      allowed_mentions: { parse: [] },
    });
  }

  private async sendEphemeralFollowup(token: string, content: string): Promise<void> {
    const host = this.deps.host;
    await host.rest.rest
      .post(Routes.webhook(host.applicationId, token), {
        body: { content, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } },
        auth: false,
      })
      .catch(() => {});
  }
}
