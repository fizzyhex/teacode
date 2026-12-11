// Slash commands, their autocomplete, the /prompt form and the "Reply" message
// menu. Every command is checked against its catalog level first; whoever may
// not run it gets one short ephemeral line. Replies and confirmations are
// ephemeral one-liners, except what the channel should see (the /prompt echo,
// a model switch), which is posted silently.

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import {
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  InteractionType,
  Routes,
  TextInputStyle,
  type APIApplicationCommandInteraction,
  type APIApplicationCommandAutocompleteInteraction,
  type APIChatInputApplicationCommandInteractionData,
  type APIInteraction,
  type APIMessage,
  type APIMessageApplicationCommandInteractionData,
  type APIModalSubmitInteraction,
  type APIModalSubmissionComponent,
  type APISelectMenuOption,
} from "discord-api-types/v10";
import type { ApprovalMode, Mention, ModelInfo, ReasoningLevel } from "@teacode/protocol";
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
import { ANY_GUILD } from "../store.ts";
import { displayName, type Speaker } from "../access.ts";
import type { Trigger } from "../presence.ts";
import { textDisplay } from "../render/components.ts";
import { escapeText } from "../render/inline.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../render/markdown-v2.ts";
import { cleanContent } from "../router.ts";
import { autocomplete } from "./autocomplete.ts";
import { routedSession, scopeKindOf, type CommandHost, type Place } from "./host.ts";
import { bool, parseOptions, Responder, str, whereOf, type ParsedOptions, type Where } from "./interaction.ts";
import { chatModels, currentModel, effortLevels, findModel, inModels, isEffort, mentionFor, modelKey, modelName, notAllowedText } from "./models.ts";
import { registerCommands } from "./register.ts";
import { ShareCommands } from "./share.ts";
import { WorkspaceCommands } from "./workspace.ts";
import { providerGlyph } from "../glyphs.ts";

/** A /prompt form waits this long for its submit (Discord's own interaction lifetime). */
const FORM_TTL_MS = 15 * 60_000;
/** The echo's quote stays within one text display. */
const MAX_ECHO_CHARS = 3_800;
const FORM_PREFIX = "tc:m:";

const NO_ACCESS = "-# You don't have access to teacode here.";

interface Form {
  userId: string;
  thread: boolean;
  threadName?: string;
  folder?: string;
  expires: number;
}

interface PromptInput {
  text?: string;
  model?: string;
  effort?: string;
  folder?: string;
  threadName?: string;
}

export interface CommandsOptions {
  /** A handler still busy after this long is deferred (Discord allows 3 s). */
  deferMs?: number;
  /** The clock Share's clipboard expires by (tests). */
  now?: () => number;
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
  private readonly workspace: WorkspaceCommands;

  constructor(
    private readonly host: CommandHost,
    private readonly opts: CommandsOptions = {},
  ) {
    this.share = new ShareCommands({ host, emoji: () => host.emoji(), now: opts.now });
    this.workspace = new WorkspaceCommands(host);
  }

  /** Register the commands with Discord when they changed since last time. */
  register(): Promise<boolean> {
    return registerCommands(this.host.rest, this.host.store, this.host.applicationId);
  }

  /** Whether `handle` takes this interaction (other component presses are the service's). */
  handles(i: APIInteraction): boolean {
    if (i.type === InteractionType.ApplicationCommand || i.type === InteractionType.ApplicationCommandAutocomplete) return true;
    if (this.share.handles(i) || this.workspace.handles(i)) return true;
    return i.type === InteractionType.ModalSubmit && i.data.custom_id.startsWith(FORM_PREFIX);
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
      // View Response works wherever the paste is (anyone who sees it may read it).
      if (i.type === InteractionType.MessageComponent) return await this.share.view(i);
      // Share and /paste need no access, and /paste answers through its own response, bot or not.
      if (i.type === InteractionType.ApplicationCommand && (i.data.name === "paste" || i.data.name === "Share")) {
        r.armDefer(i.data.name === "Share");
        if (i.data.name === "Share") {
          return await this.share.share((i.data as APIMessageApplicationCommandInteractionData).target_id, where, r);
        }
        const p = parseOptions((i.data as APIChatInputApplicationCommandInteractionData).options);
        return await this.share.paste(where, str(p, "comment"), r);
      }
      if (where.botAbsent) {
        await r.note("-# Add teacode to this server to use it here.");
        return;
      }
      const speaker = this.host.access.speaker(where.user, where.guildId, where.member);
      if (i.type === InteractionType.ModalSubmit) return await this.onForm(i, where, speaker, r);
      if (i.type !== InteractionType.ApplicationCommand) return;
      // /prompt and /thread answer at once with their public echo (or a form); the rest may take a while.
      if (i.data.name !== "prompt" && i.data.name !== "thread") r.armDefer(true);
      await this.onCommand(i, where, speaker, r);
    } catch (err) {
      this.host.log(`discord: command failed: ${err instanceof Error ? err.message : String(err)}`);
      if (i.type !== InteractionType.ApplicationCommandAutocomplete) await r.note(errorText(err)).catch(() => {});
    }
  }

  private async onCommand(i: APIApplicationCommandInteraction, where: Where, speaker: Speaker | null, r: Responder): Promise<void> {
    const cmd = COMMAND_CATALOG.find((c) => c.name === i.data.name && c.surfaces.includes("discord"));
    if (!cmd) return void (await r.note("-# That command is gone."));
    const have = speaker?.level ?? null;
    if (i.data.type === ApplicationCommandType.Message) {
      if (!speaker || !meetsLevel(have, cmd.level)) return void (await r.note(refusal(have, cmd.level)));
      return this.reply(i.data as APIMessageApplicationCommandInteractionData, where, speaker, r);
    }
    if (i.data.type !== ApplicationCommandType.ChatInput) return;
    const data = i.data as APIChatInputApplicationCommandInteractionData;
    const p = parseOptions(data.options);
    const need = levelFor(cmd, p);
    if (!speaker || !meetsLevel(have, need)) return void (await r.note(refusal(have, need)));

    switch (cmd.name) {
      case "prompt":
        return this.prompt(where, speaker, r, this.promptInput(p), false, data);
      case "thread":
        return this.prompt(where, speaker, r, { ...this.promptInput(p), threadName: str(p, "name") }, true, data);
      case "personal":
        return this.personal(where, speaker, r, bool(p, "off"));
      case "fork":
        return this.fork(where, r);
      case "session":
        return this.session(where, speaker, r, p);
      case "teacode":
        return this.teacode(i, where, r, p);
      case "workspace":
        return this.workspace.command(i, where, speaker, r, p);
    }
  }

  private promptInput(p: ParsedOptions): PromptInput {
    return { text: str(p, "text"), model: str(p, "model"), effort: str(p, "effort"), folder: str(p, "folder") };
  }

  // --- guests' models ------------------------------------------------------------------

  /** The models a guest may use; null for the owner (any). */
  private allowedFor(speaker: Speaker): ModelInfo[] | null {
    return speaker.author.kind === "guest" ? this.host.guestModels() : null;
  }

  /** The note refusing `model` to a guest outside the owner's list, or null. */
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
    if (thread && where.isThread) return void (await r.note("-# Already in a thread."));
    if (input.folder && !meetsLevel(speaker.level, "drive")) return void (await r.note(refusal(speaker.level, "drive")));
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

    if (!input.text) {
      if (inChannel) {
        r.armDefer(true);
        return this.standaloneThread(where, speaker, r, input.threadName, folder, mention);
      }
      return this.openForm(where, speaker, r, { thread: false, folder, model, effort });
    }

    // The echo: the user's words, quoted, and what they picked. It is the message the answer replies to.
    const picked = shownModel
      ? `${modelName(shownModel)}${mention?.reasoning && effort ? ` (${mention.reasoning})` : ""}`
      : mention?.reasoning && effort
        ? mention.reasoning
        : undefined;
    const line = [picked, folder ? `in ${showPath(folder)}` : undefined].filter(Boolean);
    const echoId = await r.reply({
      flags: IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
      components: [textDisplay(clipQuote(input.text)), ...(line.length ? [textDisplay(`-# ${line.join(", ")}`)] : [])],
      allowed_mentions: { parse: [] },
    });
    if (!echoId) throw new Error("Discord didn't say which message it posted.");

    let sessionId: string;
    let answerChannelId: string | undefined;
    if (inChannel) {
      const created = (await this.host.rest.rest.post(Routes.threads(where.channelId, echoId), {
        body: { name: threadNameFrom(input.threadName, input.text), auto_archive_duration: 1440 },
      })) as { id: string };
      sessionId = await this.takeIntoThread(where, created.id, speaker);
      answerChannelId = created.id;
    } else {
      sessionId = (await routedSession(this.host, place, speaker, where.user.id, true))!.sessionId;
    }
    if (folder) await engine.setSessionCwd(sessionId, folder);

    const users = Object.values(data?.resolved?.users ?? {});
    const text = cleanContent({ content: input.text, mentions: users as never }, "0", this.host.names);
    const trigger: Trigger = {
      channelId: where.channelId,
      messageId: echoId,
      userId: where.user.id,
      ...(answerChannelId ? { answerChannelId } : {}),
    };
    await this.host.submit({ sessionId, speaker, text, ...(mention ? { mentions: [mention] } : {}), trigger, record: true });
  }

  /**
   * A new thread takes the channel's shared session (the channel's next mention
   * starts a fresh one), or gets one of its own when the channel had none.
   */
  private async takeIntoThread(where: Where, threadId: string, speaker: Speaker): Promise<string> {
    const moved = this.host.store.moveScope(where.channelId, { scopeId: threadId, kind: "thread" });
    const sessionId =
      moved?.sessionId ?? (await this.host.sessionFor({ scopeId: threadId, kind: "thread", guildId: where.guildId }, speaker));
    // The thread is the bot's: add whoever asked, so its answers reach them.
    await this.host.rest.rest.put(Routes.threadMembers(threadId, where.user.id)).catch((err: unknown) => {
      this.host.log(`discord: adding to thread failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return sessionId;
  }

  private async standaloneThread(
    where: Where,
    speaker: Speaker,
    r: Responder,
    name: string | undefined,
    folder: string | undefined,
    mention: Mention | undefined,
  ): Promise<void> {
    const created = (await this.host.rest.rest.post(Routes.threads(where.channelId), {
      body: { name: threadNameFrom(name, undefined), type: ChannelType.PublicThread, auto_archive_duration: 1440 },
    })) as { id: string };
    const sessionId = await this.takeIntoThread(where, created.id, speaker);
    if (folder) await this.host.engine.setSessionCwd(sessionId, folder);
    if (mention) this.host.store.setDefaultMention(sessionId, mention);
    await r.note(`-# Started <#${created.id}>`);
  }

  // --- the /prompt form ---------------------------------------------------------------

  private async openForm(
    where: Where,
    speaker: Speaker,
    r: Responder,
    form: { thread: boolean; threadName?: string; folder?: string; model?: ModelInfo; effort?: ReasoningLevel },
  ): Promise<void> {
    const now = Date.now();
    for (const [k, f] of this.forms) if (f.expires < now) this.forms.delete(k);
    const nonce = randomUUID().replace(/-/g, "").slice(0, 16);
    this.forms.set(nonce, {
      userId: where.user.id,
      thread: form.thread,
      ...(form.threadName ? { threadName: form.threadName } : {}),
      ...(form.folder ? { folder: form.folder } : {}),
      expires: now + FORM_TTL_MS,
    });

    // The likeliest models: the one answering here now, then the rest in the registry's order.
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const existing = await routedSession(this.host, place, speaker, where.user.id, false);
    const current = await currentModel(this.host.engine, this.host.store, existing?.sessionId ?? null);
    const allowed = this.allowedFor(speaker);
    const models = allowed ?? chatModels(this.host.engine);
    const first = [form.model, current?.model].find((m) => m && inModels(models, m));
    const ordered = (first ? [first, ...models.filter((m) => modelKey(m) !== modelKey(first))] : models)
      .filter((m) => modelKey(m).length <= 100)
      .slice(0, 25);
    const modelOptions: APISelectMenuOption[] = ordered.map((m) => ({
      label: modelName(m).slice(0, 100),
      value: modelKey(m),
      description: (m.device ? m.device.name : m.provider).slice(0, 100),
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
    if (!speaker || !meetsLevel(speaker.level, need)) return void (await r.note(refusal(speaker?.level ?? null, need)));
    const values = formValues(i.data.components);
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
      },
      form.thread,
    );
  }

  // --- personal sessions ----------------------------------------------------------------

  private async personal(where: Where, speaker: Speaker, r: Responder, off: boolean): Promise<void> {
    if (!where.guildId) return void (await r.note("-# A DM is already just yours."));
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
    const session = await this.host.engine.createSession({
      title: `${speaker.author.name} in ${channel ? `#${channel}` : "Discord"}`,
    });
    store.setPersonal({ scopeId: where.channelId, userId: where.user.id, guildId: where.guildId, sessionId: session.id, sticky: true });
    await r.note("-# Your messages here now go to your own session.");
  }

  private async fork(where: Where, r: Responder): Promise<void> {
    if (!where.guildId) return void (await r.note("-# A DM is already just yours."));
    if (where.isThread) return void (await r.note("-# Forks are for channels; a thread has its own session."));
    const scope = this.host.store.scope(where.channelId);
    if (!scope) return void (await r.note("-# Nothing to fork yet."));
    const forked = await this.host.engine.forkSession(scope.sessionId);
    this.host.store.setPersonal({ scopeId: where.channelId, userId: where.user.id, guildId: where.guildId, sessionId: forked.id, sticky: true });
    await r.note("-# forked! when we chat next, your messages will route to a session separate from the rest of the channel.");
  }

  // --- /session ---------------------------------------------------------------------------

  private async session(where: Where, speaker: Speaker, r: Responder, p: ParsedOptions): Promise<void> {
    const engine = this.host.engine;
    const store = this.host.store;
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const target = (create: boolean) => routedSession(this.host, place, speaker, where.user.id, create);

    switch (p.sub) {
      case "new": {
        store.unbindScope(where.channelId);
        await this.host.sessionFor({ scopeId: where.channelId, kind: scopeKindOf(place), guildId: where.guildId }, speaker);
        return void (await r.note("-# a fresh session, just for you. the old one stays in teacode."));
      }
      case "resume": {
        const id = str(p, "session") ?? "";
        const meta = /^[\w-]+$/.test(id) ? await engine.store.loadMeta(id).catch(() => null) : null;
        if (!meta) return void (await r.note("-# No such session."));
        const personal = scopeKindOf(place) === "channel" ? store.personal(where.channelId, where.user.id) : null;
        if (personal?.sticky) store.setPersonal({ ...personal, sessionId: meta.id });
        else store.bindScope({ scopeId: where.channelId, kind: scopeKindOf(place), guildId: where.guildId, sessionId: meta.id });
        return void (await r.note(`-# Now talking to ${escapeText(meta.title)}`));
      }
      case "model": {
        const model = findModel(chatModels(engine), str(p, "model") ?? "");
        if (!model) return void (await r.note(`-# No model called ${escapeText(str(p, "model") ?? "")}.`));
        const refused = this.modelRefusal(speaker, model);
        if (refused) return void (await r.note(refused));
        const effort = str(p, "effort");
        if (effort && !isEffort(effort)) return void (await r.note(`-# Effort is one of ${EFFORT_LEVELS.join(", ")}.`));
        const { sessionId } = (await target(true))!;
        const mention = mentionFor(model, effort as ReasoningLevel | undefined);
        store.setDefaultMention(sessionId, mention);
        const shown = `${modelName(model)}${effort && mention.reasoning ? ` (${mention.reasoning})` : ""}`;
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
    if (p.group === "models") return this.guestModels(r, p);
    if (p.group !== "access") return;
    if (p.sub === "list") {
      const rows = store.listAccess(where.guildId);
      if (rows.length === 0) return void (await r.note("-# No one but you yet."));
      const lines = rows.map(
        (a) => `-# ${a.kind === "role" ? `<@&${a.subjectId}>` : `<@${a.subjectId}>`} can ${a.level}${a.guildId === ANY_GUILD && where.guildId ? " (everywhere)" : ""}`,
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
      const level = str(p, "level");
      if (level !== "view" && level !== "chat" && level !== "drive") return void (await r.note("-# Pick a level."));
      store.setAccess(where.guildId ?? ANY_GUILD, kind, who, level);
      return void (await r.note(`-# ${mention} can ${level}`));
    }
    if (p.sub === "revoke") {
      if (where.guildId) store.setAccess(where.guildId, kind, who, null);
      if (kind === "user") store.setAccess(ANY_GUILD, kind, who, null);
      return void (await r.note(`-# Revoked ${mention}`));
    }
  }

  /** `/teacode models`: the models everyone but the owner may use. They are edited as the list in effect now (the daemon's default, until set). */
  private async guestModels(r: Responder, p: ParsedOptions): Promise<void> {
    const engine = this.host.engine;
    const current = this.host.guestModels();
    if (p.sub === "list") {
      const icon = (m: ModelInfo) => providerGlyph(this.host.emoji(), m.provider);
      const lines = current.map((m, i) => `-# ${icon(m)}${escapeText(modelName(m))}${i === 0 ? " (default)" : ""}`);
      return void (await r.note(lines.join("\n") || "-# No models to offer yet."));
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
        save([model, ...current.filter((m) => modelKey(m) !== modelKey(model))]);
        return void (await r.note(`-# ${name} is the default now`));
    }
  }

  // --- "Apps → Reply" -------------------------------------------------------------------

  private async reply(data: APIMessageApplicationCommandInteractionData, where: Where, speaker: Speaker, r: Responder): Promise<void> {
    const msg = data.resolved.messages[data.target_id] as (APIMessage & { member?: { nick?: string | null } }) | undefined;
    if (!msg) return void (await r.note("-# That message is gone."));
    await r.note("-# On it");
    const name = displayName(msg.author, msg.member);
    const content = cleanContent(msg, "0", this.host.names);
    const link = `https://discord.com/channels/${where.guildId ?? "@me"}/${where.channelId}/${msg.id}`;
    const images = await this.host.images(msg.attachments ?? []);
    const text = [content ? `${name} wrote:\n${quote(content)}` : `${name} shared:`, link].join("\n");
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const { sessionId } = (await routedSession(this.host, place, speaker, where.user.id, true))!;
    await this.host.submit({
      sessionId,
      speaker,
      text,
      attachments: images,
      // The answer replies to the message itself; it isn't the session's to route replies by.
      trigger: {
        channelId: where.channelId,
        messageId: msg.id,
        userId: where.user.id,
        ...(msg.author.id !== where.user.id ? { askedBy: where.user.id } : {}),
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
    if (!cmd || !option?.autocomplete || !speaker || !meetsLevel(speaker.level, levelFor(cmd, p))) {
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
