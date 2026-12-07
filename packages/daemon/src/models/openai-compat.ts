// From the `models` subpath, not the root: see pi-provider.ts (compiled-daemon init order).
import { createProvider } from "@earendil-works/pi-ai/models";
import {
  type Model,
  type MutableModels,
  type OpenAICompletionsCompat,
  type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { ModelInfo, OpenAICompatEndpoint } from "@teacode/protocol";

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
 * the API can't change; reporting the model's full trained context would let
 * prompts grow far past what it keeps. Cap what we report.
 */
const OLLAMA_CONTEXT_CAP = 32_768;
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
}

interface ProbeOptions {
  timeoutMs: number;
  fetch: typeof fetch;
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

/** Ollama's native `/api/show`: trained context length and capabilities (vision, embedding). */
async function ollamaDetails(
  source: OpenAICompatSource,
  id: string,
  opts: ProbeOptions,
): Promise<{ contextLength?: number; capabilities?: string[] } | null> {
  const root = source.baseUrl.replace(/\/v\d+[a-z]*$/i, "");
  const body = await fetchJson(`${root}/api/show`, opts, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: id }),
  });
  if (!body || typeof body !== "object") return null;
  const obj = body as { model_info?: Record<string, unknown>; capabilities?: unknown };
  let contextLength: number | undefined;
  for (const [k, v] of Object.entries(obj.model_info ?? {})) {
    if (k.endsWith(".context_length")) contextLength = positiveInt(v) ?? contextLength;
  }
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  return { contextLength, capabilities };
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
      if (source.kind === "ollama") {
        const details = await ollamaDetails(source, id, probe);
        if (details?.capabilities?.includes("embedding") && !details.capabilities.includes("completion")) return null;
        if (details?.capabilities?.includes("vision")) input = ["text", "image"];
        contextWindow = Math.min(details?.contextLength ?? DEFAULT_CONTEXT_WINDOW, OLLAMA_CONTEXT_CAP);
      }
      // Embedding and reranker models can't chat.
      if (/embed|rerank/i.test(id.slice(id.lastIndexOf("/") + 1))) {
        return null;
      }
      return {
        id,
        name: displayNameForModelId(id),
        contextWindow,
        maxTokens: Math.max(1_024, Math.min(16_384, Math.floor(contextWindow / 4))),
        input,
      };
    }),
  );
  return out.filter((m): m is DiscoveredModel => m !== null);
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
    reasoning: false,
    input: m.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    compat,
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
        const models = await listServerModels(source, { timeoutMs: this.opts.timeoutMs, fetch: this.opts.fetch });
        return { source, models };
      }),
    );
    const live = new Map<string, OpenAICompatSource>();
    for (const { source, models } of found) {
      if (!models || models.length === 0) continue;
      this.models.setProvider(buildCompatProvider(source, models));
      live.set(source.providerId, source);
    }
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
    return {
      ...info,
      agentAlias: source.alias,
      supportsPromptCache: false,
      description: `${source.label} at ${host}`,
    };
  }
}
