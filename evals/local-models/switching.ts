/**
 * What switching between conversations costs: `--sessions` conversations with different contents take
 * turns, one step each, as when several people use one server. Every line says how much of the prompt
 * the server still had and how long the step waited for its first token; the first round reads everything.
 *
 *   bun evals/local-models/switching.ts --url http://127.0.0.1:18453/v1 --context big.ts --sessions 2 --first 9000
 */
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    context: { type: "string" },
    sessions: { type: "string", default: "2" },
    /** Size of each conversation's first prompt and of what each step adds, in tokens (about). */
    first: { type: "string", default: "9000" },
    add: { type: "string", default: "600" },
    rounds: { type: "string", default: "4" },
    tokens: { type: "string", default: "300" },
    effort: { type: "string", default: "low" },
    /** All sessions at once (each its own steps, one after the other) instead of taking turns. */
    together: { type: "boolean", default: false },
  },
});
if (!args.url || !args.context) throw new Error("--url and --context are needed");
const base = args.url.replace(/\/$/, "");
const model = ((await (await fetch(`${base}/models`)).json()) as any).data[0].id;
const text = (await Bun.file(args.context).text()).repeat(20);
const chars = (tokens: string) => Math.floor(Number(tokens) * 3.6);

async function step(name: string, round: number, messages: any[]) {
  const started = performance.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, messages, stream: true, stream_options: { include_usage: true }, max_tokens: Number(args.tokens),
      temperature: 1, top_p: 1, min_p: 0.005, reasoning_effort: args.effort, chat_template_kwargs: { reasoning_effort: args.effort },
    }),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  let [first, answer, thought, buffer] = [0, "", "", ""];
  let usage: any;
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
    }
  }
  const end = performance.now();
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  console.log(`${name} round ${round}: prompt ${usage?.prompt_tokens}, ${cached} cached, ${usage?.prompt_tokens - cached} read, first token ${((first - started) / 1000).toFixed(2)} s, ${((usage?.completion_tokens - 1) / ((end - first) / 1000)).toFixed(1)} tok/s, ${((end - started) / 1000).toFixed(1)} s in all`);
  return { answer, thought };
}

const sessions = Array.from({ length: Number(args.sessions) }, (_, i) => ({
  name: String.fromCharCode(65 + i),
  offset: i * 40_000,
  messages: [] as any[],
}));
for (const s of sessions) {
  s.messages.push(
    { role: "system", content: `[session ${crypto.randomUUID()}] You are a coding agent. Answer in two or three sentences.` },
    { role: "user", content: `<file>\n${text.slice(s.offset, s.offset + chars(args.first!))}\n</file>\nWhat is this file for?` },
  );
}
async function turn(s: (typeof sessions)[number], round: number) {
  const { answer, thought } = await step(s.name, round, s.messages);
  s.messages.push({ role: "assistant", content: answer, ...(thought ? { reasoning_content: thought } : {}) });
  const at = s.offset + chars(args.first!) + round * chars(args.add!);
  s.messages.push({ role: "user", content: `<file>\n${text.slice(at, at + chars(args.add!))}\n</file>\nAnd this part?` });
}
const began = performance.now();
if (args.together) {
  await Promise.all(sessions.map(async (s) => { for (let r = 1; r <= Number(args.rounds); r++) await turn(s, r); }));
} else {
  for (let r = 1; r <= Number(args.rounds); r++) for (const s of sessions) await turn(s, r);
}
console.log(`${((performance.now() - began) / 1000).toFixed(1)} s in all`);
