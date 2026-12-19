// The daemon's side of Discord voice: which calls the bot is in, and what the
// agent hears and says there. The voice worker (worker/, over host.ts) does the
// audio; this decides when the agent gets a turn (floor.ts), sends what was
// said into the call's session as `[Name] text` lines, and turns the agent's
// streamed reply into speech (speech-text.ts), posting what's better read
// than heard to the call's text chat.
//
// A call's session is its voice channel's text chat (a channel scope, like any
// channel the bot is bound to). In `talk` mode the agent's replies are spoken
// and the Discord adapter doesn't post them; in `listen` mode it only listens
// and answers in the text chat.

import type { DaemonEvent } from "@teacode/protocol";
import type { SessionSurface } from "../../context/system-prompt.ts";
import type { Speaker } from "../access.ts";
import { VoiceFloor, realTimers, type FloorTimers, type HeardLine } from "./floor.ts";
import type { VoiceTransport } from "./host.ts";
import type { VoiceKnobs } from "./knobs.ts";
import type { DaemonToVoice, ElevenLabsVoice, VoiceToDaemon } from "./protocol.ts";
import { isQuietReply, routeForVoice, SpeechChunker } from "./speech-text.ts";

export type VoiceMode = "talk" | "listen";

/** A person in a call, as the gateway's voice states showed them. */
export interface CallMember {
  user: { id: string; username: string; global_name?: string | null; avatar?: string | null; bot?: boolean };
  member?: { nick?: string | null; roles?: string[] } | null;
}

export interface VoiceRoomsHost {
  /** Starts a voice worker. */
  transport(): VoiceTransport;
  /** The worker's init (runtime and models from settings); a string says why voice can't run here. */
  init(): Extract<DaemonToVoice, { t: "init" }> | string;
  knobs(): VoiceKnobs;
  botUserId(): string;
  /** An opcode-4 payload out on the bot's gateway. */
  sendGateway(payload: unknown): void;
  /** Who a person is to teacode (null: no access: what they say isn't heard). */
  speaker(guildId: string, who: CallMember): Speaker | null;
  /** Looks up someone the voice states didn't show. */
  member(guildId: string, userId: string): Promise<CallMember | null>;
  /** What was said, into the session as `speaker` (a turn; `friendGate`: someone in it is a friend). */
  submit(sessionId: string, text: string, speaker: Speaker, friendGate: boolean): Promise<void>;
  /** A fact for the agent's context that doesn't start a turn. */
  note(sessionId: string, text: string): Promise<void>;
  setSurface(sessionId: string, surface: SessionSurface): Promise<void>;
  /** Posts markdown to a channel quietly (no pings); the message id. */
  post(channelId: string, markdown: string): Promise<string | null>;
  edit(channelId: string, messageId: string, markdown: string): Promise<void>;
  /** An ElevenLabs key set on this device (`/clone`, a cloned voice). */
  elevenLabsKey(): string | null;
  /** The saved clone picked to talk in (null: the local voice), for a call starting. */
  pickedVoice?(): ElevenLabsVoice | null;
  /** A clone was made: save it (replacing that person's older one) and pick it. */
  cloned?(made: { userId: string; name: string; voiceId: string }): void;
  log(msg: string): void;
  timers?: FloorTimers;
}

interface Reply {
  turnId: string;
  /** Chunkers per section the turn wrote (a turn can reply, run tools, reply again). */
  sections: Map<string, SpeechChunker>;
  /** Text held back while it might still be the quiet marker. */
  held: Map<string, string>;
  started: boolean;
  said: boolean;
  /** Chunks sent to be said so far. */
  chunks: number;
  /** Each message's first chunk (its index among the reply's). */
  firstChunk: Map<string, number>;
}

interface Room {
  guildId: string;
  /** The voice channel (its text chat is the session's place). */
  channelId: string;
  sessionId: string;
  mode: VoiceMode;
  floor: VoiceFloor;
  members: Map<string, CallMember>;
  state: "connecting" | "ready" | "disconnected" | "destroyed";
  /** The "listening" line in the call's chat. */
  indicator?: string;
  /** The working sounds: the main turn has run a tool (typing until it ends), tools running now, what the worker was last told. */
  working?: boolean;
  running?: Set<string>;
  typing?: boolean;
  completeCue?: unknown;
  lastCueAt?: number;
  /** Why it ended ("left", "moved", "gone" or the reason), once it has. */
  ended?: string;
  leftShown?: boolean;
  reply?: Reply;
  /** The ElevenLabs voice replies are said in (null: the local one). */
  voice: ElevenLabsVoice | null;
  clone?: { cloneId: string; userId: string; name: string; message?: string; seconds: number };
}

const MIC = "\u{1F399}\u{FE0F}";
/** The longest a voice clip is waited for (once the worker is up). */
const CLIP_TIMEOUT_MS = 60_000;

export class VoiceRooms {
  private readonly rooms = new Map<string, Room>();
  private worker: VoiceTransport | null = null;
  private ready: Promise<void> | null = null;
  private replySeq = 0;

  constructor(private readonly host: VoiceRoomsHost) {}

  /** The call a session is in, if any. */
  roomOf(sessionId: string): { guildId: string; channelId: string; mode: VoiceMode } | null {
    for (const r of this.rooms.values()) if (r.sessionId === sessionId) return { guildId: r.guildId, channelId: r.channelId, mode: r.mode };
    return null;
  }

  /** How the session writes: spoken in a call it talks in, typed in one it listens to. */
  surfaceFor(sessionId: string): SessionSurface | null {
    const r = this.roomOf(sessionId);
    return r ? (r.mode === "talk" ? "voice" : "voice-text") : null;
  }

  /** The agent's replies in this session are spoken, not posted. */
  speaks(sessionId: string): boolean {
    return this.roomOf(sessionId)?.mode === "talk";
  }

  inGuild(guildId: string): { channelId: string; sessionId: string; mode: VoiceMode } | null {
    const r = this.rooms.get(guildId);
    return r ? { channelId: r.channelId, sessionId: r.sessionId, mode: r.mode } : null;
  }

  /** Joins (or moves to) a voice channel, or changes the mode of the call it's in. */
  async join(opts: { guildId: string; channelId: string; sessionId: string; mode: VoiceMode }): Promise<void> {
    const existing = this.rooms.get(opts.guildId);
    if (existing && existing.channelId === opts.channelId && existing.sessionId === opts.sessionId) {
      if (existing.mode !== opts.mode) await this.setMode(existing, opts.mode);
      return;
    }
    if (existing) await this.leave(opts.guildId, "moved");
    await this.startWorker();
    const room: Room = {
      ...opts,
      floor: null as unknown as VoiceFloor,
      members: new Map(),
      state: "connecting",
      voice: null,
    };
    room.floor = new VoiceFloor(
      () => this.host.knobs(),
      {
        turn: (lines) => {
          this.host.log(`voice: turn handed over (${lines.length} line(s))`);
          void this.turn(room, lines);
        },
        stalled: (why) => this.host.log(`voice: floor freed itself: ${why}`),
      },
      this.host.timers ?? realTimers,
    );
    this.host.log(`voice: joining ${room.channelId} in ${room.guildId} (${room.mode})`);
    this.rooms.set(opts.guildId, room);
    await this.host.setSurface(room.sessionId, opts.mode === "talk" ? "voice" : "voice-text");
    this.send({ t: "join", guildId: room.guildId, channelId: room.channelId, userId: this.host.botUserId(), mode: room.mode });
    const picked = this.host.pickedVoice?.() ?? null;
    if (picked) this.setVoice(room.guildId, picked);
    room.indicator = (await this.host.post(room.channelId, indicatorText(room)).catch(() => null)) ?? undefined;
    // Gone already (the worker stopped while this was posting): say so on it.
    if (this.rooms.get(opts.guildId) !== room) await this.showLeft(room);
  }

  /** The call's "in the call" line says it left (once, whichever of join and leave gets there first). */
  private async showLeft(room: Room): Promise<void> {
    if (!room.indicator || room.leftShown) return;
    room.leftShown = true;
    await this.host.edit(room.channelId, room.indicator, leftText(room.ended ?? "left")).catch(() => {});
  }

  async leave(guildId: string, why: "left" | "moved" | "gone" = "left", note?: string): Promise<boolean> {
    const room = this.rooms.get(guildId);
    if (room) this.host.log(`voice: leaving ${room.channelId} (${why}${note ? `: ${note}` : ""})`);
    if (!room) return false;
    this.rooms.delete(guildId);
    room.ended = note ?? why;
    room.floor.close();
    this.cancelCue(room);
    if (room.clone) this.send({ t: "cancelClone", guildId, cloneId: room.clone.cloneId });
    this.send({ t: "leave", guildId });
    // The worker leaves through the gateway too; this makes sure, should it be gone.
    this.host.sendGateway({ op: 4, d: { guild_id: guildId, channel_id: null, self_mute: false, self_deaf: false } });
    await this.host.setSurface(room.sessionId, "discord").catch(() => {});
    await this.showLeft(room);
    if (this.rooms.size === 0) this.stopWorker();
    return true;
  }

  async setMode(room: Room | string, mode: VoiceMode): Promise<void> {
    const r = typeof room === "string" ? this.rooms.get(room) : room;
    if (!r || r.mode === mode) return;
    r.mode = mode;
    this.send({ t: "mode", guildId: r.guildId, mode });
    this.updateTyping(r);
    if (mode === "listen" && r.reply) this.send({ t: "hush", guildId: r.guildId, reason: "stopped" });
    await this.host.setSurface(r.sessionId, mode === "talk" ? "voice" : "voice-text");
    if (r.indicator) await this.host.edit(r.channelId, r.indicator, indicatorText(r)).catch(() => {});
  }

  /** Stops the agent talking, if it is. */
  hush(guildId: string): boolean {
    const r = this.rooms.get(guildId);
    if (!r) return false;
    this.send({ t: "hush", guildId, reason: "stopped" });
    return true;
  }

  /** Say replies in an ElevenLabs voice (null: back to the local one). */
  setVoice(guildId: string, voice: ElevenLabsVoice | null): boolean {
    const r = this.rooms.get(guildId);
    if (!r) return false;
    r.voice = voice;
    this.send({ t: "voice", guildId, elevenlabs: voice });
    return true;
  }

  /** `/clone`: gather `seconds` of the user's speech in the call, then clone their voice for the agent. */
  async clone(guildId: string, userId: string, name: string, seconds: number): Promise<string | null> {
    const r = this.rooms.get(guildId);
    if (!r) return "I'm not in a call in this server.";
    const apiKey = this.host.elevenLabsKey();
    if (!apiKey) return "Voice cloning needs an ElevenLabs key: add yours in teacode's Settings, under Voice.";
    if (r.clone) this.send({ t: "cancelClone", guildId, cloneId: r.clone.cloneId });
    const cloneId = `clone-${Date.now().toString(36)}`;
    r.clone = { cloneId, userId, name, seconds };
    this.send({ t: "clone", guildId, userId, name, seconds, apiKey, cloneId });
    r.clone.message = (await this.host.post(r.channelId, cloneText(r.clone, 0, "listening")).catch(() => null)) ?? undefined;
    return null;
  }

  // --- gateway ---------------------------------------------------------------

  /** VOICE_STATE_UPDATE: the bot's own goes to the worker; others' keep who's in the call. */
  voiceState(d: { guild_id?: string; channel_id: string | null; user_id: string; member?: CallMember["member"] & { user?: CallMember["user"] } }): void {
    if (!d.guild_id) return;
    const r = this.rooms.get(d.guild_id);
    if (!r) return;
    if (d.user_id === this.host.botUserId()) {
      this.send({ t: "voiceState", guildId: d.guild_id, data: d });
      // Moved out, or disconnected by someone: the call's over for the agent.
      if (d.channel_id === null && r.state === "ready") void this.leave(d.guild_id, "gone", "disconnected");
      return;
    }
    if (d.channel_id === r.channelId) {
      if (d.member?.user) r.members.set(d.user_id, { user: d.member.user, member: d.member });
    } else if (r.members.has(d.user_id)) {
      r.members.delete(d.user_id);
      r.floor.gone(d.user_id);
      this.send({ t: "userLeft", guildId: d.guild_id, userId: d.user_id });
    }
  }

  voiceServer(d: { guild_id: string }): void {
    if (this.rooms.has(d.guild_id)) this.send({ t: "voiceServer", guildId: d.guild_id, data: d });
  }

  // --- the session's turns -----------------------------------------------------

  onEngineEvent(e: DaemonEvent): void {
    if (!("sessionId" in e)) return;
    const room = [...this.rooms.values()].find((r) => r.sessionId === e.sessionId);
    if (!room) return;
    switch (e.type) {
      case "turn.started":
        if (e.subagentId) return;
        room.floor.turnStarted();
        // An older reply still waiting for its moment is out of date now.
        if (room.reply && !room.reply.started) this.send({ t: "hush", guildId: room.guildId, replyId: room.reply.turnId, reason: "replaced" });
        room.reply = { turnId: e.turnId, sections: new Map(), held: new Map(), started: false, said: false, chunks: 0, firstChunk: new Map() };
        room.working = false;
        return;
      case "tool.started":
        if (e.subagentId?.startsWith("btw-")) return;
        (room.running ??= new Set()).add(e.tool.id);
        if (!e.subagentId) room.working = true;
        // Another call straight after: the cue waits for the end of the burst.
        this.cancelCue(room);
        this.updateTyping(room);
        return;
      case "tool.backgrounded":
        room.running?.delete(e.toolId);
        this.updateTyping(room);
        return;
      case "tool.finished":
        if (e.subagentId?.startsWith("btw-") || !room.running?.delete(e.tool.id)) return;
        if (e.tool.status === "failed") {
          this.cancelCue(room);
          this.cue(room, "fail");
        } else if (e.tool.status === "completed") {
          this.cancelCue(room);
          const timers = this.host.timers ?? realTimers;
          room.completeCue = timers.set(() => {
            room.completeCue = undefined;
            this.cue(room, "complete");
          }, this.host.knobs().completeCueDelayMs);
        }
        this.updateTyping(room);
        return;
      case "section.delta":
        if (e.subagentId || room.mode !== "talk") return;
        this.speak(room, e.sectionId, (c) => c.push(e.delta));
        return;
      case "section.updated":
        if (e.section.subagentId || room.mode !== "talk" || !room.reply?.sections.has(e.section.id)) return;
        this.speak(room, e.section.id, (c) => c.set(e.section.content));
        return;
      case "turn.finished": {
        if (e.subagentId) return;
        const reply = room.reply;
        if (reply && reply.turnId === e.turnId && room.mode === "talk") {
          if (e.stopped) this.send({ t: "hush", guildId: room.guildId, replyId: reply.turnId, reason: "stopped" });
          else {
            for (const id of reply.sections.keys()) this.speak(room, id, (c) => c.end(), true);
            // Only its last message matters now: what came before and hasn't been said yet is passed over.
            const last = [...reply.sections.keys()].at(-1);
            const from = last === undefined ? reply.chunks : (reply.firstChunk.get(last) ?? reply.chunks);
            if (from > 0) this.send({ t: "skip", guildId: room.guildId, replyId: reply.turnId, index: from });
            this.send({ t: "say", guildId: room.guildId, replyId: reply.turnId, text: "", final: true });
          }
        }
        room.floor.turnEnded();
        room.working = false;
        this.updateTyping(room);
        return;
      }
      default:
        return;
    }
  }

  /** Typing while the agent works: from its turn's first tool call to the turn's end, and while any tool runs. */
  private updateTyping(room: Room): void {
    const on = room.mode === "talk" && (room.working === true || (room.running?.size ?? 0) > 0);
    if (on === (room.typing === true)) return;
    room.typing = on;
    this.send({ t: "sfx", guildId: room.guildId, typing: on });
  }

  private cue(room: Room, kind: "complete" | "fail"): void {
    if (room.mode !== "talk" || this.rooms.get(room.guildId) !== room) return;
    const now = (this.host.timers ?? realTimers).now();
    if (room.lastCueAt !== undefined && now - room.lastCueAt < this.host.knobs().cueGapMs) return;
    room.lastCueAt = now;
    this.send({ t: "sfx", guildId: room.guildId, cue: kind });
  }

  private cancelCue(room: Room): void {
    if (room.completeCue === undefined) return;
    (this.host.timers ?? realTimers).clear(room.completeCue);
    room.completeCue = undefined;
  }

  private speak(room: Room, sectionId: string, step: (c: SpeechChunker) => string[], ending = false): void {
    const reply = room.reply;
    if (!reply) return;
    let chunker = reply.sections.get(sectionId);
    if (!chunker) {
      chunker = new SpeechChunker(() => this.host.knobs());
      reply.sections.set(sectionId, chunker);
    }
    for (const chunk of step(chunker)) {
      // "(quiet)" is the agent choosing not to speak: a reply that's just that is never said.
      const text = (reply.held.get(sectionId) ?? "") + chunk;
      if (!ending && !reply.said && isQuietPrefix(text)) {
        reply.held.set(sectionId, text);
        continue;
      }
      reply.held.delete(sectionId);
      if (isQuietReply(text)) continue;
      this.sayChunk(room, reply, sectionId, text);
    }
    if (ending) {
      const rest = reply.held.get(sectionId);
      reply.held.delete(sectionId);
      if (rest && !isQuietReply(rest)) this.sayChunk(room, reply, sectionId, rest);
    }
  }

  private sayChunk(room: Room, reply: Reply, sectionId: string, markdown: string): void {
    const { spoken, chat } = routeForVoice(markdown);
    if (chat.length) void this.host.post(room.channelId, chat.join("\n")).catch((err: unknown) => this.host.log(`voice: posting failed: ${String(err)}`));
    if (!spoken) return;
    reply.said = true;
    if (!reply.firstChunk.has(sectionId)) reply.firstChunk.set(sectionId, reply.chunks);
    reply.chunks++;
    this.send({ t: "say", guildId: room.guildId, replyId: reply.turnId, text: spoken });
  }

  /** What was said since the agent's last turn, in as `[Name] text` lines. */
  private async turn(room: Room, lines: HeardLine[]): Promise<void> {
    const speakers = new Map<string, Speaker>();
    const kept: string[] = [];
    for (const l of lines) {
      const who = room.members.get(l.userId) ?? (await this.host.member(room.guildId, l.userId).catch(() => null));
      if (!who) continue;
      room.members.set(l.userId, who);
      const speaker = this.host.speaker(room.guildId, who);
      if (!speaker) continue;
      speakers.set(l.userId, speaker);
      kept.push(`[${speaker.author.name ?? who.user.username}] ${l.text}`);
    }
    const last = [...lines].reverse().find((l) => speakers.has(l.userId));
    if (!last || !this.rooms.has(room.guildId)) return room.floor.turnEnded();
    const speaker = speakers.get(last.userId)!;
    const friend = [...speakers.values()].some((s) => s.level === "friend");
    try {
      await this.host.submit(room.sessionId, kept.join("\n"), speaker, friend);
    } catch (err) {
      this.host.log(`voice: sending what was said failed: ${err instanceof Error ? err.message : String(err)}`);
      room.floor.turnEnded();
    }
  }

  // --- the worker ---------------------------------------------------------------

  private send(msg: DaemonToVoice): void {
    this.worker?.send(msg);
  }

  private startWorker(): Promise<void> {
    if (this.ready) return this.ready;
    const init = this.host.init();
    if (typeof init === "string") return Promise.reject(new Error(init));
    const worker = this.host.transport();
    this.worker = worker;
    this.ready = new Promise<void>((resolve, reject) => {
      worker.onMessage((msg) => {
        if (msg.t === "ready") resolve();
        else if (msg.t === "initFailed") reject(new Error(`voice couldn't start: ${msg.error}`));
        else this.onWorker(msg);
      });
      worker.onExit((reason) => {
        reject(new Error(reason));
        if (this.worker !== worker) return;
        this.worker = null;
        this.ready = null;
        for (const [clipId, done] of [...this.clips]) done({ t: "clip", clipId, error: reason });
        for (const guildId of [...this.rooms.keys()]) void this.leave(guildId, "gone", reason);
      });
    });
    this.ready.catch(() => {
      if (this.worker === worker) this.stopWorker();
    });
    worker.send(init);
    return this.ready;
  }

  private stopWorker(): void {
    const w = this.worker;
    this.worker = null;
    this.ready = null;
    w?.close();
  }

  /**
   * A voice clip of `text` in the agent's current voice (a clone, else its own),
   * for a voice message. Starts the worker if no call has; stops it again after
   * if none has started since.
   */
  async clip(text: string): Promise<{ ogg: Uint8Array; durationSecs: number; waveform: string }> {
    await this.startWorker();
    const clipId = `clip-${++this.clipSeq}`;
    try {
      return await new Promise((resolve, reject) => {
        const timers = this.host.timers ?? realTimers;
        const timer = timers.set(() => {
          this.clips.delete(clipId);
          reject(new Error("the voice took too long"));
        }, CLIP_TIMEOUT_MS);
        this.clips.set(clipId, (msg) => {
          timers.clear(timer);
          this.clips.delete(clipId);
          if (msg.error || !msg.ogg) return reject(new Error(msg.error ?? "no clip was made"));
          resolve({ ogg: new Uint8Array(Buffer.from(msg.ogg, "base64")), durationSecs: msg.durationSecs ?? 0, waveform: msg.waveform ?? "" });
        });
        this.send({ t: "clip", clipId, text, elevenlabs: this.host.pickedVoice?.() ?? null });
      });
    } finally {
      if (this.rooms.size === 0 && this.clips.size === 0) this.stopWorker();
    }
  }

  private clipSeq = 0;
  private readonly clips = new Map<string, (msg: Extract<VoiceToDaemon, { t: "clip" }>) => void>();

  /** Leave every call and stop the worker (the bot is stopping). */
  async stop(): Promise<void> {
    for (const guildId of [...this.rooms.keys()]) await this.leave(guildId, "gone");
    this.stopWorker();
  }

  private onWorker(msg: VoiceToDaemon): void {
    if (msg.t === "log") return this.host.log(`voice: ${msg.msg}`);
    if (msg.t === "ready" || msg.t === "initFailed") return;
    if (msg.t === "clip") return this.clips.get(msg.clipId)?.(msg);
    const room = this.rooms.get(msg.guildId);
    if (msg.t === "gateway") return this.host.sendGateway(msg.payload);
    if (!room) return;
    switch (msg.t) {
      case "status":
        if (room.state !== msg.state) this.host.log(`voice: connection ${msg.state}${msg.error ? `: ${msg.error}` : ""}`);
        room.state = msg.state;
        if (msg.state === "destroyed" && this.rooms.get(room.guildId) === room) void this.leave(room.guildId, "gone", msg.error);
        return;
      case "speech":
        room.floor.speech(msg.userId, msg.state, msg.at);
        if (msg.state === "end") this.host.log(`voice: ${msg.userId} stopped talking; ${room.floor.describe()}`);
        return;
      case "utterance":
        this.host.log(`voice: heard ${msg.userId} (${msg.text.trim().length} chars)`);
        if (msg.text.trim()) room.floor.heard({ userId: msg.userId, text: msg.text.trim(), startedAt: msg.startedAt, endedAt: msg.endedAt });
        return;
      case "playing":
        if (room.reply?.turnId === msg.replyId) room.reply.started = true;
        return;
      case "said":
        return;
      case "bargeIn": {
        const name = room.members.get(msg.userId);
        const who = name ? (name.member?.nick || name.user.global_name || name.user.username) : "someone";
        void this.host.note(room.sessionId, cutOffNote(who, msg.spoken, msg.unspoken)).catch(() => {});
        return;
      }
      case "dropped":
        if (msg.unspoken.length && msg.reason !== "replaced") {
          void this.host.note(room.sessionId, `Your last reply wasn't said aloud (${msg.reason === "stale" ? "the moment passed" : "it was stopped"}): "${msg.unspoken.join(" ")}"`).catch(() => {});
        }
        return;
      case "clone":
        void this.onClone(room, msg);
        return;
    }
  }

  private async onClone(room: Room, msg: Extract<VoiceToDaemon, { t: "clone" }>): Promise<void> {
    const c = room.clone;
    if (!c || c.cloneId !== msg.cloneId) return;
    if (msg.state === "done" && msg.voiceId) {
      room.clone = undefined;
      this.host.cloned?.({ userId: c.userId, name: c.name, voiceId: msg.voiceId });
      const key = this.host.elevenLabsKey();
      if (key) this.setVoice(room.guildId, { apiKey: key, voiceId: msg.voiceId });
    } else if (msg.state === "failed") room.clone = undefined;
    if (c.message) await this.host.edit(room.channelId, c.message, cloneText(c, msg.seconds ?? 0, msg.state, msg.error)).catch(() => {});
  }
}

function leftText(why: string): string {
  const tail = why === "left" || why === "gone" ? "" : why === "moved" ? " (moved to another)" : `: ${why}`;
  return `-# ${MIC} Left the call${tail}.`;
}

function indicatorText(r: Room): string {
  return r.mode === "talk"
    ? `-# ${MIC} In the call: listening (what's said is transcribed into this chat's session) and talking. Links and code go here.`
    : `-# ${MIC} In the call: listening (what's said is transcribed into this chat's session). Replies come here as text.`;
}

function cloneText(c: NonNullable<Room["clone"]>, seconds: number, state: string, error?: string): string {
  switch (state) {
    case "listening":
      return `-# Cloning ${c.name}'s voice: ${Math.floor(seconds)} of ${c.seconds} seconds of their speech so far.`;
    case "making":
      return `-# Cloning ${c.name}'s voice: making it from ${Math.floor(seconds)} seconds of speech…`;
    case "done":
      return `-# Saved ${c.name}'s voice, and speaking in it now. \`/voice switch\` changes voice.`;
    default:
      return `-# Cloning ${c.name}'s voice failed${error ? `: ${error}` : ""}.`;
  }
}

/** Text that may still turn out to be just the quiet marker ("(quiet)" arrives a piece at a time). */
function isQuietPrefix(text: string): boolean {
  const t = text.trim().replace(/^[`"'\s*]+|[`"'\s*]+$/g, "");
  if (isQuietReply(t)) return true;
  if (t.length < 24 && /^[([]\s*[a-z ]*$/i.test(t)) return true;
  return t.length < 80 && /^[([]\s*(?:q\s+)?(quiet|silence|silent|stay|no reply|pass)\b[^)\]]*$/i.test(t);
}

/** What the agent is told when someone talks over it. */
export function cutOffNote(who: string, spoken: string[], unspoken: string[]): string {
  const said = spoken.join(" ").trim();
  const left = unspoken.join(" ").trim();
  return `${who} talked over you and you stopped. ${said ? `You got as far as: "${said}".` : "You hadn't said anything yet."}${left ? ` Not said: "${left}".` : ""}`;
}
