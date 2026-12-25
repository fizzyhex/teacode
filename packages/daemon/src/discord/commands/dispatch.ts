// Slash commands, their autocomplete, the /prompt form and the "Reply" message
// menu. Every command is checked against its catalog level first; whoever may
// not run it gets one short ephemeral line. Replies and confirmations are
// ephemeral one-liners, except what the channel should see (the /prompt echo,
// a model switch), which is posted silently.
// Where the bot isn't (a server only the user installed teacode in, a group
// DM), /prompt and Reply defer publicly and the answer comes back through the
// interaction itself (outlet.ts); /thread can't, and says so.

import { cloneCommand, voiceCommand } from "./voice.ts";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  ApplicationCommandType,
  ButtonStyle,
  ChannelType,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  Routes,
  TextInputStyle,
  type APIApplicationCommandInteraction,
  type APIAttachment,
  type APIApplicationCommandAutocompleteInteraction,
  type APIChatInputApplicationCommandInteractionData,
  type APIInteraction,
  type APIMessage,
  type APIMessageApplicationCommandInteractionData,
  type APIMessageComponentInteraction,
  type APIModalSubmitInteraction,
  type APIModalSubmissionComponent,
  type APISelectMenuOption,
} from "discord-api-types/v10";
import type { ApprovalMode, MediaAttachmentInput, Mention, ModelInfo, ReasoningLevel } from "@teacode/protocol";
import {
  catalogCommand,
  COMMAND_CATALOG,
  EFFORT_LEVELS,
  meetsLevel,
  type AutocompleteSource,
  type CatalogCommand,
  type CommandLevel,
  type CommandOption,
} from "@teacode/protocol/command-catalog";
import { ANY_GUILD, type DiscordLevel } from "../store.ts";
import { commandLevel, displayName, type Speaker } from "../access.ts";
import type { Trigger } from "../presence.ts";
import { textDisplay } from "../render/components.ts";
import { escapeText } from "../render/inline.ts";
import { SUPPRESS_NOTIFICATIONS } from "../render/markdown-v2.ts";
import { messageBody } from "../render/plain.ts";
import { cleanContent } from "../router.ts";
import { autocomplete } from "./autocomplete.ts";
import { routedSession, scopeKindOf, type CommandHost, type Place, type SubmitOptions } from "./host.ts";
import type { InteractionOutlet } from "../outlet.ts";
import { bool, isBotDm, parseOptions, Responder, str, whereOf, type ParsedOptions, type Where } from "./interaction.ts";
import { adapterText, sessionAdapters } from "../../engine/adapters.ts";
import { carryModel, chatModels, currentModel, effortLevels, findModel, inModels, isEffort, mentionFor, modelKey, modelName, notAllowedText, parseAdapters } from "./models.ts";
import { registerCommands } from "./register.ts";
import { SandboxCommands } from "./sandbox.ts";
import { ShareCommands } from "./share.ts";
import { BtwCommands } from "./btw.ts";
import { FineTuneCommands } from "./finetune.ts";
import { WorkspaceCommands } from "./workspace.ts";
import { providerGlyph } from "../glyphs.ts";
import type { HeldPrompt } from "../thread-choice.ts";
import { sandboxModelRefusal } from "../../sandbox/models.ts";

/** A /prompt form waits this long for its submit (Discord's own interaction lifetime). */
const FORM_TTL_MS = 15 * 60_000;
/** The echo's quote stays within one text display. */
const MAX_ECHO_CHARS = 3_800;
const FORM_PREFIX = "tc:m:";
/** custom_id of a fork confirmation's "switch back" button: `tc:fk:<channelId>:<userId>` (kept across restarts). */
const FORK_BACK_PREFIX = "tc:fk:";

export function forkBackCustomId(channelId: string, userId: string): string {
  return `${FORK_BACK_PREFIX}${channelId}:${userId}`;
}

export function parseForkBackCustomId(customId: string): { channelId: string; userId: string } | null {
  const m = /^tc:fk:([^:]+):([^:]+)$/.exec(customId);
  return m ? { channelId: m[1]!, userId: m[2]! } : null;
}
/** A file named like a picture (Discord may leave out its type). */
const PICTURE_NAME = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

const NO_ACCESS = "-# You don't have access to teacode here.";

interface Form {
  userId: string;
  thread: boolean;
  threadName?: string;
  folder?: string;
  sandbox?: boolean;
  expires: number;
}

interface PromptInput {
  text?: string;
  model?: string;
  effort?: string;
  folder?: string;
  threadName?: string;
  /** The owner's choice for the session's sandbox; unset: leave it (new sessions are sandboxed). */
  sandbox?: boolean;
  /** Files given in the `attachment0`…`attachment3` options. */
  attachments?: APIAttachment[];
}

/** The prompt commands' attachment options (catalog: promptOptions). */
const ATTACHMENT_OPTIONS = ["attachment0", "attachment1", "attachment2", "attachment3"] as const;

export interface CommandsOptions {
  /** A handler still busy after this long is deferred (Discord allows 3 s). */
  deferMs?: number;
  /** The clock Share's clipboard and /btw tokens expire by (tests). */
  now?: () => number;
  /** Least gap between /btw progress edits (tests: shorter). */
  progressEditGapMs?: number;
  /** How long before a still-running /btw switches to DM handoff (tests: shorter). */
  btwTokenLifeMs?: number;
}

function refusal(have: CommandLevel | null, need: CommandLevel): string {
  if (!have) return NO_ACCESS;
  if (need === "owner") return "-# Only the owner can do that.";
  return `-# That needs ${need} access.`;
}

/** The level the command (or its subcommand) needs. */
function levelFor(cmd: CatalogCommand, p: ParsedOptions): CommandLevel {
  const group = p.group ? cmd.groups?.find((g) => g.name === p.group) : undefined;
  const sub = p.sub ? (group?.subcommands ?? cmd.subcommands)?.find((s) => s.name === p.sub) : undefined;
  return sub?.level ?? cmd.level;
}

/** The catalog's options for the command (or its subcommand). */
function optionsFor(cmd: CatalogCommand, p: ParsedOptions): readonly CommandOption[] {
  const group = p.group ? cmd.groups?.find((g) => g.name === p.group) : undefined;
  const sub = p.sub ? (group?.subcommands ?? cmd.subcommands)?.find((s) => s.name === p.sub) : undefined;
  return sub?.options ?? cmd.options ?? [];
}

const quote = (text: string): string =>
  text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

function clipQuote(text: string): string {
  const q = quote(text);
  return q.length <= MAX_ECHO_CHARS ? q : `${q.slice(0, MAX_ECHO_CHARS - 1)}…`;
}

function showPath(abs: string): string {
  const home = homedir();
  return abs === home ? "~" : abs.startsWith(home + sep) ? `~${abs.slice(home.length)}` : abs;
}

function expandPath(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? join(homedir(), p.slice(1)) : p;
}

function threadNameFrom(name: string | undefined, text: string | undefined): string {
  const base = (name || text || "teacode").replace(/\s+/g, " ").trim() || "teacode";
  return base.length <= 80 ? base : `${base.slice(0, 79)}…`;
}

const errorText = (err: unknown): string => {
  const m = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
  return `-# ${m.length > 200 ? `${m.slice(0, 199)}…` : m || "That didn't work."}`;
};

export class DiscordCommands {
  private readonly forms = new Map<string, Form>();
  private readonly share: ShareCommands;
  /** `/btw` side questions (btw.ts); the service also routes plain `/btw …` messages here. */
  readonly btw: BtwCommands;
  /** "Apps → Fine Tune" (finetune.ts); the service tells it about the owner's reviews. */
  readonly fineTune: FineTuneCommands;
  private readonly workspace: WorkspaceCommands;
  private readonly sandbox: SandboxCommands;

  constructor(
    private readonly host: CommandHost,
    private readonly opts: CommandsOptions = {},
  ) {
    this.share = new ShareCommands({ host, emoji: () => host.emoji(), now: opts.now });
    this.btw = new BtwCommands({
      host,
      now: opts.now,
      progressEditGapMs: opts.progressEditGapMs,
      tokenLifeMs: opts.btwTokenLifeMs,
    });
    this.fineTune = new FineTuneCommands({ host, store: () => host.fineTune(), now: opts.now });
    this.workspace = new WorkspaceCommands(host);
    this.sandbox = new SandboxCommands(host);
  }

  /** Register the commands with Discord when they changed since last time. */
  register(): Promise<boolean> {
    return registerCommands(this.host.rest, this.host.store, this.host.applicationId);
  }

  /** Whether `handle` takes this interaction (other component presses are the service's). */
  handles(i: APIInteraction): boolean {
    if (i.type === InteractionType.ApplicationCommand || i.type === InteractionType.ApplicationCommandAutocomplete) return true;
    if (this.share.handles(i) || this.btw.handles(i) || this.workspace.handles(i) || this.sandbox.handles(i)) return true;
    if (i.type === InteractionType.MessageComponent && i.data.custom_id.startsWith(FORK_BACK_PREFIX)) return true;
    return i.type === InteractionType.ModalSubmit && (i.data.custom_id.startsWith(FORM_PREFIX) || this.fineTune.handles(i.data.custom_id));
  }

  async handle(i: APIInteraction): Promise<void> {
    const where = whereOf(i);
    if (!where) return;
    const r = new Responder(this.host.rest.rest, this.host.applicationId, i, {
      deferMs: this.opts.deferMs,
      log: (m) => this.host.log(m),
    });
    try {
      if (i.type === InteractionType.ApplicationCommandAutocomplete) return await this.onAutocomplete(i, where, r);
      // A /workspace panel checks its user's access itself, on every press.
      if (i.type === InteractionType.MessageComponent && this.workspace.handles(i)) return await this.workspace.press(i);
      if (i.type === InteractionType.MessageComponent && this.sandbox.handles(i)) return await this.sandbox.press(i);
      if (i.type === InteractionType.MessageComponent && i.data.custom_id.startsWith(FORK_BACK_PREFIX)) return await this.forkBack(i);
      if (i.type === InteractionType.MessageComponent && this.btw.handles(i)) {
        const speaker = this.host.access.speaker(where.user, where.guildId, where.member);
        return await this.btw.onComponent(i, where, speaker, r);
      }
      // View Response works wherever the paste is (anyone who sees it may read it).
      if (i.type === InteractionType.MessageComponent) return await this.share.view(i);
      // Share and /paste need no access, and /paste answers through its own response, bot or not.
      if (i.type === InteractionType.ApplicationCommand && (i.data.name === "paste" || i.data.name === "Share")) {
        r.armDefer(i.data.name === "Share");
        if (i.data.name === "Share") {
          return await this.share.share((i.data as APIMessageApplicationCommandInteractionData).target_id, where, r);
        }
        const p = parseOptions((i.data as APIChatInputApplicationCommandInteractionData).options);
        const style = str(p, "style");
        return await this.share.paste(where, str(p, "comment"), r, style === "collapsible" || style === "button" ? style : undefined);
      }
      const speaker = this.host.access.speaker(where.user, where.guildId, where.member);
      if (i.type === InteractionType.ModalSubmit && this.fineTune.handles(i.data.custom_id)) {
        const need = catalogCommand("Fine Tune").level;
        if (!speaker || !meetsLevel(commandLevel(speaker.level), need)) return void (await r.note(refusal(commandLevel(speaker?.level), need)));
        r.armDefer(true);
        return await this.fineTune.submit(i, where, speaker, r);
      }
      if (i.type === InteractionType.ModalSubmit && this.btw.handles(i)) {
        return await this.btw.onModal(i, where, speaker, r);
      }
      if (i.type === InteractionType.ModalSubmit) return await this.onForm(i, where, speaker, r);
      if (i.type !== InteractionType.ApplicationCommand) return;
      // /prompt and /thread answer at once with their public echo (or a form), Fine Tune with its form; the rest may take a while.
      // /clone's reply is public (the script to read aloud), so a late one is deferred publicly.
      if (i.data.name !== "prompt" && i.data.name !== "thread" && i.data.name !== "Fine Tune") r.armDefer(i.data.name !== "clone");
      await this.onCommand(i, where, speaker, r);
    } catch (err) {
      this.host.log(`discord: command failed: ${err instanceof Error ? err.message : String(err)}`);
      if (i.type !== InteractionType.ApplicationCommandAutocomplete) await r.note(errorText(err)).catch(() => {});
    }
  }

  private async onCommand(i: APIApplicationCommandInteraction, where: Where, speaker: Speaker | null, r: Responder): Promise<void> {
    const cmd = COMMAND_CATALOG.find((c) => c.name === i.data.name && c.surfaces.includes("discord"));
    if (!cmd) return void (await r.note("-# That command is gone."));
    const have = commandLevel(speaker?.level);
    if (i.data.type === ApplicationCommandType.Message) {
      if (!speaker || !meetsLevel(have, cmd.level)) return void (await r.note(refusal(have, cmd.level)));
      if (cmd.name === "Fine Tune") return this.fineTune.open(i.data as APIMessageApplicationCommandInteractionData, where, r);
      return this.reply(i.data as APIMessageApplicationCommandInteractionData, where, speaker, r);
    }
    if (i.data.type !== ApplicationCommandType.ChatInput) return;
    const data = i.data as APIChatInputApplicationCommandInteractionData;
    const p = parseOptions(data.options);
    const need = levelFor(cmd, p);
    if (!speaker || !meetsLevel(have, need)) return void (await r.note(refusal(have, need)));

    switch (cmd.name) {
      case "prompt":
        return this.prompt(where, speaker, r, this.promptInput(p, data), false, data);
      case "thread":
        return this.prompt(where, speaker, r, { ...this.promptInput(p, data), threadName: str(p, "name") }, true, data);
      case "personal":
        return this.personal(where, speaker, r, bool(p, "off"));
      case "fork":
        return this.fork(where, r);
      case "btw":
        return this.btw.command(i, where, speaker, r, str(p, "question") ?? "");
      case "session":
        return this.session(where, speaker, r, p);
      case "teacode":
        return this.teacode(i, where, r, p);
      case "workspace":
        return this.workspace.command(i, where, speaker, r, p);
      case "voice":
        return voiceCommand(this.host, where, speaker, r, p);
      case "clone":
        return cloneCommand(this.host, where, r, p, data);
    }
  }

  private promptInput(p: ParsedOptions, data: APIChatInputApplicationCommandInteractionData): PromptInput {
    const sandbox = p.values.get("sandbox");
    const resolved = data.resolved?.attachments ?? {};
    const attachments = ATTACHMENT_OPTIONS.map((name) => str(p, name))
      .map((id) => (id ? resolved[id] : undefined))
      .filter((a): a is APIAttachment => Boolean(a));
    return {
      text: str(p, "text"),
      model: str(p, "model"),
      effort: str(p, "effort"),
      folder: str(p, "folder"),
      ...(typeof sandbox === "boolean" ? { sandbox } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
  }

  // --- guests' models ------------------------------------------------------------------

  /** The models a friend may use; null for the owner (any). */
  private allowedFor(speaker: Speaker): ModelInfo[] | null {
    return speaker.author.kind === "guest" ? this.host.guestModels() : null;
  }

  /** The note refusing `model` to a friend outside the owner's list, or null. */
  private modelRefusal(speaker: Speaker, model: ModelInfo): string | null {
    const allowed = this.allowedFor(speaker);
    return allowed && !inModels(allowed, model) ? `-# ${escapeText(notAllowedText(model, allowed, "guest"))}` : null;
  }

  // --- /prompt and /thread ---------------------------------------------------------

  private async prompt(
    where: Where,
    speaker: Speaker,
    r: Responder,
    input: PromptInput,
    thread: boolean,
    data?: { resolved?: { users?: Record<string, { id: string; username: string; global_name?: string | null }> } },
  ): Promise<void> {
    const engine = this.host.engine;
    if (thread && where.botAbsent) return void (await r.note("-# Threads need teacode in this server; use /prompt."));
    if (thread && where.isThread) return void (await r.note("-# Already in a thread."));
    // A session's folder is what its sandbox may write: a friend can't point it anywhere.
    if ((input.folder || input.sandbox !== undefined) && speaker.level !== "owner") return void (await r.note(refusal(commandLevel(speaker.level), "owner")));
    const model = input.model ? findModel(chatModels(engine), input.model) : undefined;
    if (input.model && !model) return void (await r.note(`-# No model called ${escapeText(input.model)}.`));
    const refused = model ? this.modelRefusal(speaker, model) : null;
    if (refused) return void (await r.note(refused));
    if (input.effort && !isEffort(input.effort)) return void (await r.note(`-# Effort is one of ${EFFORT_LEVELS.join(", ")}.`));
    let folder: string | undefined;
    if (input.folder) {
      folder = expandPath(input.folder);
      const isDir = await stat(folder)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!isDir) return void (await r.note(`-# No folder at ${escapeText(input.folder)}.`));
    }
    const effort = input.effort as ReasoningLevel | undefined;
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const inChannel = thread && Boolean(where.guildId) && !where.isThread;

    // The mention: the model asked for, at the effort asked for (else the current model at it).
    let mention: Mention | undefined;
    let shownModel = model;
    if (model) mention = mentionFor(model, effort);
    else if (effort) {
      const existing = await routedSession(this.host, place, speaker, where.user.id, false);
      const current = await currentModel(engine, this.host.store, existing?.sessionId ?? null);
      // A guest's effort goes to the model that would answer them: the current one, if they may use it.
      const allowed = this.allowedFor(speaker);
      const answering = current && (!allowed || inModels(allowed, current.model)) ? current.model : allowed?.[0];
      if (answering) {
        mention = mentionFor(answering, effort);
        shownModel = answering;
      }
    }

    // Attachments go to the session as a message's do (pictures only, the same limits);
    // with no text they are the whole prompt. A slow download defers the echo, publicly.
    const given = input.attachments ?? [];
    let images: MediaAttachmentInput[] = [];
    const skipped: string[] = [];
    if (given.length) {
      if (!input.text && !given.some((a) => a.content_type?.startsWith("image/") || PICTURE_NAME.test(a.filename))) {
        return void (await r.note("-# Only pictures can go with a prompt."));
      }
      r.armDefer(false);
      images = await this.host.images(given, skipped);
      if (!input.text && images.length === 0) return void (await r.note("-# Those pictures couldn't be read (too big?)."));
    }

    if (!input.text && images.length === 0) {
      if (inChannel) {
        r.armDefer(true);
        return this.standaloneThread(where, speaker, r, input.threadName, folder, mention, input.sandbox);
      }
      return this.openForm(where, speaker, r, { thread: false, folder, model, effort, sandbox: input.sandbox });
    }

    // The echo: the user's words, quoted, and what they picked. It is the message the answer replies to.
    const picked = shownModel
      ? `${modelName(shownModel)}${mention?.reasoning && effort ? ` (${mention.reasoning})` : ""}`
      : mention?.reasoning && effort
        ? mention.reasoning
        : undefined;
    const attached = images.length ? `📎 ${images.map((a) => escapeText(a.name ?? "picture")).join(", ")}` : undefined;
    // A picture that didn't make it is said here, so nobody waits on an answer about it.
    const missed = skipped.length ? `⚠️ couldn't attach ${skipped.map((n) => escapeText(n)).join(", ")}` : undefined;
    const line = [picked, folder ? `in ${showPath(folder)}` : undefined, attached, missed].filter(Boolean);
    // Where the bot isn't, the response is the answer's ("thinking…" until then).
    let echoId: string | null;
    if (where.botAbsent) {
      await r.defer(false);
      echoId = r.interaction.id;
    } else {
      echoId = await r.reply({
        ...messageBody(
          [...(input.text ? [textDisplay(clipQuote(input.text))] : []), ...(line.length ? [textDisplay(`-# ${line.join(", ")}`)] : [])],
          SUPPRESS_NOTIFICATIONS,
        ),
        allowed_mentions: { parse: [] },
      });
    }
    if (!echoId) throw new Error("Discord didn't say which message it posted.");

    const users = Object.values(data?.resolved?.users ?? {});
    const text = input.text ? cleanContent({ content: input.text, mentions: users as never }, "0", this.host.names) : "";
    let sessionId: string;
    let answerChannelId: string | undefined;
    if (inChannel) {
      const created = (await this.host.rest.rest.post(Routes.threads(where.channelId, echoId), {
        body: { name: threadNameFrom(input.threadName, input.text), auto_archive_duration: 1440 },
      })) as { id: string };
      answerChannelId = created.id;
      const trigger: Trigger = { channelId: where.channelId, messageId: echoId, userId: where.user.id, answerChannelId };
      const started = await this.takeIntoThread(where, created.id, speaker, {
        sandbox: input.sandbox,
        folder,
        mention,
        prompt: { text, ...(mention ? { mentions: [mention] } : {}), ...(images.length ? { attachments: images } : {}), trigger },
      });
      // The channel had a session: the thread's buttons hold the prompt until one is pressed.
      if (!started) return;
      sessionId = started;
    } else {
      sessionId = (await routedSession(this.host, place, speaker, where.user.id, true, input.sandbox !== false))!.sessionId;
    }
    if (input.sandbox !== undefined) await this.applySandbox(sessionId, input.sandbox, speaker);
    if (folder) await engine.setSessionCwd(sessionId, folder);

    // Where the bot isn't, the answer stands alone: Discord already shows who used /prompt (user, 2026-12-15: no echo).
    const answerOnly = where.botAbsent ? this.answerOnly(r, where) : undefined;
    const trigger: Trigger = {
      channelId: where.channelId,
      messageId: echoId,
      userId: where.user.id,
      ...(answerChannelId ? { answerChannelId } : {}),
      ...(answerOnly ? { answerOnly } : {}),
    };
    await this.submitting(answerOnly, {
      sessionId,
      speaker,
      text,
      ...(images.length ? { attachments: images } : {}),
      ...(mention ? { mentions: [mention] } : {}),
      trigger,
      guildId: where.guildId,
      // Nothing of the bot's is in the channel for a reply to route by.
      record: !answerOnly,
    });
  }

  /** Where the bot isn't: the turn's answer goes back through this interaction. */
  private answerOnly(r: Responder, where: Where, lead?: string) {
    return this.host.answerOnly({ token: r.interaction.token, channelId: where.channelId, userId: where.user.id, ...(lead ? { lead } : {}) });
  }

  /** Into the session; a send that throws leaves the interaction's placeholder to the error note. */
  private async submitting(answerOnly: InteractionOutlet | undefined, opts: SubmitOptions): Promise<void> {
    try {
      await this.host.submit(opts);
    } catch (err) {
      void answerOnly?.settle();
      throw err;
    }
  }

  /** The owner's `sandbox` choice for a session: only a change is made. */
  private async applySandbox(sessionId: string, on: boolean, speaker: Speaker): Promise<void> {
    if ((await this.host.isSandboxed(sessionId)) === on) return;
    await this.host.setSandboxed(sessionId, on, speaker);
  }

  /**
   * A new thread: when the channel has a session, the thread asks what to do with it (buttons,
   * the prompt held until one is pressed) and this returns null; else it gets a session of its own.
   */
  private async takeIntoThread(
    where: Where,
    threadId: string,
    speaker: Speaker,
    given: { sandbox?: boolean; folder?: string; mention?: Mention; prompt?: HeldPrompt },
  ): Promise<string | null> {
    // The thread is the bot's: add whoever asked, so its answers reach them.
    await this.host.rest.rest.put(Routes.threadMembers(threadId, where.user.id)).catch((err: unknown) => {
      this.host.log(`discord: adding to thread failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    const prior = this.host.store.scope(where.channelId);
    if (prior) {
      const settings = {
        ...(given.sandbox !== undefined ? { sandbox: given.sandbox } : {}),
        ...(given.folder ? { folder: given.folder } : {}),
        ...(given.mention ? { mention: given.mention } : {}),
      };
      await this.host.offerThreadChoice({
        threadId,
        channelId: where.channelId,
        sourceSessionId: prior.sessionId,
        speaker,
        creatorId: where.user.id,
        guildId: where.guildId,
        settings,
        ...(given.prompt ? { prompt: given.prompt } : {}),
      });
      return null;
    }
    return this.host.sessionFor({ scopeId: threadId, kind: "thread", guildId: where.guildId }, speaker, given.sandbox !== false);
  }

  private async standaloneThread(
    where: Where,
    speaker: Speaker,
    r: Responder,
    name: string | undefined,
    folder: string | undefined,
    mention: Mention | undefined,
    sandbox?: boolean,
  ): Promise<void> {
    const created = (await this.host.rest.rest.post(Routes.threads(where.channelId), {
      body: { name: threadNameFrom(name, undefined), type: ChannelType.PublicThread, auto_archive_duration: 1440 },
    })) as { id: string };
    const sessionId = await this.takeIntoThread(where, created.id, speaker, { sandbox, folder, mention });
    // With a channel session to start off, the buttons carry these settings to whichever session is picked.
    if (sessionId) {
      if (sandbox !== undefined) await this.applySandbox(sessionId, sandbox, speaker);
      if (folder) await this.host.engine.setSessionCwd(sessionId, folder);
      if (mention) this.host.store.setDefaultMention(sessionId, mention);
    }
    await r.note(`-# Started <#${created.id}>`);
  }

  // --- the /prompt form ---------------------------------------------------------------

  private async openForm(
    where: Where,
    speaker: Speaker,
    r: Responder,
    form: { thread: boolean; threadName?: string; folder?: string; model?: ModelInfo; effort?: ReasoningLevel; sandbox?: boolean },
  ): Promise<void> {
    const now = Date.now();
    for (const [k, f] of this.forms) if (f.expires < now) this.forms.delete(k);
    const nonce = randomUUID().replace(/-/g, "").slice(0, 16);
    this.forms.set(nonce, {
      userId: where.user.id,
      thread: form.thread,
      ...(form.threadName ? { threadName: form.threadName } : {}),
      ...(form.folder ? { folder: form.folder } : {}),
      ...(form.sandbox !== undefined ? { sandbox: form.sandbox } : {}),
      expires: now + FORM_TTL_MS,
    });

    // The likeliest models: the one answering here now, then the rest in the registry's order.
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const existing = await routedSession(this.host, place, speaker, where.user.id, false);
    const current = await currentModel(this.host.engine, this.host.store, existing?.sessionId ?? null);
    const allowed = this.allowedFor(speaker);
    const models = allowed ?? chatModels(this.host.engine, { sandboxed: existing ? await this.host.isSandboxed(existing.sessionId) : false });
    const first = [form.model, current?.model].find((m) => m && inModels(models, m));
    const ordered = (first ? [first, ...models.filter((m) => modelKey(m) !== modelKey(first))] : models)
      .filter((m) => modelKey(m).length <= 100)
      .slice(0, 25);
    const modelOptions: APISelectMenuOption[] = ordered.map((m) => ({
      label: modelName(m).slice(0, 100),
      value: modelKey(m),
      description: (m.device ? m.device.name : (m.providerLabel ?? m.provider)).slice(0, 100),
      ...(form.model && modelKey(m) === modelKey(form.model) ? { default: true } : {}),
    }));
    const levels = form.model ? effortLevels(form.model) : [...EFFORT_LEVELS];

    await r.modal({
      custom_id: `${FORM_PREFIX}${nonce}`,
      title: "Ask teacode",
      components: [
        {
          type: ComponentType.Label,
          label: "Prompt",
          component: { type: ComponentType.TextInput, custom_id: "text", style: TextInputStyle.Paragraph, required: true, max_length: 4000 },
        },
        ...(modelOptions.length
          ? [
              {
                type: ComponentType.Label as const,
                label: "Model",
                ...(current && !form.model && first === current.model ? { description: `Now: ${modelName(current.model)}`.slice(0, 100) } : {}),
                component: {
                  type: ComponentType.StringSelect as const,
                  custom_id: "model",
                  options: modelOptions,
                  required: false,
                  min_values: 0,
                  max_values: 1,
                },
              },
            ]
          : []),
        ...(levels.length
          ? [
              {
                type: ComponentType.Label as const,
                label: "Effort",
                component: {
                  type: ComponentType.StringSelect as const,
                  custom_id: "effort",
                  options: levels.map((l) => ({ label: l, value: l, ...(form.effort === l ? { default: true } : {}) })),
                  required: false,
                  min_values: 0,
                  max_values: 1,
                },
              },
            ]
          : []),
        ...(speaker.level === "owner"
          ? [
              {
                type: ComponentType.Label as const,
                label: "Sandbox",
                component: {
                  type: ComponentType.StringSelect as const,
                  custom_id: "sandbox",
                  options: [
                    { label: "On", value: "on", ...(form.sandbox === true ? { default: true } : {}) },
                    { label: "Off", value: "off", ...(form.sandbox === false ? { default: true } : {}) },
                  ],
                  required: false,
                  min_values: 0,
                  max_values: 1,
                },
              },
            ]
          : []),
      ],
    });
  }

  private async onForm(i: APIModalSubmitInteraction, where: Where, speaker: Speaker | null, r: Responder): Promise<void> {
    const nonce = i.data.custom_id.slice(FORM_PREFIX.length);
    const form = this.forms.get(nonce);
    if (!form || form.expires < Date.now() || form.userId !== where.user.id) {
      await r.note("-# That form expired. Run /prompt again.");
      return;
    }
    this.forms.delete(nonce);
    const need = catalogCommand(form.thread ? "thread" : "prompt").level;
    if (!speaker || !meetsLevel(commandLevel(speaker.level), need)) return void (await r.note(refusal(commandLevel(speaker?.level), need)));
    const values = formValues(i.data.components);
    const chosen = speaker.level === "owner" ? values.get("sandbox")?.[0] : undefined;
    await this.prompt(
      where,
      speaker,
      r,
      {
        text: values.get("text")?.[0]?.trim() || undefined,
        model: values.get("model")?.[0],
        effort: values.get("effort")?.[0],
        folder: form.folder,
        threadName: form.threadName,
        ...(chosen ? { sandbox: chosen === "on" } : form.sandbox !== undefined ? { sandbox: form.sandbox } : {}),
      },
      form.thread,
    );
  }

  // --- personal sessions ----------------------------------------------------------------

  private async personal(where: Where, speaker: Speaker, r: Responder, off: boolean): Promise<void> {
    if (isBotDm(where)) return void (await r.note("-# A DM is already just yours."));
    if (where.isThread) return void (await r.note("-# Personal sessions are for channels; a thread has its own."));
    const store = this.host.store;
    const row = store.personal(where.channelId, where.user.id);
    if (off) {
      if (!row?.sticky) return void (await r.note("-# Your messages here already go to the shared session."));
      store.setPersonal({ ...row, sticky: false });
      return void (await r.note("-# Your messages here go to the shared session again."));
    }
    if (row) {
      if (row.sticky) return void (await r.note("-# Your messages here already go to your own session."));
      store.setPersonal({ ...row, sticky: true });
      return void (await r.note("-# Your messages here go to your own session again."));
    }
    const channel = await this.host.channelName(where.channelId);
    const sessionId = await this.host.newSession(`${speaker.author.name} in ${channel ? `#${channel}` : "Discord"}`, speaker);
    await carryModel(this.host.engine, store, store.scope(where.channelId)?.sessionId, sessionId);
    store.setPersonal({ scopeId: where.channelId, userId: where.user.id, guildId: where.guildId, sessionId, sticky: true });
    await r.note("-# Your messages here now go to your own session.");
  }

  /** `/session channel`: your messages here go to the channel's shared session (your own one is kept). */
  private async toChannel(where: Where, r: Responder): Promise<void> {
    if (isBotDm(where)) return void (await r.note("-# A DM is already just yours."));
    if (where.isThread) return void (await r.note("-# Personal sessions are for channels; a thread has its own."));
    const row = this.host.store.personal(where.channelId, where.user.id);
    if (!row?.sticky) return void (await r.note("-# your messages here already go to the channel's session."));
    this.host.store.setPersonal({ ...row, sticky: false });
    await r.note("-# your messages here go to the channel's session now.\n-# `/session personal` takes you back to yours.");
  }

  /** `/session personal`: your messages here go to your own session: your fork or personal one, else a new one. */
  private async toPersonal(where: Where, speaker: Speaker, r: Responder): Promise<void> {
    if (isBotDm(where)) return void (await r.note("-# A DM is already just yours."));
    if (where.isThread) return void (await r.note("-# Personal sessions are for channels; a thread has its own."));
    const store = this.host.store;
    const row = store.personal(where.channelId, where.user.id);
    if (row?.sticky) return void (await r.note("-# your messages here already go to your own session."));
    if (row) {
      store.setPersonal({ ...row, sticky: true });
      return void (await r.note("-# your messages here go to your own session again."));
    }
    const channel = await this.host.channelName(where.channelId);
    const sessionId = await this.host.newSession(`${speaker.author.name} in ${channel ? `#${channel}` : "Discord"}`, speaker);
    await carryModel(this.host.engine, store, store.scope(where.channelId)?.sessionId, sessionId);
    store.setPersonal({ scopeId: where.channelId, userId: where.user.id, guildId: where.guildId, sessionId, sticky: true });
    await r.note("-# your messages here go to your own session now.");
  }

  /**
   * "switch back" on a fork confirmation: its maker's messages go to the channel's
   * session again (as `/session channel`), and the confirmation says so. The ids are
   * in the custom_id, so it works after a restart. Anyone else is told it isn't theirs.
   */
  private async forkBack(i: APIMessageComponentInteraction): Promise<void> {
    const ref = parseForkBackCustomId(i.data.custom_id);
    const user = i.member?.user ?? i.user;
    if (!ref || !user) return;
    const respond = (body: unknown) => this.host.rest.interactionReply(i.id, i.token, body);
    if (user.id !== ref.userId) {
      return void (await respond({
        type: InteractionResponseType.ChannelMessageWithSource,
        data: { content: "-# that's someone else's fork.", flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } },
      }));
    }
    const store = this.host.store;
    const row = store.personal(ref.channelId, ref.userId);
    if (row?.sticky) store.setPersonal({ ...row, sticky: false });
    await respond({
      type: InteractionResponseType.UpdateMessage,
      data: {
        content: "-# you're back in the channel's session.\n-# `/session personal` returns to your fork.",
        components: [],
        allowed_mentions: { parse: [] },
      },
    });
  }

  private async fork(where: Where, r: Responder): Promise<void> {
    if (isBotDm(where)) return void (await r.note("-# A DM is already just yours."));
    if (where.isThread) return void (await r.note("-# Forks are for channels; a thread has its own session."));
    const scope = this.host.store.scope(where.channelId);
    if (!scope) return void (await r.note("-# Nothing to fork yet."));
    const forked = await this.host.forkSandboxed(scope.sessionId);
    const mention = this.host.store.defaultMention(scope.sessionId);
    if (mention) this.host.store.setDefaultMention(forked, mention);
    this.host.store.setPersonal({ scopeId: where.channelId, userId: where.user.id, guildId: where.guildId, sessionId: forked, sticky: true });
    // Answer-only (the bot isn't here) the fork is where your /prompt goes; the button works there too (it's the interaction's).
    await r.reply({
      content: "-# forked! when we chat next, your messages will route to a session separate from the rest of the channel.\n-# or run `/session channel` at any time!",
      components: [
        {
          type: ComponentType.ActionRow,
          components: [{ type: ComponentType.Button, style: ButtonStyle.Secondary, label: "switch back", custom_id: forkBackCustomId(where.channelId, where.user.id) }],
        },
      ],
      flags: MessageFlags.Ephemeral,
      allowed_mentions: { parse: [] },
    });
  }

  // --- /session ---------------------------------------------------------------------------

  private async session(where: Where, speaker: Speaker, r: Responder, p: ParsedOptions): Promise<void> {
    const engine = this.host.engine;
    const store = this.host.store;
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const target = (create: boolean) => routedSession(this.host, place, speaker, where.user.id, create);

    switch (p.sub) {
      case "channel":
        return this.toChannel(where, r);
      case "personal":
        return this.toPersonal(where, speaker, r);
      case "new": {
        const before = store.scope(where.channelId)?.sessionId;
        store.unbindScope(where.channelId);
        const fresh = await this.host.sessionFor({ scopeId: where.channelId, kind: scopeKindOf(place), guildId: where.guildId }, speaker);
        await carryModel(engine, store, before, fresh);
        return void (await r.note("-# done!"));
      }
      case "resume": {
        const id = str(p, "session") ?? "";
        const meta = /^[\w-]+$/.test(id) ? await engine.store.loadMeta(id).catch(() => null) : null;
        if (!meta) return void (await r.note("-# No such session."));
        // Only the owner may be here, but a friend never resumes one outside the sandbox.
        if (speaker.level !== "owner" && !(await this.host.isSandboxed(meta.id))) {
          return void (await r.note("-# That session runs outside the sandbox."));
        }
        const personal = scopeKindOf(place) !== "thread" ? store.personal(where.channelId, where.user.id) : null;
        if (personal?.sticky) store.setPersonal({ ...personal, sessionId: meta.id });
        else store.bindScope({ scopeId: where.channelId, kind: scopeKindOf(place), guildId: where.guildId, sessionId: meta.id });
        return void (await r.note(`-# Now talking to ${escapeText(meta.title)}`));
      }
      case "sandbox": {
        if (speaker.level !== "owner") return void (await r.note(refusal(commandLevel(speaker.level), "owner")));
        const on = str(p, "mode") === "on";
        const { sessionId } = (await target(true))!;
        if ((await this.host.isSandboxed(sessionId)) === on) return void (await r.note(`-# already ${on ? "in" : "outside"} the sandbox.`));
        await this.host.setSandboxed(sessionId, on, speaker);
        return void (await r.note(on ? "-# this session runs in the sandbox now." : "-# this session runs outside the sandbox now."));
      }
      case "model": {
        const model = findModel(chatModels(engine), str(p, "model") ?? "");
        if (!model) return void (await r.note(`-# No model called ${escapeText(str(p, "model") ?? "")}.`));
        const refused = this.modelRefusal(speaker, model);
        if (refused) return void (await r.note(refused));
        const effort = str(p, "effort");
        if (effort && !isEffort(effort)) return void (await r.note(`-# Effort is one of ${EFFORT_LEVELS.join(", ")}.`));
        const { sessionId } = (await target(true))!;
        const unsandboxable = sandboxModelRefusal(model);
        if (unsandboxable && (await this.host.isSandboxed(sessionId))) return void (await r.note(`-# ${escapeText(unsandboxable)}`));
        // Without the option the model keeps the adapters the session has set for it.
        let scales = sessionAdapters((await engine.store.loadMeta(sessionId).catch(() => null))?.adapters, model);
        const adapter = str(p, "adapter");
        if (adapter) {
          const parsed = parseAdapters(model, scales, adapter);
          if (typeof parsed === "string") return void (await r.note(`-# ${escapeText(parsed)}`));
          await engine.setSessionAdapters(sessionId, model, parsed);
          scales = parsed;
        }
        const mention = mentionFor(model, effort as ReasoningLevel | undefined);
        store.setDefaultMention(sessionId, mention);
        const on = adapterText(model, scales);
        const shown = `${modelName(model)}${effort && mention.reasoning ? ` (${mention.reasoning})` : ""}${on ? ` with ${on}` : ""}`;
        // Everyone here should know who answers now: a silent note in the channel.
        const icon = providerGlyph(this.host.emoji(), model.provider);
        await r.reply({ content: `-# Switched to ${icon}${escapeText(shown)}`, flags: SUPPRESS_NOTIFICATIONS, allowed_mentions: { parse: [] } });
        return;
      }
    }

    const routed = await target(false);
    if (!routed) return void (await r.note("-# No session here yet."));
    const id = routed.sessionId;
    switch (p.sub) {
      case "stop":
        return void (await r.note(engine.stopChat(id) ? "-# Stopped" : "-# Nothing's running."));
      case "clear":
        await engine.clearContext(id, undefined, bool(p, "keep"));
        return void (await r.note("-# Cleared"));
      case "compact":
        await engine.compactSession(id, str(p, "instructions"));
        return void (await r.note("-# Compacted"));
      case "rename":
        await engine.renameSession(id, str(p, "title") ?? "");
        return void (await r.note("-# Renamed"));
    }
  }

  // --- /teacode -------------------------------------------------------------------------

  private async teacode(i: APIApplicationCommandInteraction, where: Where, r: Responder, p: ParsedOptions): Promise<void> {
    const store = this.host.store;
    if (p.sub === "approvals") {
      const mode = str(p, "mode") as ApprovalMode | undefined;
      if (mode !== "unrestricted" && mode !== "auto" && mode !== "manual") return void (await r.note("-# Pick a mode."));
      await this.host.engine.approvals.setMode({ mode });
      return void (await r.note(`-# Approvals: ${mode === "auto" ? "auto review" : mode}`));
    }
    if (p.sub === "coins") {
      const on = bool(p, "on") === true;
      this.host.setCoinPasses(on);
      return void (await r.note(on ? "-# Coins on" : "-# Coins off"));
    }
    if (p.group === "models") return this.guestModels(r, p);
    if (p.group === "sandbox") return this.sandbox.command(r, p);
    if (p.group !== "access") return;
    if (p.sub === "list") {
      const rows = store.listAccess(where.guildId);
      if (rows.length === 0) return void (await r.note("-# No one but you yet."));
      const lines = rows.map(
        (a) => {
          const who = a.kind === "role" ? `<@&${a.subjectId}>` : `<@${a.subjectId}>`;
          const is = a.kind === "role" ? "are friends" : a.level === "none" ? "is blocked" : a.level === "owner" ? "is an owner" : "is a friend";
          return `-# ${who} ${is}${a.guildId === ANY_GUILD && where.guildId && a.level !== "owner" ? " (everywhere)" : a.guildId !== ANY_GUILD && a.guildId !== where.guildId ? " (from another server)" : ""}`;
        },
      );
      return void (await r.note(lines.join("\n")));
    }
    const who = str(p, "who");
    if (!who) return;
    const resolved = (i.data as { resolved?: { roles?: Record<string, unknown> } }).resolved;
    const kind = resolved?.roles?.[who] ? "role" : "user";
    const mention = kind === "role" ? `<@&${who}>` : `<@${who}>`;
    if (kind === "role" && !where.guildId) return void (await r.note("-# Roles work in servers only."));
    if (p.sub === "grant") {
      const level = str(p, "level") as DiscordLevel | undefined;
      if (level !== "owner" && level !== "friend" && level !== "none") return void (await r.note("-# Pick a level."));
      if (this.host.access.ownsApp(who)) return void (await r.note(`-# ${mention} owns teacode already.`));
      if (kind === "role" && level === "owner") return void (await r.note("-# Owners are people, not roles."));
      const scope = where.guildId ?? ANY_GUILD;
      if (kind === "role") {
        // A role's none is a revoke: a role can only make someone a friend.
        store.setAccess(scope, kind, who, level === "friend" ? "friend" : null);
        return void (await r.note(level === "friend" ? `-# ${mention} are friends` : `-# Revoked ${mention}`));
      }
      // A user's own row beats their roles'; owner is everywhere, and any other level replaces it.
      if (store.isOwnerMarked(who)) store.setAccess(ANY_GUILD, kind, who, null);
      store.setAccess(level === "owner" ? ANY_GUILD : scope, kind, who, level);
      return void (await r.note(level === "none" ? `-# ${mention} is blocked` : `-# ${mention} is ${level === "owner" ? "an" : "a"} ${level}`));
    }
    if (p.sub === "revoke") {
      if (where.guildId) store.setAccess(where.guildId, kind, who, null);
      if (kind === "user") store.setAccess(ANY_GUILD, kind, who, null);
      if (kind === "user" && store.accessLevel(where.guildId, who) === "friend") {
        return void (await r.note(`-# ${mention} is still a friend here, from another server. Revoke them there, or grant them none here.`));
      }
      return void (await r.note(`-# Revoked ${mention}`));
    }
  }

  /** `/teacode models`: the models friends may use, and everyone's default. They are edited as the list in effect now (the daemon's default, until set). */
  private async guestModels(r: Responder, p: ParsedOptions): Promise<void> {
    const engine = this.host.engine;
    const current = this.host.guestModels();
    if (p.sub === "list") {
      const icon = (m: ModelInfo) => providerGlyph(this.host.emoji(), m.provider);
      const lines = current.map((m, i) => `-# ${icon(m)}${escapeText(modelName(m))}${i === 0 ? " (default)" : ""}`);
      return void (await r.note(lines.join("\n") || "-# No models available."));
    }
    const input = str(p, "model") ?? "";
    const model = findModel(chatModels(engine), input);
    if (!model) return void (await r.note(`-# No model called ${escapeText(input)}.`));
    const name = escapeText(modelName(model));
    const has = inModels(current, model);
    const save = (list: readonly ModelInfo[]) => this.host.setGuestModels(list.map(modelKey));
    switch (p.sub) {
      case "add":
        if (has) return void (await r.note(`-# ${name} is already in the list.`));
        save([...current, model]);
        return void (await r.note(`-# Added ${name}`));
      case "remove": {
        if (!has) return void (await r.note(`-# ${name} isn't in the list.`));
        const rest = current.filter((m) => modelKey(m) !== modelKey(model));
        save(rest);
        const now = this.host.guestModels();
        return void (await r.note(rest.length === 0 && now[0] ? `-# removed ${name}. ${escapeText(modelName(now[0]))} is all that's left.` : `-# removed ${name}.`));
      }
      case "default":
        // Everyone's, in every session until a model is picked there again; it leads the friends' list.
        this.host.setDefaultModel(modelKey(model));
        save([model, ...current.filter((m) => modelKey(m) !== modelKey(model))]);
        return void (await r.note(`-# ${name} is the default now, for you and friends, in every session`));
    }
  }

  // --- "Apps → Reply" -------------------------------------------------------------------

  private async reply(data: APIMessageApplicationCommandInteractionData, where: Where, speaker: Speaker, r: Responder): Promise<void> {
    const msg = data.resolved.messages[data.target_id] as (APIMessage & { member?: { nick?: string | null } }) | undefined;
    if (!msg) return void (await r.note("-# That message is gone."));
    // Where the bot isn't, the answer is this interaction's response.
    if (where.botAbsent) await r.defer(false);
    else await r.note("-# On it");
    const name = displayName(msg.author, msg.member);
    const content = cleanContent(msg, "0", this.host.names);
    const link = `https://discord.com/channels/${where.guildId ?? "@me"}/${where.channelId}/${msg.id}`;
    const images = await this.host.images(msg.attachments ?? []);
    const text = [content ? `${name} wrote:\n${quote(content)}` : `${name} shared:`, link].join("\n");
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const { sessionId } = (await routedSession(this.host, place, speaker, where.user.id, true))!;
    const answerOnly = where.botAbsent ? this.answerOnly(r, where, `-# re: ${link}`) : undefined;
    await this.submitting(answerOnly, {
      sessionId,
      speaker,
      text,
      attachments: images,
      guildId: where.guildId,
      // The answer replies to the message itself; it isn't the session's to route replies by.
      trigger: {
        channelId: where.channelId,
        messageId: msg.id,
        userId: where.user.id,
        ...(msg.author.id !== where.user.id ? { askedBy: where.user.id } : {}),
        ...(answerOnly ? { answerOnly } : {}),
      },
      record: false,
    });
  }

  // --- autocomplete ---------------------------------------------------------------------

  private async onAutocomplete(i: APIApplicationCommandAutocompleteInteraction, where: Where, r: Responder): Promise<void> {
    const cmd = COMMAND_CATALOG.find((c) => c.name === i.data.name);
    const p = parseOptions(i.data.options);
    const option = cmd && p.focused ? optionsFor(cmd, p).find((o) => o.name === p.focused) : undefined;
    const speaker = this.host.access.speaker(where.user, where.guildId, where.member);
    if (!cmd || !option?.autocomplete || !speaker || !meetsLevel(commandLevel(speaker.level), levelFor(cmd, p))) {
      await r.autocomplete([]);
      return;
    }
    const source: AutocompleteSource = option.autocomplete;
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const routed = await routedSession(this.host, place, speaker, where.user.id, false);
    const query = String(p.values.get(p.focused!) ?? "");
    const choices = await autocomplete(source, query, {
      engine: this.host.engine,
      store: this.host.store,
      isOwner: speaker.level === "owner",
      guestModels: this.host.guestModels(),
      ...(this.allowedFor(speaker) ? { models: this.allowedFor(speaker)! } : {}),
      sessionId: routed?.sessionId ?? null,
      values: p.values,
      workspace: (src, q) => this.workspace.choices(src, q, { sessionId: routed?.sessionId ?? null, isOwner: speaker.level === "owner" }),
      ...(this.host.voice ? { voiceClones: () => this.host.voice!.clones() } : {}),
      ...(p.sub ? { sub: p.sub } : {}),
    }).catch(() => []);
    await r.autocomplete(choices);
  }
}

/** A modal submit's values by custom_id (Label-wrapped, or the older action rows). */
function formValues(components: readonly APIModalSubmissionComponent[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const take = (c: { custom_id: string; value?: unknown; values?: unknown }) => {
    if (Array.isArray(c.values)) out.set(c.custom_id, c.values.map(String));
    else if (typeof c.value === "string") out.set(c.custom_id, [c.value]);
  };
  for (const c of components) {
    if (c.type === ComponentType.Label) take(c.component as never);
    else if (c.type === ComponentType.ActionRow) for (const inner of c.components) take(inner);
  }
  return out;
}
