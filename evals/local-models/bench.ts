/**
 * Speed of a local model server, as teacode uses it: streamed /v1/chat/completions, one request
 * at a time or several together (`--concurrency 1,2,4`). Each case runs `--runs` times after a
 * warm-up, and every figure is taken twice: from the server's own `timings` (where it sends
 * them) and from the clock here.
 *
 *   chat     a conversation of a few turns, answered at length
 *   coding   the same about code, with a file in the conversation
 *   edit     a file handed back with a small change (what drafting from the context is best at)
 *   image    a question about a picture whose contents are known
 *   long-N   a question about N tokens of source code
 *
 * Several requests: they start together, each with its own conversation. "Together" is every
 * token in the time from the last request's first token to the first request's end (all of them
 * writing); "with prompts" is every token over the whole time, prompts included.
 *
 *   bun evals/local-models/bench.ts --url http://127.0.0.1:18453/v1 --label nano-default \
 *     --context packages/daemon/src/engine/session-engine.ts --adapters 0,0.5,1 --out results.json
 *
 * It only talks to the server: starting it, and stopping whatever else holds the GPU, is up to
 * you. Run it on the server's machine (`bun build --compile` makes an .exe to copy there), so
 * GPU and RAM figures are that machine's. `--context` is any long text (source code is what an
 * agent's context mostly holds); without it the long cases are left out.
 */
import { deflateSync } from "node:zlib";
import { freemem, totalmem } from "node:os";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    model: { type: "string" },
    label: { type: "string", default: "run" },
    runs: { type: "string", default: "5" },
    tokens: { type: "string", default: "1024" },
    context: { type: "string" },
    /** Prompt sizes of the long cases, in tokens (about). */
    long: { type: "string", default: "24000,64000" },
    /** Adapter strengths to run every case at; "" leaves the request's `lora` out. */
    adapters: { type: "string", default: "" },
    effort: { type: "string" },
    /** Sampling; left out, the server's own defaults apply. */
    temperature: { type: "string" },
    "top-p": { type: "string" },
    "min-p": { type: "string" },
    /** A Seppia log file: its `[seppia:perf]` line of each request goes into the results. */
    "server-log": { type: "string" },
    /** Only these cases: chat, coding, edit, image, long. */
    cases: { type: "string", default: "chat,coding,edit,image,long" },
    /** Send each prompt a second time and log that as "<case>-cached". */
    cached: { type: "boolean", default: false },
    /** How many requests at once; every count runs the chosen cases. */
    concurrency: { type: "string", default: "1" },
    out: { type: "string" },
  },
});
if (!args.url) throw new Error("--url is needed, e.g. http://127.0.0.1:18453/v1");
const base = args.url.replace(/\/$/, "");
const runs = Number(args.runs);
const maxTokens = Number(args.tokens);

interface Result {
  case: string;
  /** Requests under way together, and which start this one belongs to. */
  concurrency: number;
  batch: number;
  adapter: number | null;
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** Decode speed: the server's figure, and tokens after the first over the time they took here. */
  serverTps: number | null;
  wallTps: number;
  /** Prompt speed over the tokens it had to read (not the cached ones). */
  serverPromptTps: number | null;
  wallPromptTps: number;
  firstTokenMs: number;
  /** Until the answer itself starts, after any reasoning; null when the reply ended before it. */
  firstAnswerMs: number | null;
  /** Seppia's own line about the request (`spill_hit`, `accept`, `decode_graph`, …). */
  perf?: Record<string, string>;
  draftTokens: number | null;
  draftAccepted: number | null;
  loraHeader: string | null;
  finish: string | null;
  answer: string;
}

/** When text came: for counting what several requests wrote in the same stretch of time. */
interface Trace {
  arrived: Array<{ at: number; chars: number }>;
}

type Content = string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
interface Message {
  role: "system" | "user" | "assistant";
  content: Content;
}

async function ask(name: string, messages: Message[], adapter: number | null, limit = maxTokens): Promise<Omit<Result, "concurrency" | "batch"> & Trace> {
  const started = performance.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: limit,
      // teacode sends the effort to the chat template; other servers read the plain field.
      ...(args.effort ? { reasoning_effort: args.effort, chat_template_kwargs: { reasoning_effort: args.effort } } : {}),
      ...(args.temperature ? { temperature: Number(args.temperature) } : {}),
      ...(args["top-p"] ? { top_p: Number(args["top-p"]) } : {}),
      ...(args["min-p"] ? { min_p: Number(args["min-p"]) } : {}),
      ...(adapter === null ? {} : { lora: adapter > 0 ? [{ id: 0, scale: adapter }] : [] }),
    }),
  });
  if (!res.ok || !res.body) throw new Error(`${name}: HTTP ${res.status} ${(await res.text()).slice(0, 500)}`);
  let first = 0;
  let last = 0;
  let firstAnswer = 0;
  let usage: any;
  let timings: any;
  let finish: string | null = null;
  const arrived: Trace["arrived"] = [];
  let answer = "";
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      const chunk = JSON.parse(line.slice(5));
      if (chunk.error) throw new Error(`${name}: ${JSON.stringify(chunk.error)}`);
      const choice = chunk.choices?.[0];
      const said = choice?.delta?.content ?? "";
      const thought = choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? "";
      if (said || thought) {
        last = performance.now();
        first ||= last;
        if (said) firstAnswer ||= last;
        arrived.push({ at: last, chars: thought.length + said.length });
        answer += said;
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (chunk.usage) usage = chunk.usage;
      if (chunk.timings) timings = chunk.timings;
    }
  }
  const outputTokens = usage?.completion_tokens ?? timings?.predicted_n ?? 0;
  const promptTokens = usage?.prompt_tokens ?? (timings?.prompt_n ?? 0) + (timings?.cache_n ?? 0);
  const cachedTokens = usage?.prompt_tokens_details?.cached_tokens ?? timings?.cache_n ?? 0;
  const firstTokenMs = first - started;
  return {
    case: name,
    adapter,
    promptTokens,
    cachedTokens,
    outputTokens,
    serverTps: timings?.predicted_per_second ?? null,
    wallTps: last > first ? ((outputTokens - 1) * 1000) / (last - first) : 0,
    serverPromptTps: timings?.prompt_per_second ?? null,
    wallPromptTps: ((promptTokens - cachedTokens) * 1000) / firstTokenMs,
    firstTokenMs,
    firstAnswerMs: firstAnswer ? firstAnswer - started : null,
    draftTokens: timings?.draft_n ?? null,
    draftAccepted: timings?.draft_n_accepted ?? null,
    loraHeader: res.headers.get("x-ninfer-lora"),
    finish,
    answer: answer.trim(),
    arrived,
  };
}

/** The `key=value` pairs of the newest `[seppia:perf]` line written after `from` (bytes). */
async function perfAfter(from: number): Promise<Record<string, string> | undefined> {
  if (!args["server-log"]) return undefined;
  // The line follows the reply's end by a moment.
  for (let i = 0; i < 20; i++) {
    const line = (await Bun.file(args["server-log"]).slice(from).text()).split(/\r?\n/).findLast((l) => l.includes("[seppia:perf] decode_graph="));
    if (line) return Object.fromEntries([...line.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1]!, m[2]!]));
    await Bun.sleep(100);
  }
  return undefined;
}

// --- machine --------------------------------------------------------------------------

interface Machine {
  gpuUsedMiB: number;
  gpuTotalMiB: number;
  gpuWatts: number;
  gpuClockMHz: number;
  ramUsedGiB: number;
  ramTotalGiB: number;
}

function machine(): Machine | null {
  const smi = Bun.spawnSync(["nvidia-smi", "--query-gpu=memory.used,memory.total,power.draw,clocks.gr", "--format=csv,noheader,nounits"]);
  if (!smi.success) return null;
  const [used, total, watts, clock] = smi.stdout.toString().trim().split("\n")[0]!.split(",").map(Number);
  const GiB = 1024 ** 3;
  return {
    gpuUsedMiB: used!,
    gpuTotalMiB: total!,
    gpuWatts: watts!,
    gpuClockMHz: clock!,
    ramUsedGiB: (totalmem() - freemem()) / GiB,
    ramTotalGiB: totalmem() / GiB,
  };
}

// --- a picture whose contents are known -------------------------------------------------

/** 512×320, white: a red disc on the left, a blue square on the right, "4827" in black below. */
function testImage(): string {
  const [w, h] = [512, 320];
  const digits: Record<string, string[]> = {
    "4": ["1001", "1001", "1111", "0001", "0001"],
    "8": ["1111", "1001", "1111", "1001", "1111"],
    "2": ["1111", "0001", "1111", "1000", "1111"],
    "7": ["1111", "0001", "0010", "0100", "0100"],
  };
  const raw = Buffer.alloc((w * 3 + 1) * h, 255);
  const put = (x: number, y: number, [r, g, b]: [number, number, number]) => raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      if ((x - 130) ** 2 + (y - 100) ** 2 < 70 ** 2) put(x, y, [220, 30, 30]);
      if (x > 310 && x < 450 && y > 30 && y < 170) put(x, y, [30, 60, 220]);
      const col = Math.floor((x - 156) / 10);
      const row = Math.floor((y - 220) / 14);
      const digit = "4827"[Math.floor(col / 5)];
      if (col >= 0 && row >= 0 && row < 5 && digit && digits[digit]![row]![col % 5] === "1") put(x, y, [0, 0, 0]);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

// --- cases ------------------------------------------------------------------------------

const AGENT = "You are a coding agent working in the user's repository. Answer precisely and work step by step.";
/** Something new at the start of every prompt, so no run reads an earlier one's cache. */
const fresh = () => `[run ${crypto.randomUUID()}]\n`;

/** Conversations under way: what was said, and a next message that asks for a long answer. */
const CHAT: Array<[string, string, string]> = [
  [
    "I'm planning a two-week trip through Portugal in late April with my parents, who are in their seventies. Trains or a rental car?",
    "For that mix I'd combine them. The line between Lisbon, Coimbra and Porto is quick and comfortable, so use trains there and skip city parking. Rent a car only for the parts trains serve badly: the Douro valley's side roads, or the Alentejo around Évora. Late April is mild, 12 to 20 degrees, with a few showers.",
    "That makes sense. Write me the whole itinerary day by day, with where to stay, how long each leg takes, what to do if it rains, and where the walking is hard on older knees. Say why you chose each stop.",
  ],
  [
    "Our team of nine is arguing about going back to the office three days a week. What do people usually get wrong in that discussion?",
    "They argue about the number of days before agreeing what the days are for. If the reason is onboarding, two juniors sitting beside two seniors matters more than nine people in a room on calls. If it's trust between two groups, a monthly day together does more than three quiet days a week.",
    "I have to present a recommendation on Thursday. Write the full memo: the options, what each costs different people, what we'd measure over three months, how we'd decide to stop, and answers to the four objections you'd expect. Plain language, no slogans.",
  ],
  [
    "My sourdough comes out dense with a gummy line at the bottom, although the crust looks right. Starter is active, 75% hydration, 12 hours in the fridge.",
    "A gummy line with a good crust mostly means the dough was under-fermented or cut while hot. The fridge almost stops fermentation, so the hours before it decide. Dough at 21 degrees may need six or seven hours before shaping; many recipes assume 25 and say four.",
    "Kitchen is 19 degrees in winter. Explain in depth what happens in the dough at each stage at that temperature, how to tell by look and touch that it's ready, and then give me a schedule for a weekend bake with times, plus how to change it in summer.",
  ],
  [
    "Can you explain why ships used to need the exact time to know where they were?",
    "Because the Earth turns 15 degrees an hour. A navigator could find local noon from the Sun, and the difference between local noon and the time at a known place, such as Greenwich, gives the longitude. An error of four minutes is a whole degree: about 111 kilometres at the equator.",
    "I'd like to tell this to a class of fourteen-year-olds. Write the whole story: the disasters, the prize, the lunar distance method against Harrison's clocks, how the clocks beat temperature and the ship's motion, and what replaced them. Include two calculations they can do themselves, worked through.",
  ],
  [
    "We're a small bakery and our flour supplier just raised prices by 18 percent. Do we pass it on?",
    "Look at the share first. Flour is often only a tenth of a loaf's cost, so 18 percent on flour is under 2 percent on the loaf. Labour, rent and energy weigh far more. A small, plainly explained rise once a year usually upsets regulars less than several quiet ones.",
    "Then help me do this properly. Write a full plan: how to work out what each product really costs, which ones to reprice and by how much, what to say to regulars and to the two cafés we deliver to, what to ask the supplier, and which numbers to check each week afterwards.",
  ],
];
const CODING: Array<[string, string, string]> = [
  [
    "Here is a file from our daemon. What does it do, in two sentences?",
    "It holds one part of the session engine: the state a turn needs and the methods that change it. Most methods check the session first, then write the change to the store and tell the clients.",
    "Write a TypeScript module next to it for an LRU cache with a size limit and a time to live per entry, which this engine could use for file reads: generic keys and values, an `onEvict` callback, no timers, doc comments, then a full bun:test suite with a fake clock.",
  ],
  [
    "This is the file I'm working on. Any obvious concurrency risk?",
    "Anything that awaits between reading the session and writing it back can lose a change when two calls overlap. A queue per session avoids that without a global lock.",
    "Implement that queue: a TypeScript class `KeyedQueue` that runs async jobs in order per key, with a limit across keys, cancellation by AbortSignal, and errors that don't stop the queue. Then show how two methods of this file would use it, and write tests with bun:test.",
  ],
  [
    "We want to move part of this file to Rust. Is that sensible?",
    "The parts that parse and measure text would gain; the parts that mostly wait for the disk or a client would not. Start with something that has a small interface.",
    "Start with an event log: write a Rust crate module that appends JSON lines to a file, rotates it at a size limit, keeps N old files, and reads the last K events back without loading the file. Use serde and thiserror, handle a torn last line, and include unit tests.",
  ],
  [
    "I need a script around this. The daemon keeps its sessions as folders with a meta.json and a transcript.",
    "Then a script can work from the folders alone. Read meta.json leniently, since older sessions lack newer fields, and never write to a session that is running.",
    "Write the Python script: it finds sessions older than a given age, groups them by project, reports sizes, and with --apply moves them into monthly archives with a manifest and checksums. argparse, type hints, dry run by default, and pytest tests using tmp_path.",
  ],
  [
    "Our clients reconnect a lot on bad networks and then miss events. How would you fix that?",
    "Give every event a number per session. A client says the last number it saw, and the server sends what came after from a bounded buffer, or a fresh snapshot when the gap is too old.",
    "Implement both halves in TypeScript: a `ReplayBuffer` for the server with a limit in events and bytes, and a client that reconnects with backoff and jitter, asks for the gap, drops duplicates and applies snapshots. No dependencies, doc comments, and bun:test tests with a fake socket and clock.",
  ],
];
const LONG = [
  "Summarise what this code is responsible for and list its main public methods.",
  "Find a place in this code that could race when two turns run at once, and explain it.",
  "Which parts of this code would you split into their own modules, and why?",
  "Explain how errors reach the user in this code.",
  "List what this code writes to disk, and when.",
  "Describe how this code stops work that is under way.",
];

const contextText = args.context ? await Bun.file(args.context).text() : null;

function messagesFor(name: string, i: number): Message[] {
  const pick = (list: string[]) => list[i % list.length]!;
  const system: Message = { role: "system", content: fresh() + (name === "chat" ? "You are a helpful assistant. Answer fully and concretely." : AGENT) };
  if (name === "chat" || name === "coding") {
    const [asked, said, next] = (name === "chat" ? CHAT : CODING)[i % 5]!;
    const file = name === "coding" && contextText ? `<file path="src/engine.ts">\n${contextText.slice(i * 4000, i * 4000 + 5400)}\n</file>\n\n` : "";
    return [system, { role: "user", content: file + asked }, { role: "assistant", content: said }, { role: "user", content: next }];
  }
  // Handing back a file with a small change: what an agent's edits look like.
  if (name === "edit") {
    const file = (contextText ?? CODING.flat().join("\n")).slice(i * 1500, i * 1500 + 2400);
    return [system, { role: "user", content: `Return this code unchanged except that every \`const\` becomes \`let\`. Only the code.\n\n${file}` }];
  }
  if (name === "image") {
    return [
      system,
      {
        role: "user",
        content: [
          { type: "text", text: "What shapes are in this picture, in which colours and where, and which number is written in it? Then describe the layout in detail." },
          { type: "image_url", image_url: { url: testImage() } },
        ],
      },
    ];
  }
  const size = Number(name.slice("long-".length));
  // Source code is about 3.6 characters a token; the results say what it came to.
  const text = contextText!.repeat(Math.ceil((size * 3.6) / contextText!.length)).slice(0, Math.floor(size * 3.6));
  return [system, { role: "user", content: `<file path="src/engine.ts">\n${text}\n</file>\n\n${pick(LONG)}` }];
}

const sent = new Map<string, Message[]>();
/** A case's prompt; a "-cached" case sends the one its plain case sent, word for word. */
function promptFor(name: string, i: number): Message[] {
  if (name.endsWith("-cached")) return sent.get(`${name.slice(0, -"-cached".length)} ${i}`)!;
  const messages = messagesFor(name, i);
  sent.set(`${name} ${i}`, messages);
  return messages;
}

const model = args.model ?? ((await (await fetch(`${base}/models`)).json()) as any).data[0].id;
const wanted = new Set(args.cases!.split(","));
const names = ["chat", "coding", "edit", "image"].filter((c) => wanted.has(c));
if (wanted.has("long") && contextText) names.push(...args.long!.split(",").map((n) => `long-${Number(n)}`));
const scales = args.adapters === "" ? [null] : args.adapters!.split(",").map(Number);

const counts = args.concurrency!.split(",").map(Number);

const median = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const range = (xs: number[], digits = 1) => `${median(xs).toFixed(digits)} (${Math.min(...xs).toFixed(digits)}–${Math.max(...xs).toFixed(digits)})`;

let peak: Machine | null = null;
/** Runs `work` while watching the machine once a second. */
async function watched<T>(work: () => Promise<T>): Promise<T> {
  let watching = true;
  const watch = (async () => {
    while (watching) {
      const m = machine();
      if (m) {
        peak ??= { ...m };
        for (const k of Object.keys(m) as (keyof Machine)[]) peak[k] = Math.max(peak[k], m[k]);
      }
      await Bun.sleep(1_000);
    }
  })();
  try {
    return await work();
  } finally {
    watching = false;
    await watch;
  }
}

/** Tokens a second of several requests: while all of them were writing, and over everything. */
function combined(started: number, got: Array<Awaited<ReturnType<typeof ask>>>): { together: number; withPrompts: number } {
  const from = Math.max(...got.map((r) => r.arrived[0]?.at ?? 0));
  const to = Math.min(...got.map((r) => r.arrived.at(-1)?.at ?? 0));
  let tokens = 0;
  for (const r of got) {
    const chars = r.arrived.reduce((n, a) => n + a.chars, 0);
    const inside = r.arrived.reduce((n, a) => n + (a.at > from && a.at <= to ? a.chars : 0), 0);
    tokens += chars ? (r.outputTokens * inside) / chars : 0;
  }
  const end = Math.max(...got.map((r) => r.arrived.at(-1)?.at ?? 0));
  return {
    together: to > from ? (tokens * 1000) / (to - from) : 0,
    withPrompts: (got.reduce((n, r) => n + r.outputTokens, 0) * 1000) / (end - started),
  };
}

console.error(`${args.label}: ${model} at ${base}: ${names.join(", ")}; ${runs} runs each after a warm-up`);
const idle = machine();
const results: Result[] = [];
const batches: Array<{ case: string; adapter: number | null; concurrency: number; together: number; withPrompts: number }> = [];
const single: string[] = [];
const several: string[] = [];
for (const adapter of scales) {
  // Neither is one of the measured prompts, whose experts would already be on the GPU.
  for (const text of ["Tell me how lighthouses worked before electricity.", "Write a binary search in Go, with a test."]) {
    await ask("warm-up", [{ role: "system", content: `${fresh()}${AGENT}` }, { role: "user", content: text }], adapter, 192);
  }
  for (const count of counts) {
    for (const name of args.cached ? names.flatMap((n) => [n, `${n}-cached`]) : names) {
      const got: Result[] = [];
      const sums: Array<{ together: number; withPrompts: number }> = [];
      for (let i = 0; i < runs; i++) {
        const prompts = Array.from({ length: count }, (_, k) => promptFor(name, i * count + k));
        const logFrom = args["server-log"] ? Bun.file(args["server-log"]).size : 0;
        const started = performance.now();
        const answers = await watched(() => Promise.all(prompts.map((messages) => ask(name, messages, adapter))));
        const sum = combined(started, answers);
        const perf = count === 1 ? await perfAfter(logFrom) : undefined;
        sums.push(sum);
        batches.push({ case: name, adapter, concurrency: count, ...sum });
        for (const { arrived: _arrived, ...r } of answers) {
          const result: Result = { ...r, concurrency: count, batch: i, ...(perf ? { perf } : {}) };
          got.push(result);
          results.push(result);
          console.error(
            `  ${name} x${count} adapter=${adapter ?? "-"} #${i + 1}: ${r.outputTokens} tokens, server ${r.serverTps?.toFixed(1) ?? "-"} / wall ${r.wallTps.toFixed(1)} tok/s, first token ${(r.firstTokenMs / 1000).toFixed(2)} s, answer ${r.firstAnswerMs === null ? "–" : (r.firstAnswerMs / 1000).toFixed(2)} s, prompt ${r.promptTokens} (${r.cachedTokens} cached)${r.draftTokens ? `, drafts ${r.draftAccepted}/${r.draftTokens}` : ""}${r.loraHeader !== null ? `, lora "${r.loraHeader}"` : ""}${perf ? `, hit ${perf.spill_hit}, accept ${perf.accept}, graph ${perf.decode_graph}` : ""}`,
          );
        }
        if (count > 1) console.error(`  = together ${sum.together.toFixed(1)}, with prompts ${sum.withPrompts.toFixed(1)} tok/s`);
      }
      const server = got.map((r) => r.serverTps).filter((x) => x !== null);
      const prompt = got.map((r) => r.serverPromptTps).filter((x) => x !== null);
      const drafted = got.reduce((n, r) => n + (r.draftTokens ?? 0), 0);
      const kept = got.reduce((n, r) => n + (r.draftAccepted ?? 0), 0);
      const drafts = drafted ? `${((100 * kept) / drafted).toFixed(0)}% of ${drafted}` : "–";
      const speed = server.length ? range(server) : "–";
      const wall = range(got.map((r) => r.wallTps));
      const answered = got.map((r) => r.firstAnswerMs).filter((x) => x !== null);
      const visible = answered.length ? `${range(answered.map((x) => x / 1000), 2)}${answered.length < got.length ? `, ${got.length - answered.length} never` : ""}` : "–";
      const hits = got.map((r) => Number.parseFloat(r.perf?.spill_hit ?? "")).filter((x) => !Number.isNaN(x));
      const first = range(got.map((r) => r.firstTokenMs / 1000), 2);
      if (count === 1) {
        single.push(
          `| ${name} | ${adapter ?? "–"} | ${median(got.map((r) => r.promptTokens))} | ${median(got.map((r) => r.outputTokens))} | ${speed} | ${wall} | ${drafts} | ${first} | ${visible} | ${prompt.length ? median(prompt).toFixed(0) : "–"} | ${hits.length ? range(hits) : "–"} |`,
        );
      } else {
        several.push(
          `| ${name} | ${count} | ${adapter ?? "–"} | ${range(sums.map((x) => x.together))} | ${range(sums.map((x) => x.withPrompts))} | ${speed} | ${drafts} | ${first} |`,
        );
      }
    }
  }
}
if (single.length) {
  console.log(
    [
      "| case | adapter | prompt tokens | reply tokens | decode tok/s, server: median (slowest–fastest) | decode tok/s, clock here | drafts kept | first token, s | first visible answer, s | prompt tok/s | experts found on the GPU, % |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      ...single,
    ].join("\n"),
  );
}
if (several.length) {
  console.log(
    [
      "",
      "| case | requests | adapter | together tok/s: median (slowest–fastest) | with prompts tok/s | each request tok/s, server | drafts kept | first token, s |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      ...several,
    ].join("\n"),
  );
}
const high = peak as Machine | null;
const mem = (m: Machine | null) => (m ? `GPU ${m.gpuUsedMiB} of ${m.gpuTotalMiB} MiB, RAM ${m.ramUsedGiB.toFixed(1)} of ${m.ramTotalGiB.toFixed(1)} GiB` : "no nvidia-smi");
console.log(`\nBefore: ${mem(idle)}. Highest while running: ${mem(high)}${high ? `, ${high.gpuWatts} W, ${high.gpuClockMHz} MHz` : ""}.`);
if (args.out) await Bun.write(args.out, `${JSON.stringify({ label: args.label, model, at: new Date().toISOString(), runs, maxTokens, effort: args.effort ?? null, temperature: args.temperature ?? null, topP: args["top-p"] ?? null, minP: args["min-p"] ?? null, before: idle, peak, batches, results }, null, 1)}\n`);
