// Discord voice, the daemon's side: when the agent gets a turn (floor.ts), how
// its reply becomes speech and chat posts (speech-text.ts), and a call end to
// end over a fake worker (rooms.ts).

import { describe, expect, test } from "bun:test";
import type { DaemonEvent } from "@teacode/protocol";
import type { Speaker } from "../discord/access.ts";
import { VoiceFloor, type FloorTimers, type HeardLine } from "../discord/voice/floor.ts";
import { inProcessVoiceTransport } from "../discord/voice/host.ts";
import { DEFAULT_VOICE_KNOBS, voiceKnobs } from "../discord/voice/knobs.ts";
import type { DaemonToVoice, VoiceToDaemon } from "../discord/voice/protocol.ts";
import { cutOffNote, VoiceRooms, type CallMember } from "../discord/voice/rooms.ts";
import { isQuietReply, routeForVoice, SpeechChunker, speakable } from "../discord/voice/speech-text.ts";
import { withoutAudioTags } from "../discord/voice/worker/engines.ts";

/** A clock and timers the test moves by hand. */
function manualTimers(): FloorTimers & { advance(ms: number): void; t: number } {
  let t = 0;
  let seq = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  return {
    get t() {
      return t;
    },
    now: () => t,
    set: (fn, ms) => {
      const id = ++seq;
      due.set(id, { at: t + ms, fn });
      return id;
    },
    clear: (h) => void due.delete(h as number),
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
  };
}

describe("the floor", () => {
  const line = (userId: string, text: string, endedAt: number): HeardLine => ({ userId, text, startedAt: endedAt - 1000, endedAt });

  test("a pause after what was said gives the agent one turn with every line since its last", () => {
    const timers = manualTimers();
    const turns: HeardLine[][] = [];
    const floor = new VoiceFloor(() => DEFAULT_VOICE_KNOBS, { turn: (l) => turns.push(l) }, timers);
    floor.speech("a", "start");
    floor.speech("a", "end");
    floor.heard(line("a", "what's the weather like", 0));
    floor.speech("b", "start");
    timers.advance(1000);
    expect(turns).toHaveLength(0); // someone is talking
    floor.speech("b", "end");
    floor.heard(line("b", "and tomorrow too", timers.t));
    timers.advance(DEFAULT_VOICE_KNOBS.replyDelayMs - 1);
    expect(turns).toHaveLength(0);
    timers.advance(1);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.map((l) => l.text)).toEqual(["what's the weather like", "and tomorrow too"]);
  });

  test("never during its own turn, and a one-word line waits for the next", () => {
    const timers = manualTimers();
    const turns: HeardLine[][] = [];
    const floor = new VoiceFloor(() => DEFAULT_VOICE_KNOBS, { turn: (l) => turns.push(l) }, timers);
    floor.heard(line("a", "yeah", 0));
    timers.advance(5000);
    expect(turns).toHaveLength(0);
    floor.turnStarted();
    floor.heard(line("a", "tell me more", timers.t));
    timers.advance(5000);
    expect(turns).toHaveLength(0);
    floor.turnEnded();
    timers.advance(DEFAULT_VOICE_KNOBS.minTurnGapMs);
    expect(turns.map((t) => t.map((l) => l.text))).toEqual([["yeah", "tell me more"]]);
  });

  test("waits for a second speaker's transcription instead of firing immediately on an older pending line", () => {
    const timers = manualTimers();
    const turns: HeardLine[][] = [];
    const floor = new VoiceFloor(() => DEFAULT_VOICE_KNOBS, { turn: (l) => turns.push(l) }, timers);
    floor.speech("a", "start", 0);
    floor.speech("a", "end", 0);
    floor.heard(line("a", "first speaker line", 0));
    floor.speech("b", "start", 300);
    timers.advance(2000);
    // B stops speaking at t=1600 (reported at t=2000 after VAD silence); B's ASR arrives 100ms later.
    floor.speech("b", "end", 1600);
    timers.advance(100);
    expect(turns).toHaveLength(0);
    floor.heard(line("b", "second speaker line", 1600));
    timers.advance(DEFAULT_VOICE_KNOBS.replyDelayMs);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.map((l) => l.text)).toEqual(["first speaker line", "second speaker line"]);
  });
});

describe("speech text", () => {
  const knobs = () => voiceKnobs();

  test("the first sentence goes as soon as it ends; the rest in larger pieces", () => {
    const c = new SpeechChunker(knobs);
    expect(c.push("Sure thing")).toEqual([]);
    expect(c.push(". The meeting moved to Tuesday")).toEqual(["Sure thing. "]);
    expect(c.push(" at three. It's in the big room.")).toEqual([]);
    expect(c.end().join("")).toBe("The meeting moved to Tuesday at three. It's in the big room.");
  });

  test("links, code and addresses go to the chat; the words are said", () => {
    const r = routeForVoice("See [the docs](https://example.com/docs) for it. Run this:\n```sh\nbun test\n```\nThen email me@example.com.");
    expect(r.spoken).toBe("See the docs for it. Run this. Then email.");
    expect(r.chat).toEqual(["[the docs](<https://example.com/docs>)", "```sh\nbun test\n```", "`me@example.com`"]);
  });

  test("markdown comes out and symbols are said as words", () => {
    expect(speakable("**Two** things: 50% faster, e.g. on CPU & GPU.")).toBe("Two things: 50 percent faster, for example on CPU and GPU.");
    expect(speakable("PowerShell equivalent:\n\n")).toBe("PowerShell equivalent");
    expect(speakable("Easiest is slicing,, which copies.")).toBe("Easiest is slicing, which copies.");
    expect(speakable("— the F forces it.")).toBe("the F forces it.");
  });

  test("the quiet marker", () => {
    for (const q of ["(quiet)", "[quiet]", "`(quiet)`", "", "  (Quiet).  ", "(quiet — they are chatting)", "(q quiet — running gag)"]) {
      expect(isQuietReply(q)).toBe(true);
    }
    expect(isQuietReply("Quiet down, everyone, I have news.")).toBe(false);
  });

  test("first chunk cuts early on a clause break; simple method names stay speakable", () => {
    const c = new SpeechChunker(knobs);
    expect(c.push("TCP sets up a reliable connection first, ")).toEqual(["TCP sets up a reliable connection first, "]);
    const r = routeForVoice("Use `my_list.reverse()` to flip it in place.");
    expect(r.spoken).toBe("Use reverse to flip it in place.");
    expect(r.chat).toEqual(["`my_list.reverse()`"]);
    const flags = routeForVoice("Run `Stop-Process -Id 12345 -Force` in PowerShell.");
    expect(flags.spoken).toBe("Run in PowerShell.");
    expect(flags.chat).toEqual(["`Stop-Process -Id 12345 -Force`"]);
  });
});

describe("a call", () => {
  const alice: CallMember = { user: { id: "u-alice", username: "alice", global_name: "Alice" } };
  const bob: CallMember = { user: { id: "u-bob", username: "bob" } };

  function setup(opts: { failJoin?: string } = {}) {
    const timers = manualTimers();
    const toWorker: DaemonToVoice[] = [];
    let reply: (m: VoiceToDaemon) => void = () => {};
    const transport = inProcessVoiceTransport((msg, r) => {
      reply = r;
      toWorker.push(msg);
      if (msg.t === "init") r({ t: "ready", versions: {} });
      if (msg.t === "join" && opts.failJoin) r({ t: "status", guildId: msg.guildId, state: "destroyed", error: opts.failJoin });
    });
    const edits: string[] = [];
    const submitted: { text: string; speaker: string }[] = [];
    const notes: string[] = [];
    const posts: string[] = [];
    const gateway: unknown[] = [];
    const surfaces: string[] = [];
    const speaker = (who: CallMember): Speaker => ({ author: { id: "owner", kind: "owner", name: who.user.global_name ?? who.user.username }, level: "owner" });
    const rooms = new VoiceRooms({
      transport: () => transport,
      init: () => ({ t: "init", runtime: { daveyNode: "x", sherpaJs: "y", opusJs: "z" }, models: {}, knobs: voiceKnobs() }),
      knobs: () => voiceKnobs(),
      botUserId: () => "bot",
      sendGateway: (p) => gateway.push(p),
      speaker: (_g, who) => (who.user.id === "u-stranger" ? null : speaker(who)),
      member: async (_g, id) => (id === "u-bob" ? bob : null),
      submit: async (_s, text, sp) => void submitted.push({ text, speaker: sp.author.name ?? "" }),
      note: async (_s, text) => void notes.push(text),
      setSurface: async (_s, surface) => void surfaces.push(surface),
      post: async (_c, md) => {
        posts.push(md);
        return `m${posts.length}`;
      },
      edit: async (_c, id, md) => void edits.push(`${id} ${md}`),
      elevenLabsKey: () => null,
      log: () => {},
      timers,
    });
    const worker = (m: VoiceToDaemon) => reply(m);
    const engine = (e: DaemonEvent) => rooms.onEngineEvent(e);
    return { rooms, timers, toWorker, worker, engine, submitted, notes, posts, gateway, surfaces, edits };
  }

  test("working sounds: typing while the agent works, one complete cue after a burst of calls, a fail cue at once", async () => {
    const c = setup();
    await c.rooms.join({ guildId: "g", channelId: "vc", sessionId: "s1", mode: "talk" });
    const sfx = () => c.toWorker.filter((m): m is Extract<DaemonToVoice, { t: "sfx" }> => m.t === "sfx").map((m) => m.typing ?? m.cue);
    const tool = (type: "tool.started" | "tool.finished", id: string, status = "running", subagentId?: string) =>
      c.engine({ type, sessionId: "s1", tool: { id, status }, ...(subagentId ? { subagentId } : {}) } as unknown as DaemonEvent);
    c.engine({ type: "turn.started", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    tool("tool.started", "a");
    tool("tool.finished", "a", "completed");
    c.timers.advance(300);
    tool("tool.started", "b");
    tool("tool.finished", "b", "completed");
    // Typing went on once, and stays on between calls (the turn is still working).
    expect(sfx()).toEqual([true]);
    c.timers.advance(DEFAULT_VOICE_KNOBS.completeCueDelayMs);
    expect(sfx()).toEqual([true, "complete"]);
    c.timers.advance(DEFAULT_VOICE_KNOBS.cueGapMs);
    tool("tool.started", "c");
    tool("tool.finished", "c", "failed");
    expect(sfx()).toEqual([true, "complete", "fail"]);
    c.engine({ type: "turn.finished", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    expect(sfx()).toEqual([true, "complete", "fail", false]);
    // A side question (/btw) makes no sound; listening, nothing either.
    tool("tool.started", "d", "running", "btw-1234");
    await c.rooms.setMode("g", "listen");
    tool("tool.started", "e");
    expect(sfx()).toEqual([true, "complete", "fail", false]);
  });

  test("a call that fails while its 'in the call' line is posting says it left, and why", async () => {
    const c = setup({ failJoin: "the codec wouldn't load" });
    await c.rooms.join({ guildId: "g", channelId: "vc", sessionId: "s1", mode: "talk" });
    expect(c.posts[0]).toContain("In the call");
    expect(c.edits).toEqual(["m1 -# \u{1F399}\u{FE0F} Left the call: the codec wouldn't load."]);
    expect(c.rooms.inGuild("g")).toBeNull();
  });

  const said = (msgs: DaemonToVoice[]) => msgs.filter((m): m is Extract<DaemonToVoice, { t: "say" }> => m.t === "say");
  const flush = () => new Promise((r) => setTimeout(r, 0));

  test("what's said goes in as [Name] lines; the streamed reply is spoken, its link posted", async () => {
    const c = setup();
    await c.rooms.join({ guildId: "g", channelId: "vc", sessionId: "s1", mode: "talk" });
    expect(c.toWorker.map((m) => m.t)).toEqual(["init", "join"]);
    expect(c.surfaces).toEqual(["voice"]);
    expect(c.posts[0]).toContain("In the call");
    expect(c.rooms.speaks("s1")).toBe(true);

    c.rooms.voiceState({ guild_id: "g", channel_id: "vc", user_id: "u-alice", member: { user: alice.user } });
    c.worker({ t: "speech", guildId: "g", userId: "u-alice", state: "start", at: 0 });
    c.worker({ t: "speech", guildId: "g", userId: "u-alice", state: "end", at: 1000 });
    c.worker({ t: "utterance", guildId: "g", userId: "u-alice", text: "where are the docs", startedAt: 0, endedAt: 1000, transcribeMs: 100 });
    c.worker({ t: "utterance", guildId: "g", userId: "u-bob", text: "and the code please", startedAt: 0, endedAt: 1000, transcribeMs: 100 });
    c.worker({ t: "utterance", guildId: "g", userId: "u-stranger", text: "hello there friends", startedAt: 0, endedAt: 1000, transcribeMs: 100 });
    await flush();
    c.timers.advance(2000);
    await flush();
    expect(c.submitted).toEqual([{ text: "[Alice] where are the docs\n[bob] and the code please", speaker: "bob" }]);

    c.engine({ type: "turn.started", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r1", displayPath: "", delta: "They're [here](https://x.dev/docs). " } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r1", displayPath: "", delta: "I've put the link in the chat." } as DaemonEvent);
    c.engine({ type: "turn.finished", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    const says = said(c.toWorker);
    expect(says.map((s) => s.text).join(" ").trim()).toBe("They're here. I've put the link in the chat.");
    expect(says.at(-1)!.final).toBe(true);
    expect(c.posts).toContain("[here](<https://x.dev/docs>)");
  });

  test("a quiet reply says nothing; being talked over is noted for the agent; leaving tells the gateway", async () => {
    const c = setup();
    await c.rooms.join({ guildId: "g", channelId: "vc", sessionId: "s1", mode: "talk" });
    c.engine({ type: "turn.started", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r1", displayPath: "", delta: "(qui" } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r1", displayPath: "", delta: "et)" } as DaemonEvent);
    c.engine({ type: "turn.finished", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    expect(said(c.toWorker).filter((s) => s.text)).toEqual([]);

    c.rooms.voiceState({ guild_id: "g", channel_id: "vc", user_id: "u-alice", member: { user: alice.user } });
    c.worker({ t: "bargeIn", guildId: "g", replyId: "t1", userId: "u-alice", spoken: ["One."], unspoken: ["Two."], at: 0, stopMs: 40 });
    await flush();
    expect(c.notes).toEqual([cutOffNote("Alice", ["One."], ["Two."])]);

    expect(await c.rooms.leave("g")).toBe(true);
    expect(c.gateway).toContainEqual({ op: 4, d: { guild_id: "g", channel_id: null, self_mute: false, self_deaf: false } });
    expect(c.surfaces.at(-1)).toBe("discord");
    expect(c.rooms.speaks("s1")).toBe(false);
  });

  test("at the turn's end, only its last message is still to come: what came before and wasn't said yet is passed over", async () => {
    const c = setup();
    await c.rooms.join({ guildId: "g", channelId: "vc", sessionId: "s1", mode: "talk" });
    c.engine({ type: "turn.started", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r1", displayPath: "", delta: "Give me a sec, I'll check. Looking now. " } as DaemonEvent);
    c.engine({ type: "section.updated", sessionId: "s1", section: { id: "r1", content: "Give me a sec, I'll check. Looking now." } } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r2", displayPath: "", delta: "Found it. It's at four. " } as DaemonEvent);
    c.engine({ type: "turn.finished", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    const sent = c.toWorker.filter((m) => m.t === "say" || m.t === "skip");
    const spoken = sent.filter((m): m is Extract<DaemonToVoice, { t: "say" }> => m.t === "say" && Boolean(m.text));
    const r2 = spoken.findIndex((m) => m.text.startsWith("Found it"));
    expect(r2).toBeGreaterThan(0);
    expect(sent).toContainEqual({ t: "skip", guildId: "g", replyId: "t1", index: r2 });
    // The skip goes before the end of the reply.
    expect(sent.at(-1)).toMatchObject({ t: "say", final: true });
  });

  test("a turn of one message skips nothing", async () => {
    const c = setup();
    await c.rooms.join({ guildId: "g", channelId: "vc", sessionId: "s1", mode: "talk" });
    c.engine({ type: "turn.started", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r1", displayPath: "", delta: "Hello there. How are you?" } as DaemonEvent);
    c.engine({ type: "turn.finished", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    expect(c.toWorker.some((m) => m.t === "skip")).toBe(false);
  });

  test("listen mode never speaks", async () => {
    const c = setup();
    await c.rooms.join({ guildId: "g", channelId: "vc", sessionId: "s1", mode: "listen" });
    expect(c.rooms.surfaceFor("s1")).toBe("voice-text");
    c.engine({ type: "turn.started", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    c.engine({ type: "section.delta", sessionId: "s1", sectionId: "r1", displayPath: "", delta: "Hello there, everyone in the call." } as DaemonEvent);
    c.engine({ type: "turn.finished", sessionId: "s1", turnId: "t1" } as DaemonEvent);
    expect(said(c.toWorker)).toEqual([]);
  });
});

describe("audio tags", () => {
  test("reach ElevenLabs as written", () => {
    expect(routeForVoice("[whisper] it's half past four.").spoken).toBe("[whisper] it's half past four.");
    expect(routeForVoice("[laughs] see [the docs](https://example.com)").spoken).toBe("[laughs] see the docs");
  });
  test("come out for a local voice", () => {
    expect(withoutAudioTags("[whisper] it's half past four.")).toBe("it's half past four.");
    expect(withoutAudioTags("well [sighs] fine")).toBe("well fine");
    expect(withoutAudioTags("[whisper]")).toBe("");
  });
});
