/**
 * What a second request goes through while the server writes a long reply for a first one: a short
 * question, a tool-sized step (about 5,000 tokens) and a picture. For each: the second one's wait
 * for its first token and its speed, and the first one's speed before, during, and its longest pause.
 *
 *   bun evals/local-models/two-at-once.ts --url http://127.0.0.1:18453/v1 --context big.ts --runs 3
 */
import { parseArgs } from "node:util";
import { deflateSync, crc32 } from "node:zlib";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    context: { type: "string" },
    runs: { type: "string", default: "3" },
    /** Length of the first reply, in tokens. */
    long: { type: "string", default: "1500" },
    out: { type: "string" },
  },
});
if (!args.url || !args.context) throw new Error("--url and --context are needed");
const base = args.url.replace(/\/$/, "");
const model = ((await (await fetch(`${base}/models`)).json()) as any).data[0].id;
const text = await Bun.file(args.context).text();

function redSquare(): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.from([0, 0, 1, 0, 0, 0, 1, 0, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(256 * 3).map((_, i) => (i % 3 ? 0 : 255))]);
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array(256).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

interface Reply {
  started: number;
  /** When each piece of text came. */
  at: number[];
  tokens: number;
  answer: string;
}
async function ask(content: any, limit: number, effort: string, wrote?: () => void): Promise<Reply> {
  const reply: Reply = { started: performance.now(), at: [], tokens: 0, answer: "" };
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content }], stream: true, stream_options: { include_usage: true }, max_tokens: limit, reasoning_effort: effort }),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      const chunk = JSON.parse(line.slice(5));
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.content || delta?.reasoning_content || delta?.reasoning) {
        reply.at.push(performance.now());
        wrote?.();
      }
      reply.answer += delta?.content ?? "";
      if (chunk.usage) reply.tokens = chunk.usage.completion_tokens;
    }
  }
  return reply;
}

const rate = (r: Reply, from: number, to: number) => {
  const inside = r.at.filter((t) => t >= from && t <= to).length;
  return to > from ? (inside * (r.tokens / r.at.length)) / ((to - from) / 1000) : 0;
};
const round = (n: number) => Math.round(n * 10) / 10;
const seconds: Record<string, () => any> = {
  short: () => `[${crypto.randomUUID()}] Name three rivers in Europe and one city on each.`,
  step: () => `[${crypto.randomUUID()}]\n<file>\n${text.slice(20_000, 38_000)}\n</file>\nWhat is this part of the file for? Answer in two sentences.`,
  picture: () => [{ type: "text", text: `[${crypto.randomUUID()}] What single colour is this picture? One word.` }, { type: "image_url", image_url: { url: redSquare() } }],
};
const results: any[] = [];
for (const [name, content] of Object.entries(seconds)) {
  for (let i = 1; i <= Number(args.runs); i++) {
    let second: Promise<Reply> | undefined;
    let count = 0;
    const first = await ask(`[${crypto.randomUUID()}] Write a long, detailed story about a lighthouse keeper who repairs clocks. At least 2,500 words.`, Number(args.long), "low", () => {
      if (++count === 200) second = ask(content(), 300, "low");
    });
    if (!second) throw new Error("the first reply ended too early");
    const s = await second;
    const firstEnd = first.at.at(-1)!;
    const during = Math.min(firstEnd, s.at.at(-1)!);
    const pauses = first.at.slice(1).map((t, k) => t - first.at[k]!);
    const r = {
      case: name,
      run: i,
      secondWaitS: round((s.at[0]! - s.started) / 1000),
      startedDuringFirst: s.at[0]! < firstEnd,
      secondTps: round((s.tokens - 1) / ((s.at.at(-1)! - s.at[0]!) / 1000)),
      firstAloneTps: round(rate(first, first.at[0]!, s.started)),
      firstTogetherTps: s.at[0]! < firstEnd ? round(rate(first, s.at[0]!, during)) : null,
      firstLongestPauseS: round(Math.max(...pauses) / 1000),
      firstTokens: first.tokens,
      secondTokens: s.tokens,
      answer: s.answer.slice(0, 200),
    };
    results.push(r);
    console.log(`${name} ${i}: waited ${r.secondWaitS} s, then ${r.secondTps} tok/s; the first wrote ${r.firstAloneTps}, ${r.firstTogetherTps ?? "-"} together, longest pause ${r.firstLongestPauseS} s | ${r.answer.replace(/\s+/g, " ").slice(0, 90)}`);
  }
}
if (args.out) await Bun.write(args.out, JSON.stringify(results, null, 1));
