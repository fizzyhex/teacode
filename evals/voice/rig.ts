// The voice measurement rig: a whole call without Discord. People's speech is
// fed in on a fake voice link in real time (lines rendered by the voice model,
// or WAV files), through the real worker core (VAD, recogniser, speech) and
// the real daemon side (rooms.ts: the floor, the chunker, routing to chat),
// with the agent's turns from a real model (any OpenAI-compatible server) or
// a scripted one. It records what came out, when, and reports:
//
//   - end of speech → agent's audio (per turn the agent spoke in)
//   - interruptions (the agent starting to talk while someone is talking)
//   - barge-in stop time (someone talks over it → its audio stops)
//   - what went to the chat instead of being said
//
//   bun evals/voice/rig.ts [--home <teacode home with voice installed>] \
//       [--model-url http://127.0.0.1:18451/v1 --model <id> [--reasoning medium]] \
//       [--scenario all|chat|barge-in|links|wavs] [--wav <user>=<file>@<ms> ...] \
//       [--knob replyDelayMs=200 ...] [--json out.json]
//
// Without --home it runs on stand-in engines (tones for speech, a scripted
// recogniser): that measures the turn-taking alone. Without --model-url the
// agent's replies are scripted (fixed text after a fixed delay).

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonEvent } from "../../packages/protocol/src/index.ts";
import { voiceSystemPrompt } from "../../packages/daemon/src/context/system-prompt.ts";
import { inProcessVoiceTransport } from "../../packages/daemon/src/discord/voice/host.ts";
import { voiceKnobs, type VoiceKnobs } from "../../packages/daemon/src/discord/voice/knobs.ts";
import { DEFAULT_VOICE_MODELS } from "../../packages/daemon/src/discord/voice/models.ts";
import type { DaemonToVoice, VoiceToDaemon } from "../../packages/daemon/src/discord/voice/protocol.ts";
import { VoiceRooms, type CallMember } from "../../packages/daemon/src/discord/voice/rooms.ts";
import { modelFiles, runtimePaths } from "../../packages/daemon/src/discord/voice/runtime.ts";
import { isQuietReply } from "../../packages/daemon/src/discord/voice/speech-text.ts";
import { energyVad, lineTone, scriptedAsr, tone, toneTts } from "../../packages/daemon/src/discord/voice/testing/fakes.ts";
import { VoiceCore, type VoiceLink } from "../../packages/daemon/src/discord/voice/worker/core.ts";
import { DISCORD_RATE, FRAME_SAMPLES, readWav, resample, stereoInt16ToMono, wavFile, type Engines } from "../../packages/daemon/src/discord/voice/worker/engines.ts";
import { loadSherpa, sherpaAsr, sherpaTts, sherpaVad } from "../../packages/daemon/src/discord/voice/worker/sherpa.ts";

// --- arguments ------------------------------------------------------------------

const args = process.argv.slice(2);
const all = (n: string) => args.flatMap((a, i) => (a === `--${n}` ? [args[i + 1]!] : []));
const one = (n: string) => all(n)[0];
const home = one("home");
const modelUrl = one("model-url")?.replace(/\/+$/, "");
const modelId = one("model");
const reasoning = one("reasoning") ?? "medium";
const setArg = one("set"); // "dev" | "heldout" | "all"
const scenarioArg = one("scenario") ?? (all("wav").length ? "wavs" : setArg ? undefined : "all");
const knobOverrides = Object.fromEntries(all("knob").map((kv) => [kv.split("=")[0]!, Number(kv.split("=")[1])]));
const knobs: VoiceKnobs = voiceKnobs(knobOverrides);
const jsonOut = one("json");
const cacheDir = one("cache-dir");

// --- scenarios -------------------------------------------------------------------

interface Line {
  user: string;
  /** Said by the rig's voice (or a tone, on stand-in engines). */
  text?: string;
  /** Or this recording. */
  wav?: string;
  /** Starts this long after the previous line(s) end. */
  gapMs?: number;
  /** Starts this long after the previous line STARTED (for simultaneous overlap). */
  overlapMs?: number;
  /** Or: starts this long after the agent's audio next starts (barge-in). */
  afterAgentMs?: number;
  /** Or: starts this long after the agent finishes its next turn + playback (follow-up / correction). */
  afterAgentDoneMs?: number;
}

interface Scenario {
  name: string;
  split: "dev" | "heldout";
  lines: Line[];
  /** The scripted agent's replies, in turn order (no --model-url). */
  replies: string[];
  /** How long the call runs after the last line. */
  tailMs: number;
}

const SCENARIOS: Scenario[] = [
  // --- dev set (10 scenarios) ---
  {
    name: "chat",
    split: "dev",
    lines: [
      { user: "alice", text: "Hey, did anyone see the release notes for the new build?" },
      { user: "bob", text: "Not yet. What changed in it?", gapMs: 500 },
      { user: "alice", text: "Mostly the faster startup, I think.", gapMs: 6_000 },
    ],
    replies: ["I read them this morning. The big one is startup, it's about twice as fast now.", "(quiet)"],
    tailMs: 12_000,
  },
  {
    name: "barge-in",
    split: "dev",
    lines: [
      { user: "alice", text: "Can you explain how the sandbox keeps files safe, in some detail?" },
      { user: "bob", text: "Sorry, hold on a second, someone's at the door.", afterAgentMs: 1_500 },
    ],
    replies: [
      "Sure. The sandbox runs each session in its own space. It can only see the folder you gave it. Anything outside that is hidden. Network access is asked for per site, and you can take it back any time.",
      "No problem, take your time.",
    ],
    tailMs: 12_000,
  },
  {
    name: "links",
    split: "dev",
    lines: [{ user: "alice", text: "Could you send me the link to the Bun documentation, and the command to run the tests?" }],
    replies: ["Sure, here's [the Bun docs](https://bun.sh/docs). And to run the tests:\n```sh\nbun test\n```\nI've put both in the chat."],
    tailMs: 12_000,
  },
  {
    name: "friends-chat",
    split: "dev",
    lines: [
      { user: "alice", text: "Are we still grabbing Thai food tonight or did we switch to ramen?" },
      { user: "bob", text: "Ramen sounds way better, it's freezing outside.", gapMs: 400 },
      { user: "charlie", text: "Works for me. Should we meet at seven or seven thirty?", gapMs: 3_500 },
      { user: "alice", text: "Seven thirty gives me time to walk the dog first.", gapMs: 400 },
      { user: "bob", text: "Cool, I'll grab us a table if I get there early.", gapMs: 3_500 },
    ],
    replies: ["(quiet)", "(quiet)", "(quiet)"],
    tailMs: 8_000,
  },
  {
    name: "direct-question",
    split: "dev",
    lines: [
      { user: "alice", text: "Wait, I always mix these two up." },
      { user: "alice", text: "Hey teapilot, what's the actual difference between TCP and UDP?", gapMs: 400 },
    ],
    replies: ["TCP checks that every packet arrives and puts them in order, so it's reliable. UDP just sends them as fast as it can without checking, which is great for calls and games."],
    tailMs: 12_000,
  },
  {
    name: "follow-up",
    split: "dev",
    lines: [
      { user: "alice", text: "How do I see what's using port three thousand on Windows?" },
      { user: "alice", text: "Got it, and once I have the process ID, how do I kill it?", afterAgentDoneMs: 800 },
    ],
    replies: [
      "Run `netstat -ano | findstr :3000` in PowerShell, I've dropped it in the chat. The last number on the line is the process ID.",
      "Run `taskkill /PID <id> /F`, also in the chat now.",
    ],
    tailMs: 12_000,
  },
  {
    name: "overlap",
    split: "dev",
    lines: [
      { user: "alice", text: "I think we should just use SQLite for the prototype, it's zero setup and fast enough." },
      { user: "bob", text: "Wait, no, if we need full text search later we might regret not starting with Postgres.", overlapMs: 1_200 },
      { user: "charlie", text: "Hold on, you two talked at the same time. Teapilot, does SQLite even have decent full text search?", gapMs: 300 },
    ],
    replies: ["Yeah, SQLite has FTS5 built in, and it's plenty fast for a prototype. You only really need Postgres if you're doing heavy concurrent writes or custom ranking."],
    tailMs: 12_000,
  },
  {
    name: "monologue",
    split: "dev",
    lines: [
      {
        user: "alice",
        text: "So I've been chasing this weird bug all afternoon where the dashboard shows yesterday's numbers right after you log in, even though the database definitely has today's rows. If you hit refresh once it fixes itself, and it never happens in incognito mode. I cleared local storage and it still did it, which makes me think it's not my frontend state. Does that sound more like a browser cache header issue or a service worker?",
      },
    ],
    replies: ["Sounds more like a browser cache header, or a stale-while-revalidate service worker. Check the network tab on that first load to see if it says from disk cache or from service worker."],
    tailMs: 12_000,
  },
  {
    name: "banter",
    split: "dev",
    lines: [
      { user: "alice", text: "I just spent two hours debugging a bug that turned out to be a missing comma in a config file." },
      { user: "bob", text: "Classic. Still better than last week when you were editing the wrong repo for an hour.", gapMs: 400 },
      { user: "alice", text: "Hey teapilot, back me up here, that happens to everyone, right?", gapMs: 500 },
    ],
    replies: ["Oh, hundred percent. If you haven't edited the wrong repo at least once, you haven't been coding long enough."],
    tailMs: 12_000,
  },
  {
    name: "correction",
    split: "dev",
    lines: [
      { user: "alice", text: "How do I reverse a list in Python?" },
      { user: "alice", text: "No, I meant in place without making a copy.", afterAgentDoneMs: 700 },
    ],
    replies: [
      "You can slice it with `[::-1]` or use `reversed()`, I put both in the chat.",
      "Ah, then call `.reverse()` on the list itself, I've dropped that in the chat too.",
    ],
    tailMs: 12_000,
  },

  // --- held-out set (3 scenarios; frozen, never tuned on) ---
  {
    name: "heldout-chat",
    split: "heldout",
    lines: [
      { user: "maya", text: "Did you end up watching that sci-fi movie over the weekend?" },
      { user: "sam", text: "Yeah, Saturday night. The first half was great, the ending dragged a bit though.", gapMs: 400 },
      { user: "maya", text: "That's what everyone keeps saying. Also did your sister finish moving into her new place?", gapMs: 3_500 },
      { user: "sam", text: "Mostly, she just has a pile of boxes left in the living room.", gapMs: 400 },
    ],
    replies: ["(quiet)", "(quiet)"],
    tailMs: 8_000,
  },
  {
    name: "heldout-command",
    split: "heldout",
    lines: [
      { user: "sam", text: "Hey, what's the git command to undo my last commit without losing my edits, and can you drop a link to the git reset docs?" },
    ],
    replies: ["Run `git reset --soft HEAD~1`, and here's [the git reset docs](https://git-scm.com/docs/git-reset). Both are in the chat."],
    tailMs: 12_000,
  },
  {
    name: "heldout-correction",
    split: "heldout",
    lines: [
      { user: "maya", text: "Quick one, what's the default port for Postgres?" },
      { user: "maya", text: "Oh sorry, no, I meant Redis, not Postgres.", afterAgentDoneMs: 700 },
    ],
    replies: ["Five four three two.", "Ah, Redis is six three seven nine."],
    tailMs: 12_000,
  },
];

function scenarios(): Scenario[] {
  if (scenarioArg === "wavs") {
    const lines: Line[] = all("wav").map((spec) => {
      const [user, rest] = spec.split("=");
      const [file, at] = rest!.split("@");
      return { user: user!, wav: file!, gapMs: Number(at ?? 0) };
    });
    return [{ name: "wavs", split: "dev", lines, replies: ["Got it."], tailMs: 10_000 }];
  }
  if (setArg) {
    if (setArg === "all") return SCENARIOS;
    return SCENARIOS.filter((s) => s.split === setArg);
  }
  return scenarioArg === "all" ? SCENARIOS : SCENARIOS.filter((s) => s.name === scenarioArg);
}

// --- engines -----------------------------------------------------------------------

const allLines = SCENARIOS.flatMap((s) => s.lines.map((l) => l.text ?? ""));

async function engines(): Promise<{ engines: Engines; real: boolean }> {
  if (!home) {
    return {
      engines: {
        vad: energyVad({ minSpeechMs: () => knobs.vadMinSpeechMs, minSilenceMs: () => knobs.vadMinSilenceMs }),
        asr: scriptedAsr({ lines: allLines, delayMs: 80 }),
        tts: toneTts({ firstMs: 300 }),
      },
      real: false,
    };
  }
  const runtime = runtimePaths(home);
  if (!runtime) throw new Error(`voice isn't installed in ${home}`);
  process.env.TEACODE_DAVEY_NODE = runtime.daveyNode;
  const sherpa = loadSherpa(runtime.sherpaJs);
  const vad = modelFiles(home, DEFAULT_VOICE_MODELS.vad)!;
  const asrId = one("asr") ?? DEFAULT_VOICE_MODELS.asr;
  const ttsId = one("tts") ?? DEFAULT_VOICE_MODELS.tts;
  const asr = modelFiles(home, asrId);
  const tts = modelFiles(home, ttsId);
  if (!asr || !tts) throw new Error(`${asrId} or ${ttsId} isn't installed in ${home}`);
  const threads = Number(one("threads") ?? 2);
  return {
    engines: { vad: sherpaVad(sherpa, vad.path, () => knobs), asr: await sherpaAsr(sherpa, asr.path, threads), tts: await sherpaTts(sherpa, tts.path, threads) },
    real: true,
  };
}

/** A line's audio as it reaches Discord: mono 48 kHz. */
async function lineAudio(line: Line, e: Engines, real: boolean): Promise<Float32Array> {
  if (line.wav) {
    const w = readWav(readFileSync(line.wav));
    return resample(w.samples, w.sampleRate, DISCORD_RATE);
  }
  const text = line.text ?? "";
  if (!real) {
    // A tone the scripted recogniser reads back as this line, about as long as saying it.
    const ms = Math.max(800, text.length * 55);
    const pad = new Float32Array(DISCORD_RATE / 10);
    return Float32Array.from([...pad, ...tone(lineTone(allLines.indexOf(text)), Math.round((ms / 1000) * DISCORD_RATE), DISCORD_RATE), ...pad]);
  }
  const ttsId = one("tts") ?? DEFAULT_VOICE_MODELS.tts;
  const cachePath = cacheDir ? join(cacheDir, `${createHash("sha256").update(`${ttsId}\0${text}`).digest("hex").slice(0, 16)}.wav`) : null;
  if (cachePath && existsSync(cachePath)) {
    const w = readWav(readFileSync(cachePath));
    return resample(w.samples, w.sampleRate, DISCORD_RATE);
  }
  const parts: Float32Array[] = [];
  await e.tts!.synth(text, (s) => parts.push(s), new AbortController().signal);
  const joined = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    joined.set(p, o);
    o += p.length;
  }
  const out = resample(joined, e.tts!.sampleRate, DISCORD_RATE);
  if (cachePath) {
    mkdirSync(cacheDir!, { recursive: true });
    writeFileSync(cachePath, wavFile(out, DISCORD_RATE));
  }
  return out;
}

// --- the fake link ---------------------------------------------------------------

class RigLink implements VoiceLink {
  private audioCb: (userId: string, mono: Float32Array) => void = () => {};
  /** The agent's audible frames' times (ms since start). */
  readonly agentFrames: number[] = [];
  constructor(private readonly clock: () => number) {}
  onAudio(cb: (userId: string, mono48k: Float32Array) => void): void {
    this.audioCb = cb;
  }
  feed(userId: string, mono: Float32Array): void {
    this.audioCb(userId, mono);
  }
  frame(pcm: Buffer): void {
    const mono = stereoInt16ToMono(pcm);
    let peak = 0;
    for (const s of mono) peak = Math.max(peak, Math.abs(s));
    if (peak > 0.01) this.agentFrames.push(this.clock());
  }
  silence(): void {}
  speaking(): void {}
  destroy(): void {}
}

// --- the model -----------------------------------------------------------------------

interface Msg {
  role: "system" | "user" | "assistant";
  content: string;
}

async function* streamModel(messages: Msg[]): AsyncGenerator<string> {
  const res = await fetch(`${modelUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: modelId, messages, stream: true, reasoning_effort: reasoning }),
  });
  if (!res.ok || !res.body) throw new Error(`model: ${res.status} ${await res.text()}`);
  const dec = new TextDecoder();
  let buf = "";
  for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(piece, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      const choice = (JSON.parse(data) as { choices?: { delta?: { content?: string; tool_calls?: { function?: { name?: string } }[] }; finish_reason?: string }[] }).choices?.[0];
      if (choice?.delta?.content) yield choice.delta.content;
      // The rig has no tools: a call is shown, not run.
      for (const call of choice?.delta?.tool_calls ?? []) if (call.function?.name) console.log(`  (the model called a tool: ${call.function.name})`);
      if (choice?.finish_reason && choice.finish_reason !== "stop") console.log(`  (finished: ${choice.finish_reason})`);
    }
  }
}

async function* scripted(text: string): AsyncGenerator<string> {
  await Bun.sleep(600); // first token
  for (const word of text.split(/(?<=\s)/)) {
    yield word;
    await Bun.sleep(15);
  }
}

// --- one run ---------------------------------------------------------------------------

interface TurnReport {
  turnId: string;
  at: number;
  heard: string;
  reply: string;
  spoken: string[];
  chat: string[];
  quiet: boolean;
  firstTokenMs: number | null;
  doneMs: number;
}

interface Report {
  scenario: string;
  split: "dev" | "heldout";
  engines: "real" | "stand-in";
  model: string;
  turns: TurnReport[];
  /** Per spoken reply: the last human speech end before it → its first audio. */
  responseMs: number[];
  interruptions: { at: number; user: string }[];
  bargeIns: { at: number; user: string; stopMs: number; measuredStopMs: number | null }[];
  chat: string[];
  utterances: { user: string; text: string; transcribeMs: number }[];
  quietTurns: number;
}

async function run(s: Scenario, e: Engines, real: boolean): Promise<Report> {
  const t0 = performance.now();
  const clock = () => Math.round(performance.now() - t0);
  const link = new RigLink(clock);
  let core: VoiceCore | null = null;
  const fromWorker: (VoiceToDaemon & { got: number })[] = [];
  const spokenByReply = new Map<string, string[]>();
  const finishedReplies = new Set<string>();
  let toDaemon: (m: VoiceToDaemon) => void = () => {};
  const transport = inProcessVoiceTransport((msg: DaemonToVoice, reply) => {
    toDaemon = reply;
    if (msg.t === "init") return reply({ t: "ready", versions: {} });
    if (msg.t === "join") {
      core = new VoiceCore({
        guildId: msg.guildId,
        link,
        engines: e,
        knobs,
        mode: msg.mode,
        send: (m) => {
          fromWorker.push({ ...m, got: clock() });
          if (m.t === "said" || m.t === "dropped") finishedReplies.add(m.replyId);
          reply(m);
        },
      });
      return;
    }
    if (!core) return;
    if (msg.t === "say") {
      if (msg.text.trim()) {
        const arr = spokenByReply.get(msg.replyId) ?? [];
        arr.push(msg.text.trim());
        spokenByReply.set(msg.replyId, arr);
      }
      core.say(msg.replyId, msg.text, Boolean(msg.final));
    } else if (msg.t === "hush") core.hush(msg.replyId, msg.reason);
    else if (msg.t === "leave") core.destroy();
  });
  void toDaemon;

  const members: Record<string, CallMember> = {};
  for (const l of s.lines) members[l.user] ??= { user: { id: l.user, username: l.user, global_name: l.user[0]!.toUpperCase() + l.user.slice(1) } };
  const history: Msg[] = [{ role: "system", content: voiceSystemPrompt("voice", false) }];
  const report: Report = {
    scenario: s.name,
    split: s.split,
    engines: real ? "real" : "stand-in",
    model: modelUrl ? `${modelId} (${reasoning})` : "scripted",
    turns: [],
    responseMs: [],
    interruptions: [],
    bargeIns: [],
    chat: [],
    utterances: [],
    quietTurns: 0,
  };
  let replyIndex = 0;
  let turnSeq = 0;
  let activeTurnChat: string[] = [];
  const rooms: VoiceRooms = new VoiceRooms({
    transport: () => transport,
    init: () => ({ t: "init", runtime: { daveyNode: "", sherpaJs: "", opusJs: "" }, models: {}, knobs }),
    knobs: () => knobs,
    botUserId: () => "bot",
    sendGateway: () => {},
    speaker: (_g, who) => ({ author: { id: "owner", kind: "owner", name: who.user.global_name ?? who.user.username }, level: "owner" }),
    member: async (_g, id) => members[id] ?? null,
    submit: async (sessionId, text) => {
      history.push({ role: "user", content: text });
      const turnId = `t${++turnSeq}`;
      const started = clock();
      const turnChat: string[] = [];
      activeTurnChat = turnChat;
      const engine = (ev: Record<string, unknown>) => rooms.onEngineEvent({ sessionId, ...ev } as unknown as DaemonEvent);
      void (async () => {
        engine({ type: "turn.started", turnId });
        let out = "";
        let first: number | null = null;
        const stream = modelUrl ? streamModel(history) : scripted(s.replies[replyIndex++] ?? "(quiet)");
        for await (const delta of stream) {
          first ??= clock() - started;
          out += delta;
          engine({ type: "section.delta", sectionId: `${turnId}-r`, displayPath: "", delta });
        }
        history.push({ role: "assistant", content: out });
        engine({ type: "turn.finished", turnId });
        report.turns.push({
          turnId,
          at: started,
          heard: text,
          reply: out,
          spoken: spokenByReply.get(turnId) ?? [],
          chat: turnChat,
          quiet: isQuietReply(out),
          firstTokenMs: first,
          doneMs: clock() - started,
        });
      })().catch((err: unknown) => {
        console.error(`model failed: ${err instanceof Error ? err.message : String(err)}`);
        engine({ type: "turn.finished", turnId, error: String(err) });
      });
    },
    note: async (_s, text) => void history.push({ role: "user", content: `(note: ${text})` }),
    setSurface: async () => {},
    post: async (_c, md) => {
      // The "in the call" line isn't the agent's.
      if (!md.startsWith("-# ")) {
        report.chat.push(md);
        activeTurnChat.push(md);
      }
      return `m${report.chat.length}`;
    },
    edit: async () => {},
    elevenLabsKey: () => null,
    log: () => {},
  });
  await rooms.join({ guildId: "g", channelId: "vc", sessionId: "rig", mode: "talk" });
  for (const user of Object.keys(members)) rooms.voiceState({ guild_id: "g", channel_id: "vc", user_id: user, member: { user: members[user]!.user } });

  // Render the lines, then play them on the 20 ms clock (supporting simultaneous overlap).
  const audio = await Promise.all(s.lines.map((l) => lineAudio(l, e, real)));
  const human: { user: string; from: number; to: number }[] = [];
  const inFlight: Promise<void>[] = [];
  const startLine = (user: string, samples: Float32Array) => {
    const entry = { user, from: clock(), to: Infinity };
    human.push(entry);
    const p = (async () => {
      const from = entry.from;
      for (let o = 0, k = 0; o < samples.length; o += FRAME_SAMPLES, k++) {
        while (clock() < from + k * 20) await Bun.sleep(2);
        link.feed(user, samples.subarray(o, o + FRAME_SAMPLES));
      }
      entry.to = clock();
    })();
    inFlight.push(p);
    return p;
  };

  let nextAt = clock() + 300;
  for (let i = 0; i < s.lines.length; i++) {
    const line = s.lines[i]!;
    if (line.overlapMs !== undefined && i > 0) {
      // Start overlapping while the previous line is still playing.
      nextAt = human[i - 1]!.from + line.overlapMs;
      while (clock() < nextAt) await Bun.sleep(5);
      void startLine(line.user, audio[i]!);
      continue;
    }
    // Wait for all currently playing human lines to finish before scheduling non-overlapping lines.
    if (inFlight.length > 0) {
      await Promise.all(inFlight);
      inFlight.length = 0;
    }
    if (line.afterAgentMs !== undefined) {
      const agentStartBefore = link.agentFrames.length;
      const deadline = clock() + 60_000;
      while (link.agentFrames.length === agentStartBefore && clock() < deadline) await Bun.sleep(10);
      nextAt = (link.agentFrames[agentStartBefore] ?? clock()) + line.afterAgentMs;
    } else if (line.afterAgentDoneMs !== undefined) {
      const turnsBefore = report.turns.length;
      const deadline = clock() + 30_000;
      while (report.turns.length === turnsBefore && clock() < deadline) await Bun.sleep(20);
      const lastTurn = report.turns.at(-1);
      if (lastTurn && !lastTurn.quiet) {
        const speakDeadline = clock() + 30_000;
        while (!finishedReplies.has(lastTurn.turnId) && clock() < speakDeadline) await Bun.sleep(20);
      }
      nextAt = clock() + line.afterAgentDoneMs;
    } else if (i > 0) {
      const lastEnd = Math.max(...human.map((h) => h.to));
      nextAt = lastEnd + (line.gapMs ?? 500);
    } else {
      nextAt += line.gapMs ?? 0;
    }
    while (clock() < nextAt) await Bun.sleep(5);
    const p = startLine(line.user, audio[i]!);
    // If the next line overlaps this one, don't await this one yet.
    if (s.lines[i + 1]?.overlapMs === undefined) {
      await p;
      inFlight.length = 0;
    }
  }
  if (inFlight.length > 0) await Promise.all(inFlight);
  const end = clock() + s.tailMs;
  while (clock() < end) await Bun.sleep(50);
  await rooms.leave("g");

  // --- what happened ---
  const frames = link.agentFrames;
  const bursts: { from: number; to: number }[] = [];
  for (const f of frames) {
    const last = bursts.at(-1);
    if (last && f - last.to <= 200) last.to = f + 20;
    else bursts.push({ from: f, to: f + 20 });
  }
  // Speech as the voice detector heard it (the audio fed in has silence at its ends).
  const since = (at: number) => Math.round(at - performance.timeOrigin - t0);
  const spoke: { user: string; from: number; to: number }[] = [];
  for (const m of fromWorker) {
    if (m.t !== "speech") continue;
    if (m.state === "start") spoke.push({ user: m.userId, from: since(m.at), to: Infinity });
    else {
      const open = spoke.filter((x) => x.user === m.userId && x.to === Infinity).at(-1);
      if (open) open.to = since(m.at);
    }
  }
  const replyStarts = fromWorker.filter((m) => m.t === "playing" && m.state === "start" && m.chunk === 0);
  for (const r of replyStarts) {
    const at = since((r as { at: number }).at);
    const heardEnd = Math.max(...spoke.filter((h) => h.to <= at).map((h) => h.to));
    const firstFrame = frames.find((f) => f >= at - 5) ?? null;
    if (Number.isFinite(heardEnd) && firstFrame !== null) report.responseMs.push(firstFrame - heardEnd);
  }
  for (const b of bursts) {
    const over = spoke.find((h) => b.from > h.from && b.from < h.to);
    if (over) report.interruptions.push({ at: b.from, user: over.user });
  }
  for (const m of fromWorker) {
    if (m.t === "bargeIn") {
      const at = m.got;
      const lastFrame = frames.filter((f) => f <= at + 500).at(-1) ?? null;
      const started = human.filter((h) => h.user === m.userId && h.from <= at).at(-1) ?? human.filter((h) => h.from <= at).at(-1);
      report.bargeIns.push({ at, user: m.userId, stopMs: Math.round(m.stopMs), measuredStopMs: lastFrame !== null && started ? lastFrame + 20 - started.from : null });
    }
    if (m.t === "utterance") report.utterances.push({ user: m.userId, text: m.text, transcribeMs: Math.round(m.transcribeMs) });
  }
  report.quietTurns = report.turns.filter((t) => t.quiet).length;
  return report;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx]!;
}

// --- main ---------------------------------------------------------------------------------

const { engines: e, real } = await engines();
const reports: Report[] = [];
for (const s of scenarios()) {
  console.log(`\n== ${s.name} (${s.split}) ==`);
  const r = await run(s, e, real);
  reports.push(r);
  for (const u of r.utterances) console.log(`heard ${u.user}: "${u.text}" (${u.transcribeMs} ms)`);
  for (const t of r.turns) {
    console.log(`turn ${t.turnId} at ${t.at} ms: first token ${t.firstTokenMs} ms, done ${t.doneMs} ms${t.quiet ? " [QUIET]" : ""}`);
    console.log(`  heard: ${JSON.stringify(t.heard)}`);
    console.log(`  reply: ${JSON.stringify(t.reply.slice(0, 260))}`);
    if (t.spoken.length) console.log(`  spoken: ${JSON.stringify(t.spoken)}`);
    if (t.chat.length) console.log(`  chat: ${JSON.stringify(t.chat)}`);
  }
  console.log(`end of speech → agent audio: ${r.responseMs.map((n) => `${n} ms`).join(", ") || "none"}`);
  console.log(`interruptions: ${r.interruptions.length}${r.interruptions.length ? ` (${r.interruptions.map((i) => `${i.user} at ${i.at} ms`).join(", ")})` : ""}`);
  console.log(`barge-ins: ${r.bargeIns.map((b) => `${b.user}: stopped ${b.stopMs} ms after their speech began (measured ${b.measuredStopMs ?? "?"} ms)`).join("; ") || "none"}`);
  console.log(`to the chat: ${r.chat.length ? r.chat.map((c) => JSON.stringify(c)).join(", ") : "nothing"}`);
  console.log(`quiet turns: ${r.quietTurns}/${r.turns.length}`);
}

const allResp = reports.flatMap((r) => r.responseMs);
const allInt = reports.reduce((n, r) => n + r.interruptions.length, 0);
const allBarge = reports.flatMap((r) => r.bargeIns);
const totalQuiet = reports.reduce((n, r) => n + r.quietTurns, 0);
const totalTurns = reports.reduce((n, r) => n + r.turns.length, 0);
console.log(`\n=== SUMMARY (${reports.length} scenarios) ===`);
console.log(`responseMs: median=${percentile(allResp, 0.5) ?? "n/a"} ms, p90=${percentile(allResp, 0.9) ?? "n/a"} ms (n=${allResp.length})`);
console.log(`interruptions: ${allInt}`);
console.log(`barge-ins: ${allBarge.map((b) => `${b.stopMs}ms/${b.measuredStopMs ?? "?"}ms`).join(", ") || "none"}`);
console.log(`quiet turns: ${totalQuiet}/${totalTurns}`);

if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ knobs, reports }, null, 2));
process.exit(0);
