// From the `models` subpath, not the root: see pi-provider.ts (compiled-daemon init order).
import { createProvider } from "@earendil-works/pi-ai/models";
import {
  type Model,
  type MutableModels,
  type OpenAICompletionsCompat,
  type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ModelInfo, OpenAICompatEndpoint, ReasoningLevel } from "@teacode/protocol";

/**
 * OpenAI-compatible model servers: local inference servers found by probing
 * their default ports (Ollama, vLLM, LM Studio, llama.cpp) and endpoints the
 * owner added in settings.json (`endpoints`). Each reachable server becomes a
 * pi-ai custom provider on the MutableModels the PiAiProviderAdapter streams
 * through, so its models list and stream like any other pi-ai model.
 */

export type LocalServerKind = "ollama" | "vllm" | "lmstudio" | "llamacpp";

export interface OpenAICompatSource {
  /** pi-ai provider id and teacode `ModelInfo.provider`, e.g. "ollama" or an endpoint's name. */
  providerId: string;
  /** Human name, e.g. "Ollama". */
  label: string;
  /** Mention-safe agent alias (letters, digits, `.`, `_`, `-`), e.g. "Ollama". */
  alias: string;
  kind: LocalServerKind | "custom";
  /** Ends in `/v1`. */
  baseUrl: string;
  apiKey?: string;
}

/** Default ports of the usual local servers, probed on 127.0.0.1. */
export const LOCAL_OPENAI_SERVERS: readonly OpenAICompatSource[] = [
  { providerId: "ollama", label: "Ollama", alias: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  { providerId: "vllm", label: "vLLM", alias: "vLLM", kind: "vllm", baseUrl: "http://127.0.0.1:8000/v1" },
  { providerId: "lmstudio", label: "LM Studio", alias: "LMStudio", kind: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1" },
  { providerId: "llamacpp", label: "llama.cpp", alias: "LlamaCpp", kind: "llamacpp", baseUrl: "http://127.0.0.1:8080/v1" },
];

/** Context window when a server doesn't say. */
const DEFAULT_CONTEXT_WINDOW = 32_768;
/**
 * Ollama serves the OpenAI API with its own runtime context (num_ctx), which
 * the API can't change; a prompt past it is silently truncated from the front
 * (the oldest messages go, sometimes the only user message, and the chat
 * template then fails). So the window we report is the runtime one, never the
 * trained one. When neither the model (Modelfile `num_ctx`), the loaded model
 * (`/api/ps`) nor OLLAMA_CONTEXT_LENGTH says, this is Ollama's own documented
 * default: newer servers pick more from the VRAM (32k from 24 GiB), but 4096
 * is what every version falls back to.
 */
export const OLLAMA_DEFAULT_NUM_CTX = 4_096;
const LOCAL_PROBE_TIMEOUT_MS = 800;
const ENDPOINT_PROBE_TIMEOUT_MS = 3_000;
/** Keyless servers still need some key: pi-ai refuses to stream without one. */
const PLACEHOLDER_API_KEY = "teacode-local";

/** `.../v1` without a trailing slash; a base URL without a version segment gets `/v1`. */
export function normalizeBaseUrl(raw: string): string {
  let url = raw.trim().replace(/\/+$/, "");
  if (url.endsWith("/chat/completions")) url = url.slice(0, -"/chat/completions".length);
  if (url.endsWith("/models")) url = url.slice(0, -"/models".length);
  if (!/\/v\d+[a-z]*$/i.test(url)) url = `${url}/v1`;
  return url;
}

/** Mention-safe alias from a free-form name ("my vllm box" -> "MyVllmBox"). */
export function aliasFromName(name: string): string {
  const parts = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const alias = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
  return alias || "Local";
}

/** Sources for the owner's own endpoints (settings.json `endpoints`). */
export function endpointSources(endpoints: readonly OpenAICompatEndpoint[]): OpenAICompatSource[] {
  return endpoints.map((e) => ({
    providerId: e.name,
    label: e.name,
    alias: aliasFromName(e.name),
    kind: "custom" as const,
    baseUrl: normalizeBaseUrl(e.baseUrl),
    apiKey: e.apiKey || undefined,
  }));
}

/**
 * A readable name for a served model id. Ollama ids can be whole Hugging Face
 * paths with a quant tag ("hf.co/mradermacher/Qwen3.5-9B-heretic-GGUF:Q4_K_M"):
 * keep the last path segment and the tag, drop the "-GGUF" packaging suffix.
 */
export function displayNameForModelId(id: string): string {
  const colon = id.lastIndexOf(":");
  const slash = id.lastIndexOf("/");
  const hasTag = colon > slash && colon > 0;
  const path = hasTag ? id.slice(0, colon) : id;
  const tag = hasTag ? id.slice(colon + 1) : "";
  let base = path.slice(path.lastIndexOf("/") + 1) || path;
  base = base.replace(/[-_.]gguf$/i, "");
  return tag && tag !== "latest" ? `${base}:${tag}` : base;
}

export interface DiscoveredModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  input: ("text" | "image")[];
  /** Present for a model that thinks (Ollama `thinking` capability): what effort it accepts. */
  reasoning?: LocalReasoning;
}

/**
 * The reasoning effort a local model accepts, worked out from its chat template.
 * `levels` is what the pickers offer (`none` = thinking can be turned off);
 * `omitEffort` is the `reasoning_effort` value that equals the template's own
 * default: it is left out of the request instead of sent, so the default turn
 * behaves exactly as it did before efforts existed.
 */
export interface LocalReasoning {
  levels: ReasoningLevel[];
  defaultLevel: ReasoningLevel;
  omitEffort?: string;
}

/** What `/api/show` told us about one Ollama model; cached per model revision. */
interface OllamaDetails {
  /** The trained context (`model_info.*.context_length`). */
  contextLength?: number;
  /** The context the model is set to run with (`num_ctx` in its Modelfile parameters). */
  numCtx?: number;
  capabilities?: string[];
  template?: string;
}

interface ProbeOptions {
  timeoutMs: number;
  fetch: typeof fetch;
  /** `/api/show` answers keyed by server, model and revision, so a re-probe costs no extra calls. */
  showCache?: Map<string, OllamaDetails>;
}

const LEVEL_ORDER: readonly ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];

function asLevel(word: string): ReasoningLevel | undefined {
  const w = word.trim().toLowerCase();
  return (LEVEL_ORDER as readonly string[]).includes(w) ? (w as ReasoningLevel) : undefined;
}

function sortedLevels(levels: Iterable<ReasoningLevel>): ReasoningLevel[] {
  const set = new Set(levels);
  return LEVEL_ORDER.filter((l) => set.has(l));
}

/** Quoted words in a Jinja tuple body like `'xhigh', 'medium', 'low'`. */
function quotedWords(body: string): string[] {
  return [...body.matchAll(/['"]([A-Za-z]+)['"]/g)].map((m) => m[1]!.toLowerCase());
}

/**
 * What a Jinja chat template accepts for `reasoning_effort`: the default (from
 * `reasoning_effort|default('xhigh')`) and the allowed values (from the
 * `... not in ('xhigh', 'medium', 'low')` guard, or failing that the "Supported
 * types are ..." text of its error). Null when the template doesn't use the variable.
 */
export function parseEffortTemplate(template: string): { accepted: ReasoningLevel[]; defaultLevel?: ReasoningLevel } | null {
  if (!/\breasoning_effort\b/.test(template)) return null;
  const rawDefault = /\breasoning_effort\s*\|\s*default\(\s*(['"])([A-Za-z]+)\1/.exec(template)?.[2];
  let words: string[] | undefined;
  for (const m of template.matchAll(/\bnot\s+in\s*[(\[]([^)\]]*)[)\]]/g)) {
    const found = quotedWords(m[1]!);
    if (found.some((w) => asLevel(w) && w !== "none")) {
      words = found;
      break;
    }
  }
  if (!words) {
    const said = /supported\s+(?:types|values|levels|efforts)\s+(?:are|is)\s*:?\s*([^'"\n]+)/i.exec(template)?.[1];
    if (said) words = said.split(/[,\s]+/).map((w) => w.replace(/[^A-Za-z]/g, "").toLowerCase()).filter(Boolean);
  }
  const accepted = sortedLevels(
    (words ?? []).map(asLevel).filter((l): l is ReasoningLevel => l !== undefined && l !== "none"),
  );
  const defaultLevel = rawDefault ? asLevel(rawDefault) : undefined;
  if (accepted.length === 0) {
    // Uses the variable but we can't read what it allows: what Ollama itself understands, plus its default.
    const base: ReasoningLevel[] = ["low", "medium", "high"];
    if (defaultLevel && defaultLevel !== "none") base.push(defaultLevel);
    return { accepted: sortedLevels(base), defaultLevel };
  }
  return { accepted, defaultLevel };
}

/**
 * Reasoning efforts for one Ollama model from its `/api/show` answer; undefined
 * when it doesn't think.
 *  - template with `reasoning_effort`: exactly the values it accepts (any other
 *    raises inside the template), its own default, and `none` when the template
 *    also has `enable_thinking`;
 *  - otherwise: gpt-oss style models take low/medium/high and can't be switched
 *    off; every other thinking model is on/off, "medium" meaning on.
 */
export function ollamaReasoning(
  details: { capabilities?: string[]; template?: string },
  modelId = "",
): LocalReasoning | undefined {
  if (!details.capabilities?.includes("thinking")) return undefined;
  const template = details.template ?? "";
  const effort = parseEffortTemplate(template);
  if (effort) {
    const levels = new Set<ReasoningLevel>(effort.accepted);
    if (/\benable_thinking\b/.test(template)) levels.add("none");
    const defaultLevel: ReasoningLevel =
      effort.defaultLevel && effort.defaultLevel !== "none" && levels.has(effort.defaultLevel)
        ? effort.defaultLevel
        : levels.has("medium")
          ? "medium"
          : (sortedLevels(levels).find((l) => l !== "none") ?? "medium");
    return {
      levels: sortedLevels(levels),
      defaultLevel,
      omitEffort: effort.defaultLevel === defaultLevel ? defaultLevel : undefined,
    };
  }
  if (/gpt-oss/i.test(modelId) || /\bThinkLevel\b/.test(template)) {
    return { levels: ["low", "medium", "high"], defaultLevel: "medium", omitEffort: "medium" };
  }
  return { levels: ["none", "medium"], defaultLevel: "medium", omitEffort: "medium" };
}

/** pi-ai's view of a model's levels: which exist and what `reasoning_effort` each one sends. */
function thinkingLevelMapFor(reasoning: LocalReasoning): NonNullable<Model<"openai-completions">["thinkingLevelMap"]> {
  const has = (l: ReasoningLevel) => reasoning.levels.includes(l);
  return {
    off: has("none") ? "none" : null,
    minimal: null,
    low: has("low") ? "low" : null,
    medium: has("medium") ? "medium" : null,
    high: has("high") ? "high" : null,
    // pi-ai only offers xhigh when it is mapped explicitly.
    ...(has("xhigh") ? { xhigh: "xhigh" } : {}),
  };
}

async function fetchJson(
  url: string,
  opts: ProbeOptions,
  init: RequestInit = {},
): Promise<unknown | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  try {
    const res = await opts.fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
}

/** `num_ctx` from the Modelfile `parameters` text of `/api/show` ("num_ctx                        16384"). */
export function parseNumCtx(parameters: unknown): number | undefined {
  if (typeof parameters !== "string") return undefined;
  const m = /^\s*num_ctx\s+(\d+)\s*$/m.exec(parameters);
  return m ? positiveInt(Number(m[1])) : undefined;
}

/** `/api/ps`: the context length each currently loaded model runs with, keyed by model name (no `:latest`). */
async function ollamaLoadedContexts(source: OpenAICompatSource, opts: ProbeOptions): Promise<Map<string, number>> {
  const root = source.baseUrl.replace(/\/v\d+[a-z]*$/i, "");
  const body = await fetchJson(`${root}/api/ps`, opts);
  const out = new Map<string, number>();
  const rows = body && typeof body === "object" ? (body as { models?: unknown }).models : undefined;
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as { name?: unknown; model?: unknown; context_length?: unknown };
    const ctx = positiveInt(r.context_length);
    if (!ctx) continue;
    for (const n of [r.name, r.model]) if (typeof n === "string") out.set(n.replace(/:latest$/, ""), ctx);
  }
  return out;
}

/** OLLAMA_CONTEXT_LENGTH of this process, read only when the server runs on this machine. */
function localServerContextEnv(source: OpenAICompatSource): number | undefined {
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(source.baseUrl)) return undefined;
  const raw = process.env.OLLAMA_CONTEXT_LENGTH;
  return raw && /^\d+$/.test(raw.trim()) ? positiveInt(Number(raw)) : undefined;
}

/**
 * The context an Ollama model really runs with, never above what it was trained for:
 * its Modelfile `num_ctx`, else what it is loaded with now (`/api/ps`), else the
 * server's OLLAMA_CONTEXT_LENGTH where we can see it, else Ollama's default.
 */
export function ollamaRuntimeContext(
  details: Pick<OllamaDetails, "contextLength" | "numCtx"> | null,
  loaded?: number,
  serverDefault?: number,
): number {
  const runtime = details?.numCtx ?? loaded ?? serverDefault ?? OLLAMA_DEFAULT_NUM_CTX;
  return details?.contextLength ? Math.min(details.contextLength, runtime) : runtime;
}

/** Ollama's native `/api/show`: trained context length, Modelfile num_ctx, capabilities (vision, thinking, embedding) and chat template. */
async function ollamaDetails(
  source: OpenAICompatSource,
  id: string,
  opts: ProbeOptions,
  revision = "",
): Promise<OllamaDetails | null> {
  const cacheKey = `${source.baseUrl}\n${id}\n${revision}`;
  const cached = revision ? opts.showCache?.get(cacheKey) : undefined;
  if (cached) return cached;
  const root = source.baseUrl.replace(/\/v\d+[a-z]*$/i, "");
  const body = await fetchJson(`${root}/api/show`, opts, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: id }),
  });
  if (!body || typeof body !== "object") return null;
  const obj = body as {
    model_info?: Record<string, unknown>;
    capabilities?: unknown;
    template?: unknown;
    parameters?: unknown;
  };
  let contextLength: number | undefined;
  for (const [k, v] of Object.entries(obj.model_info ?? {})) {
    if (k.endsWith(".context_length")) contextLength = positiveInt(v) ?? contextLength;
  }
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  const template = typeof obj.template === "string" ? obj.template : undefined;
  const details: OllamaDetails = { contextLength, numCtx: parseNumCtx(obj.parameters), capabilities, template };
  if (revision) opts.showCache?.set(cacheKey, details);
  return details;
}

/**
 * `GET <baseUrl>/models`. Null when the server isn't there (refused, timed
 * out, not JSON); an empty list when it answers with no chat models.
 */
export async function listServerModels(
  source: OpenAICompatSource,
  opts: Partial<ProbeOptions> = {},
): Promise<DiscoveredModel[] | null> {
  const probe: ProbeOptions = {
    timeoutMs: opts.timeoutMs ?? (source.kind === "custom" ? ENDPOINT_PROBE_TIMEOUT_MS : LOCAL_PROBE_TIMEOUT_MS),
    fetch: opts.fetch ?? fetch,
    showCache: opts.showCache,
  };
  const headers: Record<string, string> = { accept: "application/json" };
  if (source.apiKey) headers.authorization = `Bearer ${source.apiKey}`;
  const body = await fetchJson(`${source.baseUrl}/models`, probe, { headers });
  if (!body || typeof body !== "object") return null;
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;

  const rows = data.filter(
    (d): d is Record<string, unknown> => Boolean(d) && typeof d === "object" && typeof (d as { id?: unknown }).id === "string",
  );
  // `/api/ps` is asked once, and only for a model whose own context isn't set.
  let loadedContexts: Promise<Map<string, number>> | undefined;
  const out = await Promise.all(
    rows.map(async (row): Promise<DiscoveredModel | null> => {
      const id = row.id as string;
      let contextWindow =
        positiveInt(row.max_model_len) ?? // vLLM
        positiveInt(row.context_length) ?? // OpenRouter-style proxies
        positiveInt(row.max_context_length) ?? // LM Studio
        positiveInt((row.meta as Record<string, unknown> | undefined)?.n_ctx_train) ?? // llama.cpp
        DEFAULT_CONTEXT_WINDOW;
      let input: ("text" | "image")[] = ["text"];
      let reasoning: LocalReasoning | undefined;
      if (source.kind === "ollama") {
        // `created` is the model's modified time: a changed model is shown again.
        const revision = typeof row.created === "number" ? String(row.created) : "";
        const details = await ollamaDetails(source, id, probe, revision);
        if (details?.capabilities?.includes("embedding") && !details.capabilities.includes("completion")) return null;
        if (details?.capabilities?.includes("vision")) input = ["text", "image"];
        let loaded: number | undefined;
        if (!details?.numCtx) {
          loadedContexts ??= ollamaLoadedContexts(source, probe);
          loaded = (await loadedContexts).get(id.replace(/:latest$/, ""));
        }
        contextWindow = ollamaRuntimeContext(details, loaded, localServerContextEnv(source));
        if (details) reasoning = ollamaReasoning(details, id);
      }
      // Embedding and reranker models can't chat.
      if (/embed|rerank/i.test(id.slice(id.lastIndexOf("/") + 1))) {
        return null;
      }
      return {
        id,
        name: displayNameForModelId(id),
        contextWindow,
        maxTokens: maxTokensFor(contextWindow),
        input,
        ...(reasoning ? { reasoning } : {}),
      };
    }),
  );
  return out.filter((m): m is DiscoveredModel => m !== null);
}

/**
 * Reply budget for a local model: a quarter of its window (the prompt needs the
 * rest), within 1k..16k, and never more than half of a tiny window.
 */
export function maxTokensFor(contextWindow: number): number {
  return Math.min(Math.max(1_024, Math.min(16_384, Math.floor(contextWindow / 4))), Math.floor(contextWindow / 2));
}

/** Request quirks most OpenAI-compatible servers share. */
export function compatFor(kind: OpenAICompatSource["kind"]): OpenAICompletionsCompat {
  return {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
    // Every server here accepts max_tokens; not all know max_completion_tokens.
    maxTokensField: "max_tokens",
    supportsUsageInStreaming: kind !== "lmstudio",
    supportsStrictMode: false,
  };
}

/** The pi-ai provider for one reachable server. */
export function buildCompatProvider(source: OpenAICompatSource, models: readonly DiscoveredModel[]): Provider {
  const compat = compatFor(source.kind);
  const piModels: Model<"openai-completions">[] = models.map((m) => ({
    id: m.id,
    name: m.name,
    api: "openai-completions",
    provider: source.providerId,
    baseUrl: source.baseUrl,
    reasoning: Boolean(m.reasoning),
    ...(m.reasoning ? { thinkingLevelMap: thinkingLevelMapFor(m.reasoning) } : {}),
    input: m.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    // A model with efforts gets `reasoning_effort` in the request (pi-ai maps the level through thinkingLevelMap).
    compat: m.reasoning ? { ...compat, supportsReasoningEffort: true } : compat,
  }));
  const apiKey = source.apiKey || PLACEHOLDER_API_KEY;
  return createProvider({
    id: source.providerId,
    name: source.label,
    baseUrl: source.baseUrl,
    auth: {
      apiKey: {
        name: source.apiKey ? `${source.label} API key` : `${source.label} (no key)`,
        resolve: async () => ({ auth: { apiKey }, source: source.apiKey ? "settings.json" : "local" }),
      },
    },
    models: piModels,
    api: openAICompletionsApi(),
  });
}

export interface OpenAICompatDiscoveryOptions {
  /** Probe the usual local servers' default ports. Default true. */
  probeLocal?: boolean;
  /** Which local servers to probe (tests). Default LOCAL_OPENAI_SERVERS. */
  localServers?: readonly OpenAICompatSource[];
  /** The owner's endpoints (settings.json). */
  endpoints?: readonly OpenAICompatEndpoint[];
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/**
 * Finds reachable OpenAI-compatible servers and keeps one pi-ai provider per
 * server registered on `models`. Providers of servers that went away are removed.
 */
export class OpenAICompatDiscovery {
  private endpoints: readonly OpenAICompatEndpoint[];
  private readonly registered = new Map<string, OpenAICompatSource>();
  /** Reasoning efforts of the models found by the last refresh, keyed `provider\n model`. */
  private reasoning = new Map<string, LocalReasoning>();
  private readonly showCache = new Map<string, OllamaDetails>();
  private inflight: Promise<OpenAICompatSource[]> | null = null;

  constructor(
    private readonly models: MutableModels,
    private readonly opts: OpenAICompatDiscoveryOptions = {},
  ) {
    this.endpoints = opts.endpoints ?? [];
  }

  setEndpoints(endpoints: readonly OpenAICompatEndpoint[]): void {
    this.endpoints = endpoints;
  }

  /** Provider ids registered by the last refresh. */
  providerIds(): string[] {
    return [...this.registered.keys()];
  }

  sourceFor(providerId: string): OpenAICompatSource | undefined {
    return this.registered.get(providerId);
  }

  /** Every source that would be probed now; an endpoint whose name matches a local preset replaces it. */
  sources(): OpenAICompatSource[] {
    const custom = endpointSources(this.endpoints);
    const taken = new Set(custom.map((s) => s.providerId));
    const local = this.opts.probeLocal === false ? [] : (this.opts.localServers ?? LOCAL_OPENAI_SERVERS);
    return [...local.filter((s) => !taken.has(s.providerId)), ...custom];
  }

  /** Probe every source at once and (re)register the reachable ones. Concurrent calls share one probe. */
  refresh(): Promise<OpenAICompatSource[]> {
    this.inflight ??= this.doRefresh().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async doRefresh(): Promise<OpenAICompatSource[]> {
    const sources = this.sources();
    const found = await Promise.all(
      sources.map(async (source) => {
        const models = await listServerModels(source, {
          timeoutMs: this.opts.timeoutMs,
          fetch: this.opts.fetch,
          showCache: this.showCache,
        });
        return { source, models };
      }),
    );
    const live = new Map<string, OpenAICompatSource>();
    const reasoning = new Map<string, LocalReasoning>();
    for (const { source, models } of found) {
      if (!models || models.length === 0) continue;
      this.models.setProvider(buildCompatProvider(source, models));
      live.set(source.providerId, source);
      for (const m of models) if (m.reasoning) reasoning.set(`${source.providerId}\n${m.id}`, m.reasoning);
    }
    this.reasoning = reasoning;
    for (const id of this.registered.keys()) {
      if (!live.has(id)) this.models.deleteProvider(id);
    }
    this.registered.clear();
    for (const [id, s] of live) this.registered.set(id, s);
    return [...live.values()];
  }

  /** teacode's view of a model row from one of these servers: alias, description, no prompt cache. */
  decorate(info: ModelInfo): ModelInfo {
    const source = this.registered.get(info.provider);
    if (!source) return info;
    const host = (() => {
      try {
        return new URL(source.baseUrl).host;
      } catch {
        return source.baseUrl;
      }
    })();
    const reasoning = this.reasoning.get(`${info.provider}\n${info.id}`);
    return {
      ...info,
      agentAlias: source.alias,
      supportsPromptCache: false,
      description: `${source.label} at ${host}`,
      // The levels the model's own template accepts, not pi-ai's generic ladder.
      ...(reasoning
        ? {
            supportsReasoning: true,
            defaultReasoning: reasoning.defaultLevel,
            supportedReasoningLevels: reasoning.levels,
          }
        : {}),
    };
  }

  /**
   * Last touch on a request body before it goes out: a `reasoning_effort` equal
   * to the template's own default is dropped, so the model runs exactly as it
   * does with no effort and a server that doesn't take that value never sees it.
   */
  adjustPayload(model: { provider: string; id: string }, payload: unknown): unknown {
    const omit = this.reasoning.get(`${model.provider}\n${model.id}`)?.omitEffort;
    if (!omit || !payload || typeof payload !== "object") return payload;
    const body = payload as Record<string, unknown>;
    if (body.reasoning_effort !== omit) return payload;
    const { reasoning_effort: _dropped, ...rest } = body;
    return rest;
  }
}
