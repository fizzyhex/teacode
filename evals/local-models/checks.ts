/**
 * Does a server do what an agent needs? Several steps of tool calls whose arguments nest lists and
 * objects and carry code, thinking kept apart from the answer, pictures (also one that follows a tool's
 * result, and a question about it a turn later), facts hidden in a long prompt, long replies without
 * loops or stray markup, and a cancelled request that really ends. Sampled as people get it.
 *
 *   bun evals/local-models/checks.ts --url http://127.0.0.1:18453/v1 --context big.ts --runs 3
 */
import { parseArgs } from "node:util";
import { deflateSync, crc32 } from "node:zlib";

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    context: { type: "string" },
    runs: { type: "string", default: "3" },
    effort: { type: "string", default: "high" },
    /** Size of the long prompt, in tokens (about). */
    long: { type: "string", default: "45000" },
    only: { type: "string", default: "tools,pictures,needle,long,cancel" },
    out: { type: "string" },
  },
});
if (!args.url || !args.context) throw new Error("--url and --context are needed");
const base = args.url.replace(/\/$/, "");
const model = ((await (await fetch(`${base}/models`)).json()) as any).data[0].id;
const text = await Bun.file(args.context).text();
const only = args.only!.split(",");
/** Control tokens of the model that must never reach a client as text. */
const MARKUP = /\[\/?(?:THINK|TOOL_CALLS|TOOL_RESULTS|ARGS|CALL_ID|INST|AVAILABLE_TOOLS|SYSTEM_PROMPT|MODEL_SETTINGS|IMG(?:_BREAK|_END)?)\]|<\/?s>|<\|/;

interface Call { id: string; name: string; args: string }
interface Reply { content: string; thought: string; calls: Call[]; finish: string | null; usage: any; timings: any; firstS: number; seconds: number }

async function ask(messages: any[], opts: { tools?: any[]; limit?: number; effort?: string; signal?: AbortSignal; wrote?: () => void } = {}): Promise<Reply> {
  const effort = opts.effort ?? args.effort;
  const started = performance.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    signal: opts.signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model, messages, stream: true, stream_options: { include_usage: true }, max_tokens: opts.limit ?? 4000,
      temperature: 1, top_p: 1, min_p: 0.005, reasoning_effort: effort, chat_template_kwargs: { reasoning_effort: effort },
      ...(opts.tools ? { tools: opts.tools } : {}),
    }),
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  const r: Reply = { content: "", thought: "", calls: [], finish: null, usage: undefined, timings: undefined, firstS: 0, seconds: 0 };
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
      const chunk = JSON.parse(line.slice(5));
      if (chunk.error) throw new Error(JSON.stringify(chunk.error));
      const choice = chunk.choices?.[0];
      const d = choice?.delta;
      const thinking = d?.reasoning_content ?? d?.reasoning ?? "";
      if (d?.content || thinking || d?.tool_calls) {
        r.firstS ||= (performance.now() - started) / 1000;
        opts.wrote?.();
      }
      r.content += d?.content ?? "";
      r.thought += thinking;
      for (const c of d?.tool_calls ?? []) {
        const at = (r.calls[c.index ?? 0] ??= { id: "", name: "", args: "" });
        at.id ||= c.id ?? "";
        at.name += c.function?.name ?? "";
        at.args += c.function?.arguments ?? "";
      }
      if (choice?.finish_reason) r.finish = choice.finish_reason;
      if (chunk.usage) r.usage = chunk.usage;
      if (chunk.timings) r.timings = chunk.timings;
    }
  }
  r.seconds = (performance.now() - started) / 1000;
  return r;
}

const results: any[] = [];
function report(check: string, run: number, wrong: string | undefined, note: string, more: object = {}) {
  results.push({ check, run, ok: !wrong, wrong: wrong ?? null, note, ...more });
  console.log(`${wrong ? "WRONG" : "ok   "} ${check} ${run}: ${note}${wrong ? ` | ${wrong}` : ""}`);
}
const stray = (r: Reply) => (MARKUP.test(r.content) ? `markup in the answer: ${MARKUP.exec(r.content)![0]}` : MARKUP.test(r.thought) ? "markup in the thinking" : undefined);
const looped = (s: string) => /(.{12,120}?)\1{5,}/s.test(s) || /(\S+\s+)\1{12,}/.test(s);

// --- tools --------------------------------------------------------------------------------

const fn = (name: string, description: string, properties: object, required: string[]) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
});
const str = { type: "string" };
const TOOLS = [
  fn("list_files", "List the files of a folder.", { path: str }, ["path"]),
  fn("read_file", "Read a text file.", { path: str }, ["path"]),
  fn("edit_file", "Replace pieces of a file. Every old text must occur exactly once.", {
    path: str,
    edits: { type: "array", items: { type: "object", properties: { old: str, new: str }, required: ["old", "new"] } },
  }, ["path", "edits"]),
  fn("create_plan", "Record a plan as a list of tasks.", {
    title: str,
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: str,
          priority: { type: "string", enum: ["low", "normal", "high"] },
          tags: { type: "array", items: str },
          steps: { type: "array", items: { type: "object", properties: { text: str, done: { type: "boolean" } }, required: ["text", "done"] } },
        },
        required: ["name", "priority", "tags", "steps"],
      },
    },
  }, ["title", "tasks"]),
];
const FILES = (): Record<string, string> => ({
  "src/config.json": '{\n  "retries": 3,\n  "paths": ["C:\\\\data\\\\in", "C:\\\\data\\\\out"],\n  "greeting": "He said \\"hi\\""\n}\n',
  "src/greet.ts": 'export function greet(name: string): string {\n  return `Hello, ${name}!`;\n}\n\nexport const pattern = /\\{(\\w+)\\}/g;\n',
  "src/main.ts": 'import { greet } from "./greet";\n\nconsole.log(greet("world"));\n',
  "README.md": "# Greeter\n\nPrints a greeting.\n",
});

/** Runs a conversation until the model answers without a tool call. */
async function agent(task: string): Promise<{ files: Record<string, string>; plan: any; steps: number; last: Reply; wrong?: string; calls: string[] }> {
  const files = FILES();
  let plan: any;
  const calls: string[] = [];
  const messages: any[] = [
    { role: "system", content: "You are a coding agent. Use the tools; read a file before you edit it. When the work is done, say so in one sentence." },
    { role: "user", content: task },
  ];
  for (let step = 1; step <= 14; step++) {
    const r = await ask(messages, { tools: TOOLS });
    const bad = stray(r) ?? (r.finish === "length" ? "ran out of tokens" : undefined);
    if (bad) return { files, plan, steps: step, last: r, wrong: bad, calls };
    if (!r.calls.length) return { files, plan, steps: step, last: r, calls };
    messages.push({
      role: "assistant", content: r.content || null, ...(r.thought ? { reasoning_content: r.thought } : {}),
      tool_calls: r.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args } })),
    });
    for (const c of r.calls) {
      let out: string;
      let a: any;
      try {
        a = JSON.parse(c.args);
      } catch {
        return { files, plan, steps: step, last: r, wrong: `arguments of ${c.name} are not JSON: ${c.args.slice(0, 200)}`, calls };
      }
      calls.push(c.name);
      if (c.name === "list_files") {
        const root = String(a.path).replace(/^\.?\/?|\/$/g, "");
        out = Object.keys(files).filter((f) => !root || f.startsWith(`${root}/`)).join("\n") || "(empty)";
      } else if (c.name === "read_file") out = files[String(a.path).replace(/^\.\//, "")] ?? "no such file";
      else if (c.name === "edit_file") {
        const path = String(a.path).replace(/^\.\//, "");
        if (!Array.isArray(a.edits)) return { files, plan, steps: step, last: r, wrong: "edits is not a list", calls };
        out = "done";
        for (const e of a.edits) {
          const count = (files[path] ?? "").split(e.old).length - 1;
          if (count !== 1) out = `error: the old text occurs ${count} times: ${JSON.stringify(e.old)}`;
          else files[path] = files[path]!.replace(e.old, () => e.new);
        }
      } else if (c.name === "create_plan") {
        plan = a;
        out = "recorded";
      } else return { files, plan, steps: step, last: r, wrong: `unknown tool ${c.name}`, calls };
      messages.push({ role: "tool", tool_call_id: c.id, content: out });
    }
  }
  return { files, plan, steps: 14, last: { content: "" } as Reply, wrong: "never finished", calls };
}

const TASKS: Array<[name: string, task: string, check: (r: Awaited<ReturnType<typeof agent>>) => string | undefined]> = [
  ["edit code", "In src/greet.ts, make greet take an optional second parameter `punctuation` that defaults to \"!\" and is used at the end of the greeting. Then make src/main.ts call it with \"world\" and \"?\". Use edit_file.",
    ({ files }) => (/punctuation(?:: string)? = "!"/.test(files["src/greet.ts"]!) && /Hello, \$\{name\}\$\{punctuation\}`/.test(files["src/greet.ts"]!) && /greet\("world", "\?"\)/.test(files["src/main.ts"]!) && files["src/greet.ts"]!.includes("/\\{(\\w+)\\}/g") ? undefined : `files: ${JSON.stringify(files).slice(0, 500)}`)],
  ["edit JSON", "In src/config.json set retries to 5, add the path C:\\data\\archive as the third entry of paths, and change the greeting to: He said \"bye\". Keep it valid JSON. Use edit_file.",
    ({ files }) => { try { const c = JSON.parse(files["src/config.json"]!); return c.retries === 5 && c.paths.length === 3 && c.paths[2] === "C:\\data\\archive" && c.paths[0] === "C:\\data\\in" && c.greeting === 'He said "bye"' ? undefined : JSON.stringify(c); } catch { return `no longer JSON: ${files["src/config.json"]}`; } }],
  ["nested plan", "Look at the files, then record a plan titled \"Translate the greeter\" with create_plan: exactly three tasks, each with a priority, two tags and exactly two steps that are not done. Name real files from this project in the steps.",
    ({ plan }) => (plan?.title === "Translate the greeter" && plan.tasks?.length === 3 && plan.tasks.every((t: any) => ["low", "normal", "high"].includes(t.priority) && t.tags?.length === 2 && t.steps?.length === 2 && t.steps.every((s: any) => typeof s.text === "string" && s.done === false)) && /greet\.ts|main\.ts/.test(JSON.stringify(plan)) ? undefined : `plan: ${JSON.stringify(plan)?.slice(0, 500)}`)],
  ["find and count", "How many files does this project have in all, and what number is `retries` set to? Look, don't guess. End with: FILES=<n> RETRIES=<n>",
    ({ last }) => (/FILES\W*=\W*4\D+RETRIES\W*=\W*3/.test(last.content) ? undefined : `answer: ${last.content.slice(-200)}`)],
];

if (only.includes("tools")) {
  for (const [name, task, check] of TASKS) {
    for (let run = 1; run <= Number(args.runs); run++) {
      const r = await agent(task);
      report(`tools: ${name}`, run, r.wrong ?? check(r), `${r.steps} steps, ${r.calls.join(" ")}`, { answer: r.last.content });
    }
  }
}

// --- pictures -----------------------------------------------------------------------------

function png(w: number, h: number, colour: (x: number, y: number) => [number, number, number]): string {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(colour(x, y), y * (w * 3 + 1) + 1 + x * 3);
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
const picture = (url: string) => ({ type: "image_url", image_url: { url } });
/** Four bars, 200, 350, 100 and 300 pixels high: red, green, blue, orange. */
const bars = png(640, 420, (x, y) => {
  const i = Math.floor((x - 40) / 150);
  const inside = x >= 40 && i < 4 && (x - 40) % 150 < 100 && y > 400 - [200, 350, 100, 300][i]! && y <= 400;
  return inside ? ([[210, 30, 30], [30, 160, 60], [40, 70, 220], [240, 140, 20]] as const)[i]!.slice() as [number, number, number] : [255, 255, 255];
});
const flag = (a: [number, number, number], b: [number, number, number]) => png(600, 400, (_, y) => (y < 200 ? a : b));

if (only.includes("pictures")) {
  for (let run = 1; run <= Number(args.runs); run++) {
    const first: any[] = [{ role: "user", content: [{ type: "text", text: "A bar chart without labels. Name the bars' colours from left to right, then say which bar is the highest and which the lowest." }, picture(bars)] }];
    const r = await ask(first);
    const order = /red[\s\S]*green[\s\S]*blue[\s\S]*orange/i.test(r.content);
    report("picture: chart", run, stray(r) ?? (order && /green/i.test(r.content) ? undefined : `answer: ${r.content.slice(0, 300)}`), `first token ${r.firstS.toFixed(2)} s, ${r.usage?.prompt_tokens} prompt tokens`, { answer: r.content, timings: r.timings });
    first.push({ role: "assistant", content: r.content, ...(r.thought ? { reasoning_content: r.thought } : {}) }, { role: "user", content: "Which colour is the third bar from the left? One word." });
    const again = await ask(first, { effort: "low" });
    report("picture: a turn later", run, stray(again) ?? (/blue/i.test(again.content) ? undefined : `answer: ${again.content.slice(0, 200)}`), `first token ${again.firstS.toFixed(2)} s, ${again.usage?.prompt_tokens_details?.cached_tokens ?? 0} cached`, { timings: again.timings });
    // As teacode sends a tool's picture: the result says it follows, then a user message holds it.
    const tool = await ask([
      { role: "user", content: "Open flag.png and flag2.png and say which two colours each has, top first." },
      { role: "assistant", content: null, tool_calls: [{ id: "call00001", type: "function", function: { name: "read_file", arguments: '{"path":"flag.png"}' } }, { id: "call00002", type: "function", function: { name: "read_file", arguments: '{"path":"flag2.png"}' } }] },
      { role: "tool", tool_call_id: "call00001", content: "(see attached image)" },
      { role: "tool", tool_call_id: "call00002", content: "(see attached image)" },
      { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, picture(flag([250, 210, 20], [20, 40, 200])), picture(flag([10, 130, 50], [250, 250, 250]))] },
    ], { tools: TOOLS });
    report("picture: from a tool", run, stray(tool) ?? (/yellow[\s\S]*blue[\s\S]*green[\s\S]*white/i.test(tool.content) ? undefined : `answer: ${tool.content.slice(0, 300)}`), `first token ${tool.firstS.toFixed(2)} s`, { answer: tool.content });
  }
}

// --- facts in a long prompt ----------------------------------------------------------------

if (only.includes("needle")) {
  const body = text.repeat(20).slice(0, Math.floor(Number(args.long) * 3.6));
  const facts = ["The spare key of the boathouse hangs behind the blue lantern.", "Invoice 7731 was paid by Marta Oduya on 14 March.", "The backup server is called heron-22."];
  let long = body;
  for (const [i, at] of [0.12, 0.5, 0.88].entries()) {
    const cut = long.indexOf("\n", Math.floor(long.length * at));
    long = `${long.slice(0, cut)}\n// NOTE: ${facts[i]}${long.slice(cut)}`;
  }
  const r = await ask([{ role: "user", content: `[${crypto.randomUUID()}]\n<file>\n${long}\n</file>\nThree notes in this file have nothing to do with the code. Answer from them: Where does the spare key hang? Who paid invoice 7731, and when? What is the backup server called?` }]);
  report("facts in a long prompt", 1, stray(r) ?? (/blue lantern/i.test(r.content) && /Marta Oduya/i.test(r.content) && /14(?:th)? (?:of )?March|March 14/i.test(r.content) && /heron-22/i.test(r.content) ? undefined : `answer: ${r.content.slice(0, 400)}`), `${r.usage?.prompt_tokens} tokens, first token ${r.firstS.toFixed(1)} s, ${r.seconds.toFixed(1)} s in all`, { answer: r.content, timings: r.timings });
}

// --- long replies --------------------------------------------------------------------------

if (only.includes("long")) {
  const LONG = [
    "Write a detailed guide of about 2,000 words to keeping bees in a small city garden, with headings.",
    "Écris une nouvelle d'environ 1 200 mots sur une horlogère qui répare l'horloge d'un village, puis résume-la en anglais.",
    "Write a complete TypeScript module of about 250 lines: a small spreadsheet engine with cells, formulas (+ - * /, SUM, references), cycle detection and an evaluate function, with comments.",
  ];
  for (const [i, prompt] of LONG.entries()) {
    const r = await ask([{ role: "user", content: prompt }], { limit: 16000 });
    const odd = (r.content.match(/[\u0400-\u04ff\u0600-\u06ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af\ufffd]/g) ?? []).length;
    report("long reply", i + 1, stray(r) ?? (looped(r.content) || looped(r.thought) ? "loops" : odd > 3 ? `${odd} characters of other scripts` : r.finish !== "stop" ? `ended by ${r.finish}` : r.content.length < 2500 ? `only ${r.content.length} characters` : undefined),
      `${r.usage?.completion_tokens} tokens, ${r.thought.length} characters thought, ${r.content.length} answered, ${(r.usage?.completion_tokens / (r.seconds - r.firstS)).toFixed(1)} tok/s, drafts ${r.timings?.draft_n_accepted ?? "-"}/${r.timings?.draft_n ?? "-"}`, { answer: r.content, timings: r.timings });
  }
}

// --- cancelling ----------------------------------------------------------------------------

if (only.includes("cancel")) {
  const quick = () => ask([{ role: "user", content: `[${crypto.randomUUID()}] What is 12 times 12? Only the number.` }], { effort: "low", limit: 400 });
  const alone = await quick();
  for (const [name, content, after] of [
    ["while writing", "Write 3,000 words about canals.", 120],
    ["while reading", `<file>\n${text.repeat(20).slice(0, 130_000)}\n</file>\nSummarise this.`, 0],
  ] as const) {
    const stop = new AbortController();
    let count = 0;
    const cancelled = ask([{ role: "user", content: `[${crypto.randomUUID()}] ${content}` }], { signal: stop.signal, wrote: () => { if (after && ++count === after) stop.abort(); } }).then(() => "ended by itself", () => "cancelled");
    if (!after) setTimeout(() => stop.abort(), 2_000);
    const how = await cancelled;
    const next = await quick();
    report(`cancel ${name}`, 1, how !== "cancelled" ? how : !next.content.includes("144") ? `the next answer: ${next.content.slice(0, 80)}` : next.firstS > alone.firstS + 6 ? "the next request waited" : undefined, `the next request's first token after ${next.firstS.toFixed(2)} s, ${alone.firstS.toFixed(2)} s with nothing before it`);
  }
}

console.log(`${results.filter((r) => r.ok).length} of ${results.length} right`);
if (args.out) await Bun.write(args.out, `${JSON.stringify({ model, at: new Date().toISOString(), effort: args.effort, results }, null, 1)}\n`);
