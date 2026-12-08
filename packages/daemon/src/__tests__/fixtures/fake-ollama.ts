// A fake Ollama server for tests, as faithful to the real one as teacode needs:
// /v1/models, /api/show, /api/ps, /api/version and a streamed /api/chat.
//
// /api/chat follows ollama/ollama main (server/routes.go ChatHandler, api/types.go,
// llm/llama_server.go, types/model/thinking.go, model/renderers/thinking.go):
//  - NDJSON lines `{"model","created_at","message":{"role":"assistant","content":...,
//    "thinking"?,"tool_calls"?},"done":false}`, then a final `"done":true` line with
//    `done_reason` and the metrics (prompt_eval_count = cached + evaluated prompt tokens,
//    prompt_eval_cached_count, eval_count, durations in ns);
//  - tool calls arrive whole, each with a server-made `id` and `function.index`, and
//    object `arguments`;
//  - errors before the stream are an HTTP status with `{"error": "..."}`; errors after
//    it started are a final `{"error": "..."}` line;
//  - `think`: a model with `thinking` metadata keeps a listed value and gets its default
//    for any other name (ResolveThinking); one without metadata only takes booleans and
//    low/medium/high/max (ValidateLegacyThinking, a 400 otherwise); a model without the
//    thinking capability refuses `think: true` with a 400;
//  - context: the window is `options.num_ctx`, else the Modelfile `num_ctx`, else what the
//    model is loaded with, else the server's own pick (`defaultNumCtx`, 4096 unless the test
//    makes it bigger like a server with a lot of VRAM). A model is loaded by a chat or an
//    empty /api/generate and then shows in /api/ps with its `context_length`.
//    With `truncate: false` and `shift: false` a prompt that doesn't fit is a 400 with
//    promptTooLongMessage. Otherwise the oldest messages are dropped until it fits
//    (system messages and the last message always stay), without a word.
// Tokens are counted as characters / 4 (Ollama tokenizes the rendered template).
import type { Server } from "bun";

export const PROMPT_TOO_LONG =
  "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length";

export interface FakeOllamaModel {
  id: string;
  capabilities: string[];
  /** Modelfile `parameters` text, e.g. "num_ctx 16384". */
  parameters?: string;
  template?: string;
  /** `/api/show` `thinking`. */
  thinking?: { values: Array<boolean | string>; default: boolean | string };
  /** Trained context (`model_info.*.context_length`). */
  contextLength?: number;
}

export interface WireToolCall {
  id?: string;
  function: { index?: number; name: string; arguments: Record<string, unknown> };
}

export interface WireMessage {
  role: string;
  content: string;
  thinking?: string;
  images?: string[];
  tool_calls?: WireToolCall[];
  tool_name?: string;
  tool_call_id?: string;
}

export interface ChatBody {
  model: string;
  messages: WireMessage[];
  stream?: boolean;
  tools?: Array<{ type: string; function: { name: string; description?: string; parameters?: unknown } }>;
  think?: boolean | string;
  truncate?: boolean;
  shift?: boolean;
  options?: Record<string, unknown>;
}

/** What the fake model says: pieces streamed in order, then how it stopped. */
export interface Script {
  thinking?: string[];
  content?: string[];
  /** Tool calls, sent whole in one chunk; `id: null` leaves the id out (older servers). */
  toolCalls?: Array<{ name: string; arguments: Record<string, unknown>; id?: string | null }>;
  doneReason?: "stop" | "length";
  /** Tokens served from the prefix cache. */
  cached?: number;
  /** Fail mid-stream with this error after the content. */
  midStreamError?: string;
}

/** What the fake did with one /api/chat request. */
export interface ChatSeen {
  body: ChatBody;
  /** The `think` value the model ran with (after Ollama's own resolution). */
  think?: boolean | string;
  numCtx: number;
  /** Messages kept after any truncation. */
  kept: WireMessage[];
  promptTokens: number;
  status: number;
}

export interface FakeOllamaOptions {
  models: FakeOllamaModel[];
  version?: string;
  /** Models loaded from the start (`/api/ps`). Chats and `load` add more. */
  loaded?: Array<{ name: string; context_length?: number }>;
  /** The context Ollama picks for a model that sets none and isn't loaded (it depends on the VRAM). Default 4096. */
  defaultNumCtx?: number;
  /** /api/generate fails (a server that can't preload, a model that won't load by itself). */
  failLoad?: boolean;
  /** The model's reply to one request; `n` counts /api/chat requests from 0. */
  respond?: (body: ChatBody, n: number) => Script;
  /** Override the "does it fit" decision (default: characters / 4 against the window). */
  overflow?: (body: ChatBody, promptTokens: number, numCtx: number) => boolean;
}

const DEFAULT_NUM_CTX = 4_096;

function numCtxOf(parameters: string | undefined): number | undefined {
  const m = parameters ? /^\s*num_ctx\s+(\d+)\s*$/m.exec(parameters) : null;
  return m ? Number(m[1]) : undefined;
}

function tokens(messages: WireMessage[], tools: ChatBody["tools"]): number {
  let chars = tools ? JSON.stringify(tools).length : 0;
  let images = 0;
  for (const m of messages) {
    chars += m.content.length + (m.thinking?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);
    images += m.images?.length ?? 0;
  }
  return Math.ceil(chars / 4) + images * 768;
}

/** Ollama's thinking resolution: the value the model runs with, or an error (status, message). */
function resolveThink(model: FakeOllamaModel, think: unknown): { value?: boolean | string } | { status: number; error: string } {
  if (think !== undefined && think !== null && typeof think !== "boolean" && typeof think !== "string") {
    return { status: 400, error: "think must be a boolean or string" };
  }
  const requested = think as boolean | string | null | undefined;
  const meta = model.thinking;
  if (!meta && typeof requested === "string" && !["low", "medium", "high", "max"].includes(requested)) {
    return {
      status: 400,
      error: `invalid think value: "${requested}" (must be "high", "medium", "low", "max", true, or false)`,
    };
  }
  let value: boolean | string | undefined = requested ?? undefined;
  if (meta) {
    if (requested === false && !meta.values.includes(false)) value = meta.values[0];
    else if (requested === undefined || requested === null) value = meta.default;
    else if (typeof requested === "string" && !meta.values.includes(requested)) value = meta.default;
  }
  if (model.capabilities.includes("thinking")) {
    if (value === undefined && !meta) value = true;
  } else if (value === true || typeof value === "string") {
    return { status: 400, error: `"${model.id}" does not support thinking` };
  }
  return { value };
}

export function fakeOllama(opts: FakeOllamaOptions) {
  const chats: ChatSeen[] = [];
  const paths: string[] = [];
  /** Bodies of /api/generate requests (loads). */
  const generates: Array<Record<string, unknown>> = [];
  /** Loaded models: name to context_length (as `/api/ps` lists them). */
  const loaded = new Map<string, number | undefined>((opts.loaded ?? []).map((l) => [l.name, l.context_length]));
  let defaultNumCtx = opts.defaultNumCtx ?? DEFAULT_NUM_CTX;
  let toolIds = 0;
  const server: Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      paths.push(url.pathname);
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
      if (url.pathname === "/api/version") return Response.json({ version: opts.version ?? "0.40.21" });
      if (url.pathname === "/api/ps") {
        return Response.json({
          models: [...loaded].map(([name, context_length]) => ({ name, model: name, ...(context_length ? { context_length } : {}) })),
        });
      }
      if (url.pathname === "/api/generate") {
        generates.push(body ?? {});
        if (opts.failLoad) return Response.json({ error: "no" }, { status: 500 });
        const m = opts.models.find((x) => x.id === body?.model);
        if (!m) return Response.json({ error: `model '${String(body?.model)}' not found` }, { status: 404 });
        // An empty prompt loads the model.
        if (!body?.prompt) {
          const requested = Number((body?.options as Record<string, unknown> | undefined)?.num_ctx) || undefined;
          loaded.set(m.id, requested ?? numCtxOf(m.parameters) ?? loaded.get(m.id) ?? defaultNumCtx);
          return Response.json({ model: m.id, response: "", done: true, done_reason: "load" });
        }
        return Response.json({ error: "not supported by the fake" }, { status: 400 });
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: opts.models.map((m) => ({ id: m.id, object: "model", created: 1_700_000_000, owned_by: "library" })),
        });
      }
      if (url.pathname === "/api/show") {
        const m = opts.models.find((x) => x.id === body?.model);
        if (!m) return Response.json({ error: `model '${String(body?.model)}' not found` }, { status: 404 });
        return Response.json({
          capabilities: m.capabilities,
          template: m.template,
          parameters: m.parameters,
          model_info: { "general.architecture": "qwen35", "qwen35.context_length": m.contextLength ?? 262_144 },
          ...(m.thinking ? { thinking: m.thinking } : {}),
        });
      }
      if (url.pathname === "/api/chat") return chat(body as unknown as ChatBody);
      return new Response("404 page not found", { status: 404 });
    },
  });

  function chat(body: ChatBody): Response {
    const n = chats.length;
    const model = opts.models.find((m) => m.id === body.model);
    const seen: ChatSeen = { body, numCtx: 0, kept: [], promptTokens: 0, status: 200 };
    chats.push(seen);
    const fail = (status: number, error: string) => {
      seen.status = status;
      return Response.json({ error }, { status });
    };
    if (!model) return fail(404, `model '${body.model}' not found`);
    const think = resolveThink(model, body.think);
    if ("error" in think) return fail(think.status, think.error);
    seen.think = think.value;
    const numCtx = Number(body.options?.num_ctx) || numCtxOf(model.parameters) || loaded.get(model.id) || defaultNumCtx;
    seen.numCtx = numCtx;
    loaded.set(model.id, numCtx);

    const truncate = body.truncate === undefined || body.truncate;
    const shift = body.shift === undefined || body.shift;
    let kept = body.messages;
    const fits = (msgs: WireMessage[]) => {
      const t = tokens(msgs, body.tools);
      return !(opts.overflow ? opts.overflow(body, t, numCtx) : t >= numCtx);
    };
    if (truncate) {
      // chatPrompt: drop from the front, keeping the system messages and always the last message.
      for (let i = 0; i < body.messages.length; i++) {
        const system = body.messages.slice(0, i).filter((m) => m.role === "system");
        const candidate = [...system, ...body.messages.slice(i)];
        if (fits(candidate) || i === body.messages.length - 1) {
          kept = candidate;
          break;
        }
      }
    }
    seen.kept = kept;
    seen.promptTokens = tokens(kept, body.tools);
    if (!fits(kept) && !shift) return fail(400, PROMPT_TOO_LONG);

    const script = opts.respond?.(body, n) ?? { content: ["Hello", " there"] };
    const created = () => new Date().toISOString();
    const line = (o: object) => `${JSON.stringify(o)}\n`;
    const piece = (message: Record<string, unknown>) =>
      line({ model: body.model, created_at: created(), message: { role: "assistant", content: "", ...message }, done: false });
    let out = "";
    let evalCount = 0;
    for (const t of script.thinking ?? []) {
      out += piece({ thinking: t });
      evalCount++;
    }
    for (const c of script.content ?? []) {
      out += piece({ content: c });
      evalCount++;
    }
    if (script.toolCalls?.length) {
      out += piece({
        tool_calls: script.toolCalls.map((tc, index) => ({
          ...(tc.id === null ? {} : { id: tc.id ?? `call_${(++toolIds).toString().padStart(8, "0")}` }),
          function: { index, name: tc.name, arguments: tc.arguments },
        })),
      });
      evalCount++;
    }
    if (script.midStreamError) {
      out += line({ error: script.midStreamError });
    } else {
      const cached = Math.min(script.cached ?? 0, seen.promptTokens);
      out += line({
        model: body.model,
        created_at: created(),
        message: { role: "assistant", content: "" },
        done: true,
        done_reason: script.doneReason ?? "stop",
        total_duration: 1_000_000,
        load_duration: 100_000,
        prompt_eval_count: seen.promptTokens,
        prompt_eval_cached_count: cached,
        prompt_eval_duration: 500_000,
        eval_count: evalCount,
        eval_duration: 400_000,
      });
    }
    return new Response(out, { headers: { "content-type": "application/x-ndjson" } });
  }

  const source = (alias = "Ollama") => ({
    providerId: "ollama",
    label: "Ollama",
    alias,
    kind: "ollama" as const,
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
  });
  return {
    server,
    chats,
    paths,
    generates,
    source,
    /** The models Ollama has in memory now, with their contexts. */
    loaded: () => new Map(loaded),
    /** Drop a model from memory (keep_alive ran out). */
    unload: (id: string) => void loaded.delete(id),
    /** The server picks another default from now on (more VRAM, an env change). */
    setDefaultNumCtx: (n: number) => void (defaultNumCtx = n),
  };
}
