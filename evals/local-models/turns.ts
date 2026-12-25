/**
 * How long each step of a growing conversation waits for its first token, as in an agent's work:
 * a long first prompt, then replies and tool-sized additions on top. `cached` says how much of the
 * prompt the server kept from the step before; without that every step reads everything again.
 *
 *   bun evals/local-models/turns.ts --url http://127.0.0.1:18453/v1 --context big.ts --first 12000 --add 600
 */
import { parseArgs } from "node:util";
import { deflateSync, crc32 } from "node:zlib";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    context: { type: "string" },
    /** Size of the first prompt and of what each step adds, in tokens (about). */
    first: { type: "string", default: "12000" },
    add: { type: "string", default: "600" },
    steps: { type: "string", default: "5" },
    effort: { type: "string", default: "low" },
    /** Send each reply's reasoning back with it, as agents do between tool calls. */
    reasoning: { type: "boolean", default: true },
    /** Steps whose addition also holds a screenshot-sized picture, e.g. 2,4. */
    pictures: { type: "string", default: "" },
  },
  allowNegative: true,
});
if (!args.url || !args.context) throw new Error("--url and --context are needed");
const base = args.url.replace(/\/$/, "");
const model = ((await (await fetch(`${base}/models`)).json()) as any).data[0].id;
const text = (await Bun.file(args.context).text()).repeat(20);
const chars = (tokens: string) => Math.floor(Number(tokens) * 3.6);
/** 1280 x 800, coloured stripes that differ per picture. */
function picture(n: number): string {
  const [w, h] = [1280, 800];
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([(x * n) & 255, (y * 3 + n * 40) & 255, ((x + y) >> 2) & 255], y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return `data:image/png;base64,${Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64")}`;
}
const shown = new Set(args.pictures!.split(",").filter(Boolean).map(Number));
const withPicture = (step: number, content: string) => (shown.has(step) ? [{ type: "text", text: content }, { type: "image_url", image_url: { url: picture(step) } }] : content);
const messages: any[] = [
  { role: "system", content: `[run ${crypto.randomUUID()}] You are a coding agent. Answer in two or three sentences.` },
  { role: "user", content: withPicture(1, `<file>\n${text.slice(0, chars(args.first!))}\n</file>\nWhat is this file for?`) },
];
for (let i = 1; i <= Number(args.steps); i++) {
  const started = performance.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true }, max_tokens: 400, temperature: 0, reasoning_effort: args.effort }),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  let [first, answer, thought, buffer] = [0, "", "", ""];
  let [usage, timings]: any[] = [];
  const decoder = new TextDecoder();
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      const chunk = JSON.parse(line.slice(5));
      const delta = chunk.choices?.[0]?.delta;
      const thinking = delta?.reasoning_content ?? delta?.reasoning ?? "";
      if (delta?.content || thinking) first ||= performance.now();
      answer += delta?.content ?? "";
      thought += thinking;
      if (chunk.usage) usage = chunk.usage;
      if (chunk.timings) timings = chunk.timings;
    }
  }
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  console.log(`step ${i}: prompt ${usage?.prompt_tokens} tokens, ${cached} cached, first token ${((first - started) / 1000).toFixed(2)} s, ${usage?.completion_tokens} written in ${((performance.now() - first) / 1000).toFixed(1)} s${timings?.draft_n ? `, drafts ${timings.draft_n_accepted}/${timings.draft_n}` : ""}`);
  messages.push({ role: "assistant", content: answer, ...(args.reasoning && thought ? { reasoning_content: thought } : {}) });
  const at = chars(args.first!) + i * chars(args.add!);
  messages.push({ role: "user", content: withPicture(i + 1, `<file>\n${text.slice(at, at + chars(args.add!))}\n</file>\nAnd this part?`) });
}
