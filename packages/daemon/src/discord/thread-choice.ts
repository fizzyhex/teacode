// Thread start buttons. A thread that starts off an earlier session (`/thread` in
// a channel that has one, or a thread made with Discord's own "Create Thread" on
// a teacode answer or in a channel with a session) doesn't silently take that
// session over: its first bot message asks what the thread should do.
//  - Continue: the thread takes the session over (the channel's next mention starts afresh).
//  - Fork: the thread gets a copy; the channel keeps its session.
//  - New session: a fresh one (sandboxed like any new Discord session); the channel keeps its session.
// Whoever started the thread (or the owner) presses. A prompt that came with the
// thread is held until then and sent into the chosen session; if nobody picks in
// 15 minutes it is dropped. Without a prompt, the first message typed in the thread
// picks for the user: Continue (a friend can't continue an unsandboxed idle session,
// so theirs is a sandboxed Fork). Waiting choices live in discord.db.

import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  Routes,
  type APIButtonComponent,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type APIUser,
} from "discord-api-types/v10";
import type { MediaAttachmentInput, Mention } from "@teacode/protocol";
import type { SessionEngine } from "../engine/session-engine.ts";
import type { DiscordAccess, Speaker } from "./access.ts";
import type { SubmitOptions } from "./commands/host.ts";
import { describe, type Trigger } from "./presence.ts";
import { actionRow, textDisplay } from "./render/components.ts";
import { escapeText } from "./render/inline.ts";
import { SUPPRESS_NOTIFICATIONS } from "./render/markdown-v2.ts";
import { messageBody } from "./render/plain.ts";
import type { DiscordRest } from "./rest.ts";
import type { DiscordStore, ScopeRow, ThreadChoiceRow } from "./store.ts";
import { carryModel } from "./commands/models.ts";

/** A held prompt is dropped after this long without a pick. */
export const THREAD_CHOICE_TTL_MS = 15 * 60_000;

const PREFIX = "tc:t:";
const NO_ACCESS = "-# You don't have access to teacode here.";

export type ThreadChoice = "continue" | "fork" | "new";

const CODE: Record<ThreadChoice, string> = { continue: "c", fork: "f", new: "n" };
const BY_CODE = new Map<string, ThreadChoice>(Object.entries(CODE).map(([choice, code]) => [code, choice as ThreadChoice]));
const LABEL: Record<ThreadChoice, string> = { continue: "Continue", fork: "Fork", new: "New session" };

/** What the session `/prompt` made is set up with once it exists. */
export interface ThreadSettings {
  folder?: string;
  /** The owner's choice for the sandbox of a session made fresh. */
  sandbox?: boolean;
  mention?: Mention;
}

/** The message that came with the thread, held until a pick. */
export interface HeldPrompt {
  text: string;
  mentions?: Mention[];
  /** Kept in memory only: lost if the daemon restarts first. */
  attachments?: MediaAttachmentInput[];
  trigger: Trigger;
}

export interface ThreadOffer {
  threadId: string;
  /** The channel the thread came off (it is the thread itself when that isn't known). */
  channelId: string;
  sourceSessionId: string;
  /** The source is a teacode answer the thread was started on, not just the channel's session. */
  fromAnswer?: boolean;
  speaker: Speaker;
  creatorId: string;
  guildId: string | null;
  settings?: ThreadSettings;
  prompt?: HeldPrompt;
}

/** What is kept in `pending_json`. */
interface Stored {
  guildId: string | null;
  /** The creator's name, to speak as again after a restart. */
  name: string;
  fromAnswer?: boolean;
  settings?: ThreadSettings;
  prompt?: Omit<HeldPrompt, "attachments">;
}

export interface ThreadChoiceHost {
  readonly rest: DiscordRest;
  readonly store: DiscordStore;
  readonly access: DiscordAccess;
  readonly applicationId: string;
  engine(): SessionEngine | null;
  track<T>(p: Promise<T>): Promise<T>;
  log(msg: string): void;
  ttlMs(): number;
  isSandboxed(sessionId: string): Promise<boolean>;
  /** Whether the session's main agent has a turn running (a subagent's alone doesn't count: a friend can't steer it). */
  isTurnRunning(sessionId: string): boolean;
  /** A new session bound to the scope (sandboxed unless `sandboxed` is false, which the owner alone may ask). */
  sessionFor(scope: Omit<ScopeRow, "sessionId">, speaker: Speaker, sandboxed: boolean): Promise<string>;
  forkSandboxed(sessionId: string, title?: string): Promise<string>;
  setSandboxed(sessionId: string, on: boolean, speaker: Speaker): Promise<void>;
  channelName(channelId: string): Promise<string | undefined>;
  submit(opts: SubmitOptions): Promise<void>;
}

interface Live {
  speaker: Speaker;
  attachments?: MediaAttachmentInput[];
}

export class ThreadChoices {
  /** The creator as first seen (with their roles), and the held prompt's pictures. */
  private readonly live = new Map<string, Live>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Choices being settled now: a second pick waits for (or is refused by) the first. */
  private readonly settling = new Map<string, Promise<string>>();

  constructor(private readonly host: ThreadChoiceHost) {}

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /** At start: held prompts that waited too long are dropped, the rest get their timer back. */
  async load(): Promise<void> {
    for (const row of this.host.store.threadChoices()) {
      if (!parse(row)?.prompt) continue;
      const left = row.createdAt + this.host.ttlMs() - Date.now();
      if (left <= 0) await this.expire(row.threadId);
      else this.arm(row.threadId, left);
    }
  }

  // --- offering ------------------------------------------------------------------------

  /** Post the buttons in the thread and hold the prompt (if any) until one is pressed. */
  async offer(o: ThreadOffer): Promise<void> {
    const host = this.host;
    const stored: Stored = {
      guildId: o.guildId,
      name: o.speaker.author.name,
      ...(o.fromAnswer ? { fromAnswer: true } : {}),
      ...(o.settings && Object.keys(o.settings).length > 0 ? { settings: o.settings } : {}),
      ...(o.prompt ? { prompt: { text: o.prompt.text, trigger: o.prompt.trigger, ...(o.prompt.mentions ? { mentions: o.prompt.mentions } : {}) } } : {}),
    };
    const row: ThreadChoiceRow = {
      threadId: o.threadId,
      channelId: o.channelId,
      sourceSessionId: o.sourceSessionId,
      creatorId: o.creatorId,
      controlMessageId: null,
      pendingJson: JSON.stringify(stored),
      createdAt: Date.now(),
    };
    // Recorded before the message goes up, so a message typed meanwhile already finds it.
    host.store.setThreadChoice(row);
    this.live.set(o.threadId, { speaker: o.speaker, ...(o.prompt?.attachments?.length ? { attachments: o.prompt.attachments } : {}) });

    const choices: ThreadChoice[] = (await this.continueAllowed(o.sourceSessionId, o.speaker)) ? ["continue", "fork", "new"] : ["fork", "new"];
    const head = o.fromAnswer ? "that answer is from a session" : "this channel has a session going";
    try {
      const sent = await host.rest.send(o.threadId, {
        ...messageBody([textDisplay(`-# ${head}. what should this thread do?`), actionRow(choices.map((c) => button(o.threadId, c)))], SUPPRESS_NOTIFICATIONS),
        allowed_mentions: { parse: [] },
      });
      if (!host.store.threadChoice(o.threadId)) return void (await host.rest.remove(o.threadId, sent.id).catch(() => {}));
      host.store.setThreadChoiceMessage(o.threadId, sent.id);
    } catch (err) {
      // No way to ask: the default stands in, as if the user had just typed.
      host.log(`discord: thread choice message failed: ${describe(err)}`);
      await this.settle(row, await this.defaultFor(row, o.speaker), o.speaker);
      return;
    }
    if (o.prompt) this.arm(o.threadId, host.ttlMs());
  }

  private arm(threadId: string, ms: number): void {
    clearTimeout(this.timers.get(threadId));
    const t = setTimeout(() => {
      this.timers.delete(threadId);
      void this.host.track(this.expire(threadId)).catch((err: unknown) => this.host.log(`discord: thread choice expiry failed: ${describe(err)}`));
    }, ms);
    (t as { unref?: () => void }).unref?.();
    this.timers.set(threadId, t);
  }

  private async expire(threadId: string): Promise<void> {
    const row = this.host.store.threadChoice(threadId);
    if (!row || this.settling.has(threadId)) return;
    this.forget(threadId);
    await this.editControl(row, "-# nothing was picked, so that message wasn't sent.");
  }

  private forget(threadId: string): void {
    clearTimeout(this.timers.get(threadId));
    this.timers.delete(threadId);
    this.live.delete(threadId);
    this.host.store.dropThreadChoice(threadId);
  }

  // --- picking -----------------------------------------------------------------------------

  /**
   * A message typed in the thread before anyone pressed: it picks for them (Continue, or a
   * sandboxed Fork for a friend who couldn't continue). Returns the session to send into.
   */
  async pickDefault(threadId: string, actor: Speaker): Promise<string | null> {
    const inflight = this.settling.get(threadId);
    if (inflight) return inflight;
    const row = this.host.store.threadChoice(threadId);
    if (!row) return this.host.store.scope(threadId)?.sessionId ?? null;
    return this.settle(row, await this.defaultFor(row, actor), actor);
  }

  private async defaultFor(row: ThreadChoiceRow, actor: Speaker): Promise<ThreadChoice> {
    if (!(await this.sourceExists(row))) return "new";
    return (await this.continueAllowed(row.sourceSessionId, actor)) ? "continue" : "fork";
  }

  private async sourceExists(row: ThreadChoiceRow): Promise<boolean> {
    const engine = this.host.engine();
    return engine ? Boolean(await engine.store.loadMeta(row.sourceSessionId).catch(() => null)) : false;
  }

  /** The owner may always continue; a friend only a sandboxed session, or one running a turn now (they steer it). */
  private async continueAllowed(sessionId: string, actor: Speaker): Promise<boolean> {
    if (actor.level === "owner") return true;
    return (await this.host.isSandboxed(sessionId)) || this.host.isTurnRunning(sessionId);
  }

  private creatorSpeaker(row: ThreadChoiceRow, actor: Speaker): Speaker {
    const live = this.live.get(row.threadId)?.speaker;
    if (live) return live;
    const stored = parse(row);
    return (
      this.host.access.speaker({ id: row.creatorId, username: stored?.name ?? "someone" }, stored?.guildId ?? null) ??
      // The creator lost access meanwhile: their held prompt goes as the one who picked.
      actor
    );
  }

  /** Carry the pick out: the session, the thread's scope, the setup, the held prompt, the control message. */
  private settle(row: ThreadChoiceRow, choice: ThreadChoice, actor: Speaker): Promise<string> {
    const running = this.run(row, choice, actor);
    this.settling.set(row.threadId, running);
    void running.then(
      () => this.settling.delete(row.threadId),
      () => this.settling.delete(row.threadId),
    );
    return running;
  }

  private async run(row: ThreadChoiceRow, choice: ThreadChoice, actor: Speaker): Promise<string> {
    const host = this.host;
    const stored = parse(row);
    const guildId = stored?.guildId ?? null;
    const speaker = this.creatorSpeaker(row, actor);
    const source = row.sourceSessionId;
    // The held owner-only settings (sandbox, folder) apply only when an owner settles it:
    // a friend's press or message must not carry out `sandbox: off` or a folder. The model stays.
    const settings = actor.level === "owner" ? stored?.settings : stored?.settings ? { mention: stored.settings.mention } : undefined;
    const scope = { scopeId: row.threadId, kind: "thread" as const, guildId };
    let sessionId: string;
    switch (choice) {
      case "continue": {
        const from = host.store.scope(row.channelId);
        if (from?.sessionId === source && from.scopeId !== row.threadId) host.store.moveScope(row.channelId, { scopeId: row.threadId, kind: "thread" });
        else host.store.bindScope({ ...scope, sessionId: source });
        sessionId = source;
        break;
      }
      case "fork": {
        const title = (await host.channelName(row.threadId)) ?? "Discord";
        const sandboxed = actor.level === "friend" || (await host.isSandboxed(source));
        const engine = host.engine();
        if (!engine) throw new Error("teacode is shutting down.");
        sessionId = sandboxed ? await host.forkSandboxed(source, title) : (await engine.forkSession(source, { title })).id;
        const mention = host.store.defaultMention(source);
        if (mention) host.store.setDefaultMention(sessionId, mention);
        host.store.bindScope({ ...scope, sessionId });
        break;
      }
      case "new": {
        sessionId = await host.sessionFor(scope, speaker, settings?.sandbox !== false);
        const engine = host.engine();
        if (engine) await carryModel(engine, host.store, source, sessionId);
        break;
      }
    }

    if (settings?.sandbox !== undefined && (await host.isSandboxed(sessionId)) !== settings.sandbox) {
      await host.setSandboxed(sessionId, settings.sandbox, actor);
    }
    if (settings?.folder) await host.engine()?.setSessionCwd(sessionId, settings.folder);
    if (settings?.mention) host.store.setDefaultMention(sessionId, settings.mention);

    const attachments = this.live.get(row.threadId)?.attachments;
    this.forget(row.threadId);
    await this.editControl(row, `-# ${await this.said(row, stored, choice)}`);
    if (stored?.prompt) {
      const p = stored.prompt;
      await host.submit({
        sessionId,
        speaker,
        text: p.text,
        ...(attachments ? { attachments } : {}),
        ...(p.mentions ? { mentions: p.mentions } : {}),
        trigger: p.trigger,
        guildId,
        record: true,
      });
    }
    return sessionId;
  }

  /** The quiet line the buttons turn into. */
  private async said(row: ThreadChoiceRow, stored: Stored | null, choice: ThreadChoice): Promise<string> {
    if (choice === "new") return "started a new session.";
    const name = stored?.fromAnswer ? null : await this.host.channelName(row.channelId);
    const where = stored?.fromAnswer ? "that answer's session" : name ? `#${escapeText(name)}'s session` : "the channel's session";
    if (choice === "fork") return `forked from ${where}.`;
    return stored?.fromAnswer ? "continuing the session from that answer." : `continuing ${where}.`;
  }

  private async editControl(row: ThreadChoiceRow, line: string): Promise<void> {
    if (!row.controlMessageId) return;
    // Standard since plain messages went in; one posted before that is Components V2, and stays so.
    const id = row.controlMessageId;
    await this.host.rest
      .edit(row.threadId, id, { content: line, components: [] })
      .catch(() => this.host.rest.edit(row.threadId, id, { components: [textDisplay(line)] }))
      .catch((err: unknown) => this.host.log(`discord: thread choice edit failed: ${describe(err)}`));
  }

  // --- presses ---------------------------------------------------------------------------------

  handles(i: APIInteraction): boolean {
    return i.type === InteractionType.MessageComponent && i.data.custom_id.startsWith(PREFIX);
  }

  async handle(i: APIInteraction): Promise<void> {
    if (i.type !== InteractionType.MessageComponent) return;
    const user = i.member?.user ?? i.user;
    if (!user) return;
    try {
      await this.onPress(i, user);
    } catch (err) {
      this.host.log(`discord: thread choice press failed: ${describe(err)}`);
      const m = describe(err).replace(/\s+/g, " ").trim();
      await this.say(i, `-# ${m.length > 200 ? `${m.slice(0, 199)}…` : m || "That didn't work."}`).catch(() => {});
    }
  }

  private async onPress(i: APIMessageComponentInteraction, user: APIUser): Promise<void> {
    const [threadId = "", code = ""] = i.data.custom_id.slice(PREFIX.length).split(":");
    const choice = BY_CODE.get(code);
    const row = this.host.store.threadChoice(threadId);
    if (!choice || !row || this.settling.has(threadId)) return void (await this.say(i, "-# That's already been picked."));
    if (user.id !== row.creatorId && !this.host.access.isOwner(user.id)) {
      return void (await this.say(i, "-# Only whoever started this thread or the owner can pick."));
    }
    const actor = this.host.access.speaker(user, i.guild_id ?? null, i.member);
    if (!actor) return void (await this.say(i, NO_ACCESS));
    if (choice !== "new" && !(await this.sourceExists(row))) {
      return void (await this.say(i, "-# That session is gone. Start a new one."));
    }
    if (choice === "continue" && !(await this.continueAllowed(row.sourceSessionId, actor))) {
      return void (await this.say(i, "-# That session runs outside the sandbox. Fork it or start a new one."));
    }
    // A fork can take a while: answer the press now, the message is edited when it's done.
    await this.host.rest.interactionReply(i.id, i.token, { type: InteractionResponseType.DeferredMessageUpdate });
    try {
      await this.settle(row, choice, actor);
    } catch (err) {
      this.host.log(`discord: thread choice failed: ${describe(err)}`);
      const m = describe(err).replace(/\s+/g, " ").trim();
      await this.host.rest.rest.post(Routes.webhook(this.host.applicationId, i.token), {
        body: { content: `-# ${m.length > 200 ? `${m.slice(0, 199)}…` : m || "That didn't work."}`, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } },
        auth: false,
      });
    }
  }

  private say(i: APIInteraction, content: string): Promise<unknown> {
    return this.host.rest.interactionReply(i.id, i.token, {
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } },
    });
  }
}

function button(threadId: string, choice: ThreadChoice): APIButtonComponent {
  return { type: ComponentType.Button, style: ButtonStyle.Secondary, label: LABEL[choice], custom_id: `${PREFIX}${threadId}:${CODE[choice]}` };
}

function parse(row: ThreadChoiceRow): Stored | null {
  if (!row.pendingJson) return null;
  try {
    return JSON.parse(row.pendingJson) as Stored;
  } catch {
    return null;
  }
}
