// `/btw` for Discord: side questions that run a full tool-using agent loop in a
// hidden side subagent (`sub-btw-*`), seeing the main conversation read-only
// without touching session.jsonl or queuing behind / interrupting a main turn.
//
//  - Slash command `/btw <question>`: defers ephemerally, streams progress
//    edits onto `@original` while tools run, and finishes with Follow Up,
//    optional Details (when tools or web views ran), and a persistent Share…
//    dropdown (Share as Collapsible, Share as Button, Copy).
//  - If a run approaches Discord's 15-minute token limit (`BTW_TOKEN_LIFE_MS`),
//    it warns on `@original` while the token is still live, finishes the run,
//    and delivers the answer via a fresh ephemeral follow-up (if the token still
//    accepts it) or a DM to the asker.
//  - Plain message `/btw …`: silent, no-ping reply in the channel with Follow Up,
//    optional Details, and Copy buttons (already public, still out of context).
//  - Follow Up opens a modal and continues the SAME side subagent history (with
//    tools and progress edits).
//  - Share dropdown stays after every option. Public shares (Collapsible / Button)
//    show `-# Shared to the channel.` and add a context note at most once per
//    answer version (sharing after a Follow Up refinement adds a new note).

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
  type APIButtonComponent,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type APIMessageTopLevelComponent,
  type APIModalSubmitInteraction,
  type APIModalSubmissionComponent,
  type APIStringSelectComponent,
} from "discord-api-types/v10";
import type { ModelInfo, ReasoningLevel } from "@teacode/protocol";
import { formatNote } from "../../context/system-prompt.ts";
import { displayName, type Speaker } from "../access.ts";
import { prepareRendered, renderAnswer } from "../answer.ts";
import { renderToolDetails, turnTools } from "../details.ts";
import { buttonEmoji, catalogKey } from "../glyphs.ts";
import { EDIT_GAP_MS, progressText } from "../progress.ts";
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
import { detailsButton } from "../render/markdown-v2.ts";
import { messageBody } from "../render/plain.ts";
import { multipart, type UploadFile } from "../rest.ts";
import type { BtwRow } from "../store.ts";
import { siteLines, viewingLine } from "../viewing.ts";
import { routedSession, type CommandHost, type Place } from "./host.ts";
import type { Responder, Where } from "./interaction.ts";
import { currentModel, inModels } from "./models.ts";
import { VIEW_PREFIX } from "./share.ts";

export const BTW_PREFIX = "tc:btw:";
const FOLLOWUP_PREFIX = "tc:btw:f:";
const MODAL_PREFIX = "tc:btw:m:";
const SHARE_PREFIX = "tc:btw:s:";
const COPY_PREFIX = "tc:btw:c:";
const DETAILS_PREFIX = "tc:btw:d:";

/** Discord interaction tokens allow editing ephemeral messages for 15 minutes. */
export const BTW_TOKEN_TTL_MS = 15 * 60_000;
/** Warn and prepare DM fallback 1 minute before Discord's 15-minute token limit. */
export const BTW_TOKEN_LIFE_MS = 14 * 60_000;

/** Max chars of the question shown in a public share header. */
const HEADER_QUESTION_CHARS = 180;
/** Max chars of a shared /btw answer included in the session's context note. */
const CONTEXT_NOTE_ANSWER_CHARS = 2_000;
const EXPIRED_NOTE = "-# That /btw reply expired (Discord only allows editing ephemeral messages for 15 minutes). Ask again with `/btw`.";
const COPIED_NOTE = "-# copied! transfer it anywhere with `/paste`.";
const DM_HANDOFF_NOTE = "-# This is taking longer than Discord's 15-minute window — I'll DM you the answer when it's done.";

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
  /** Minimum gap between progress edits on an in-flight `/btw` (default EDIT_GAP_MS; tests: shorter). */
  progressEditGapMs?: number;
  /** How long before switching a still-running `/btw` to DM handoff (default BTW_TOKEN_LIFE_MS; tests: shorter). */
  tokenLifeMs?: number;
}

export class BtwCommands {
  constructor(private readonly deps: BtwDeps) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get editGapMs(): number {
    return this.deps.progressEditGapMs ?? EDIT_GAP_MS;
  }

  private get tokenLifeMs(): number {
    return this.deps.tokenLifeMs ?? BTW_TOKEN_LIFE_MS;
  }

  handles(i: APIInteraction): boolean {
    if (i.type === InteractionType.MessageComponent) return i.data.custom_id.startsWith(BTW_PREFIX);
    if (i.type === InteractionType.ModalSubmit) return i.data.custom_id.startsWith(MODAL_PREFIX);
    return false;
  }

  /** Resolve the model and normal reasoning that would answer `speaker` in `sessionId`. */
  private async pickModel(speaker: Speaker, sessionId: string | null): Promise<{ model: ModelInfo; reasoning: ReasoningLevel } | null> {
    const { engine, store } = this.deps.host;
    const current = await currentModel(engine, store, sessionId);
    if (speaker.author.kind === "guest") {
      const allowed = this.deps.host.guestModels();
      if (current && inModels(allowed, current.model)) return current;
      const fallback = allowed[0];
      return fallback ? { model: fallback, reasoning: fallback.defaultReasoning } : null;
    }
    return current;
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
    const shellDirs = sessionId ? await host.engine.shellDirs(sessionId).catch(() => undefined) : undefined;
    const rendered = renderAnswer(
      markdown,
      { cwd: meta?.cwd, denyRoots: [...host.denyRoots], ...(allowRoots ? { allowRoots } : {}), ...(shellDirs ? { shellDirs } : {}), emoji: (k) => emoji.get(catalogKey(k)) },
      { maxMessages: 1 },
    );
    const [page] = await prepareRendered(rendered, (m) => host.log(m));
    let body: APIMessageTopLevelComponent[] = [...(page?.components ?? [textDisplay(markdown.slice(0, 3500))])];
    const files: UploadFile[] = [...(page?.files ?? [])];
    let overflowed = Boolean(rendered.overflow);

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

  /** Controls for an ephemeral `/btw` answer: Follow Up (+ Details when tools/views ran) + persistent Share dropdown. */
  private ephemeralControls(btwId: string, opts: { shared: boolean; showDetails: boolean }): APIMessageTopLevelComponent[] {
    const emoji = this.deps.host.emoji();
    const buttons: APIButtonComponent[] = [
      {
        type: ComponentType.Button,
        style: ButtonStyle.Secondary,
        label: "Follow Up",
        custom_id: `${FOLLOWUP_PREFIX}${btwId}`,
      },
    ];
    if (opts.showDetails) {
      buttons.push(detailsButton(`${DETAILS_PREFIX}${btwId}`, (k) => emoji.get(catalogKey(k))));
    }
    const buttonRow = actionRow(buttons);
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
    return [
      ...(opts.shared ? [textDisplay("-# Shared to the channel.")] : []),
      buttonRow,
      selectRow,
    ];
  }

  /** Controls for a plain-message `/btw …` or DM-delivered reply (Follow Up, Copy, optional Details). */
  private publicControls(btwId: string, showDetails = false): APIMessageTopLevelComponent[] {
    const emoji = this.deps.host.emoji();
    const buttons: APIButtonComponent[] = [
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
    ];
    if (showDetails) {
      buttons.push(detailsButton(`${DETAILS_PREFIX}${btwId}`, (k) => emoji.get(catalogKey(k))));
    }
    return [actionRow(buttons)];
  }

  /** Build a throttled progress reporter that edits `@original` while a `/btw` side agent runs tools. */
  private makeProgressTracker(token: string, startedAt: number) {
    const host = this.deps.host;
    let lastEditAt = 0;
    let lastShown = "";
    let pending: { label?: string; sites: string[] } | null = null;
    let editTimer: ReturnType<typeof setTimeout> | undefined;
    let warnTimer: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    let handedOff = false;
    let chain: Promise<unknown> = Promise.resolve();

    const now = () => this.now;
    const lifeMs = this.tokenLifeMs;
    const gapMs = this.editGapMs;

    const format = (state: { label?: string; sites: string[] }): string => {
      const emoji = host.emoji();
      const head = state.label ? progressText(emoji, state.label) : progressText(emoji, "Working");
      const viewed = state.sites.length ? viewingLine(emoji, state.sites, (h) => host.engine.favicons.colour(h)) : "";
      return viewed ? `${head}\n${viewed}` : head;
    };

    const patchText = (content: string) => {
      chain = chain
        .then(() =>
          host.rest.rest.patch(Routes.webhookMessage(host.applicationId, token, "@original"), {
            body: { flags: IS_COMPONENTS_V2, components: [textDisplay(content)], allowed_mentions: { parse: [] } },
            auth: false,
          }),
        )
        .catch(() => {});
    };

    const flush = () => {
      if (ended || handedOff || !pending) return;
      const text = format(pending);
      pending = null;
      if (text === lastShown) return;
      lastShown = text;
      lastEditAt = now();
      patchText(text);
    };

    // Warn on @original 1 minute before Discord's 15-minute token expiry if still running.
    const warnMs = Math.max(10, lifeMs);
    warnTimer = setTimeout(() => {
      if (ended || handedOff) return;
      handedOff = true;
      if (editTimer) clearTimeout(editTimer);
      patchText(DM_HANDOFF_NOTE);
    }, warnMs);
    (warnTimer as { unref?: () => void }).unref?.();

    return {
      onProgress: (state: { label?: string; sites: string[]; toolCalls: number }) => {
        if (ended || handedOff) return;
        if (now() - startedAt >= lifeMs) {
          handedOff = true;
          patchText(DM_HANDOFF_NOTE);
          return;
        }
        pending = { label: state.label, sites: state.sites };
        const wait = lastEditAt === 0 ? 0 : Math.max(0, lastEditAt + gapMs - now());
        if (wait === 0) {
          flush();
        } else if (!editTimer) {
          editTimer = setTimeout(() => {
            editTimer = undefined;
            flush();
          }, wait);
          (editTimer as { unref?: () => void }).unref?.();
        }
      },
      finish: async () => {
        ended = true;
        if (editTimer) clearTimeout(editTimer);
        if (warnTimer) clearTimeout(warnTimer);
        await chain;
      },
      get expired(): boolean {
        return handedOff || now() - startedAt >= lifeMs;
      },
    };
  }

  /** Deliver a finished `/btw` reply to the interaction's `@original`, falling back to ephemeral follow-up -> DM if the token expired. */
  private async deliverPrivate(opts: {
    token: string;
    userId: string;
    expiredHint: boolean;
    body: { components: APIMessageTopLevelComponent[]; files: UploadFile[] };
    dmBody: { components: APIMessageTopLevelComponent[]; files: UploadFile[] };
  }): Promise<{ messageId: string | null; viaDm: boolean }> {
    const host = this.deps.host;
    const { attachments, raw } = multipart(opts.body.files);
    const editPayload = {
      flags: IS_COMPONENTS_V2,
      components: opts.body.components,
      attachments,
      allowed_mentions: { parse: [] },
    };

    if (!opts.expiredHint) {
      try {
        const msg = (await host.rest.rest.patch(Routes.webhookMessage(host.applicationId, opts.token, "@original"), {
          body: editPayload,
          auth: false,
          ...(raw.length ? { files: raw } : {}),
        })) as { id?: string } | null;
        return { messageId: msg?.id ?? null, viaDm: false };
      } catch (err) {
        if (!isTokenExpiredError(err)) throw err;
      }
    }

    // Token expired (or past 14-min handoff): try a fresh ephemeral follow-up first if not past 15 min, else DM.
    if (!opts.expiredHint) {
      try {
        const msg = (await host.rest.rest.post(Routes.webhook(host.applicationId, opts.token), {
          body: { ...editPayload, flags: IS_COMPONENTS_V2 | MessageFlags.Ephemeral },
          auth: false,
          ...(raw.length ? { files: raw } : {}),
        })) as { id?: string } | null;
        return { messageId: msg?.id ?? null, viaDm: false };
      } catch (err) {
        if (!isTokenExpiredError(err)) throw err;
      }
    }

    // Final robust fallback: send privately to the user's DM with the bot.
    try {
      const dm = (await host.rest.rest.post(Routes.userChannels(), { body: { recipient_id: opts.userId } })) as { id: string };
      const sent = await host.rest.send(
        dm.id,
        { flags: IS_COMPONENTS_V2, components: opts.dmBody.components, allowed_mentions: { parse: [] } },
        opts.dmBody.files,
      );
      return { messageId: sent.id, viaDm: true };
    } catch (err) {
      host.log(`discord: /btw DM delivery failed: ${err instanceof Error ? err.message : String(err)}`);
      return { messageId: null, viaDm: false };
    }
  }

  /** `/btw <question>` slash command: defers ephemerally, runs a tool-using side agent with progress edits. */
  async command(i: APIApplicationCommandInteraction, where: Where, speaker: Speaker, r: Responder, question: string): Promise<void> {
    const host = this.deps.host;
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const routed = await routedSession(host, place, speaker, where.user.id, false);
    const sessionId = routed?.sessionId ?? null;
    const picked = await this.pickModel(speaker, sessionId);
    if (!picked) return void (await r.note("-# No model available."));

    // Always defer ephemerally so progress edits can update @original while tools run.
    await r.defer(true);
    const startedAt = this.now;
    const progress = this.makeProgressTracker(i.token, startedAt);

    let result: Awaited<ReturnType<typeof host.engine.runSideQuestion>>;
    try {
      result = await host.engine.runSideQuestion({
        sessionId,
        model: picked.model,
        reasoning: picked.reasoning,
        question,
        surface: "discord",
        onProgress: progress.onProgress,
      });
    } catch (err) {
      await progress.finish();
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 200);
      await this.deliverPrivate({
        token: i.token,
        userId: where.user.id,
        expiredHint: progress.expired,
        body: { components: [textDisplay(`-# ${msg || "That didn't work."}`)], files: [] },
        dmBody: { components: [textDisplay(`-# /btw failed: ${msg || "That didn't work."}`)], files: [] },
      });
      return;
    }
    await progress.finish();

    const btwId = randomUUID().replace(/-/g, "").slice(0, 16);
    const showDetails = result.toolCalls > 0 || result.sites.length > 0;
    const row: BtwRow = {
      btwId,
      sessionId,
      subagentId: result.subagentId,
      turnId: result.turnId,
      toolCalls: result.toolCalls,
      viewed: result.sites.length > 0,
      answerVersion: 1,
      notedVersion: 0,
      channelId: where.channelId,
      guildId: where.guildId,
      userId: where.user.id,
      userName: displayName(where.user, where.member),
      question,
      answer: result.text,
      ephemeral: !progress.expired,
      interactionToken: i.token,
      messageId: null,
      shared: false,
      createdAt: this.now,
    };
    host.store.addBtw(row);

    const body = await this.buildMessage(sessionId, result.text, this.ephemeralControls(btwId, { shared: false, showDetails }));
    const dmBody = await this.buildMessage(
      sessionId,
      `-# /btw: ${escapeText(clipText(question, HEADER_QUESTION_CHARS))}\n${result.text}`,
      this.publicControls(btwId, showDetails),
    );
    const delivered = await this.deliverPrivate({
      token: i.token,
      userId: where.user.id,
      expiredHint: progress.expired,
      body,
      dmBody,
    });
    if (delivered.messageId) host.store.setBtwMessage(btwId, delivered.messageId);
  }

  /** Plain message typed `/btw …`: silent, no-ping public reply, out of context, Follow Up + Copy (+ Details). */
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
    const picked = await this.pickModel(opts.speaker, opts.sessionId);
    if (!picked) {
      await replySilent([textDisplay("-# No model available.")]);
      return;
    }

    let result: Awaited<ReturnType<typeof host.engine.runSideQuestion>>;
    try {
      result = await host.engine.runSideQuestion({
        sessionId: opts.sessionId,
        model: picked.model,
        reasoning: picked.reasoning,
        question: opts.question,
        surface: "discord",
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 200);
      await replySilent([textDisplay(`-# ${msg || "That didn't work."}`)]);
      return;
    }

    const btwId = randomUUID().replace(/-/g, "").slice(0, 16);
    const showDetails = result.toolCalls > 0 || result.sites.length > 0;
    host.store.addBtw({
      btwId,
      sessionId: opts.sessionId,
      subagentId: result.subagentId,
      turnId: result.turnId,
      toolCalls: result.toolCalls,
      viewed: result.sites.length > 0,
      answerVersion: 1,
      notedVersion: 0,
      channelId: opts.channelId,
      guildId: opts.guildId,
      userId: opts.userId,
      userName: opts.userName,
      question: opts.question,
      answer: result.text,
      ephemeral: false,
      interactionToken: null,
      messageId: null,
      shared: false,
      createdAt: this.now,
    });

    const { components, files } = await this.buildMessage(opts.sessionId, result.text, this.publicControls(btwId, showDetails));
    const posted = await replySilent(components, files);
    host.store.setBtwMessage(btwId, posted.id);
  }

  /** Handle button presses (Follow Up, Copy, Details) and Share dropdown selections. */
  async onComponent(i: APIMessageComponentInteraction, where: Where, speaker: Speaker | null, r: Responder): Promise<void> {
    const id = i.data.custom_id;
    if (id.startsWith(COPY_PREFIX)) {
      return this.onCopy(id.slice(COPY_PREFIX.length), where, r);
    }
    if (id.startsWith(DETAILS_PREFIX)) {
      return this.onDetails(id.slice(DETAILS_PREFIX.length), r);
    }
    if (id.startsWith(FOLLOWUP_PREFIX)) {
      return this.onFollowUpButton(id.slice(FOLLOWUP_PREFIX.length), where, speaker, r);
    }
    if (id.startsWith(SHARE_PREFIX)) {
      const choice = i.data.component_type === ComponentType.StringSelect ? i.data.values[0] : undefined;
      return this.onShareSelect(i, id.slice(SHARE_PREFIX.length), choice, where, r);
    }
  }

  private async onDetails(btwId: string, r: Responder): Promise<void> {
    const host = this.deps.host;
    const row = host.store.btw(btwId);
    if (!row || !row.sessionId || !row.subagentId || !row.turnId) {
      return void (await r.note("-# No tool details for this /btw reply."));
    }
    const details = await turnTools(host.engine.store, row.sessionId, row.turnId, undefined, row.subagentId);
    if (!details) return void (await r.note("-# Those tool details are gone."));
    const components = renderToolDetails(details, siteLines(host.emoji(), details.sites, (h) => host.engine.favicons.colour(h)));
    await r.reply({ flags: IS_COMPONENTS_V2 | MessageFlags.Ephemeral, components, allowed_mentions: { parse: [] } });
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
            placeholder: "e.g. tighten the wording, check the docs…",
          },
        },
      ],
    });
  }

  /** Handle Follow Up modal submit: continue the same side subagent (with tools + progress) and update in place. */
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

    const picked = await this.pickModel(speaker, row.sessionId);
    if (!picked) return void (await r.note("-# No model available."));

    await host.rest.rest.post(Routes.interactionCallback(i.id, i.token), {
      body: { type: InteractionResponseType.DeferredMessageUpdate },
      auth: false,
    });

    const startedAt = this.now;
    const progress = this.makeProgressTracker(i.token, startedAt);

    let result: Awaited<ReturnType<typeof host.engine.runSideQuestion>>;
    try {
      result = await host.engine.runSideQuestion({
        sessionId: row.sessionId,
        subagentId: row.subagentId,
        model: picked.model,
        reasoning: picked.reasoning,
        question: row.question,
        followUp: request,
        surface: "discord",
        onProgress: progress.onProgress,
      });
    } catch (err) {
      await progress.finish();
      const msg = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 200);
      await this.sendEphemeralFollowup(i.token, `-# ${msg || "That didn't work."}`);
      return;
    }
    await progress.finish();

    const showDetails = result.toolCalls > 0 || result.sites.length > 0;
    host.store.updateBtwAnswer(row.btwId, result.text, {
      subagentId: result.subagentId,
      turnId: result.turnId,
      toolCalls: result.toolCalls,
      viewed: result.sites.length > 0,
    });

    const controls = row.ephemeral
      ? this.ephemeralControls(row.btwId, { shared: row.shared, showDetails })
      : this.publicControls(row.btwId, showDetails);
    const body = await this.buildMessage(row.sessionId, result.text, controls);
    const dmBody = await this.buildMessage(
      row.sessionId,
      `-# /btw follow-up: ${escapeText(clipText(request, HEADER_QUESTION_CHARS))}\n${result.text}`,
      this.publicControls(row.btwId, showDetails),
    );
    await this.deliverPrivate({
      token: i.token,
      userId: where.user.id,
      expiredHint: row.ephemeral && progress.expired,
      body,
      dmBody,
    });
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

    // Add the context note at most once per answer version.
    const answerVersion = row.answerVersion ?? 1;
    const notedVersion = row.notedVersion ?? 0;
    if (row.sessionId && notedVersion < answerVersion) {
      await host.engine.injectNote(row.sessionId, sharedBtwNote(row.userName, row.question, row.answer)).catch(() => {});
      host.store.markBtwShared(row.btwId, answerVersion);
    } else {
      host.store.markBtwShared(row.btwId);
    }

    // Update the ephemeral copy: show "Shared to the channel." AND keep the Share dropdown.
    const showDetails = (row.toolCalls ?? 0) > 0 || Boolean(row.viewed);
    const { components, files } = await this.buildMessage(
      row.sessionId,
      row.answer,
      this.ephemeralControls(row.btwId, { shared: true, showDetails }),
    );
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
    const shellDirs = row.sessionId ? await host.engine.shellDirs(row.sessionId).catch(() => undefined) : undefined;
    const rendered = renderAnswer(
      row.answer,
      { cwd: meta?.cwd, denyRoots: [...host.denyRoots], ...(allowRoots ? { allowRoots } : {}), ...(shellDirs ? { shellDirs } : {}), emoji: (k) => emoji.get(catalogKey(k)) },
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
