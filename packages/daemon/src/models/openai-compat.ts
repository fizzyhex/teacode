// From the `models` subpath, not the root: see pi-provider.ts (compiled-daemon init order).
import { createProvider } from "@earendil-works/pi-ai/models";
import {
  type Api,
  type Model,
  type MutableModels,
  type OpenAICompletionsCompat,
  type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { AdapterScales, ModelAdapter, ModelInfo, ModelServerState, OpenAICompatEndpoint, ReasoningLevel } from "@teacode/protocol";
import { OLLAMA_CHAT_API, ollamaChatApi, ollamaRootUrl, type OllamaThinkMap } from "./ollama-chat.ts";
import { localOutputLimit, maxTokensFor } from "./reply-sizing.ts";
import {
  OllamaContextTracker,
  type ContextBasis,
  type ContextChange,
  type RefreshOptions,
} from "./ollama-context.ts";

/**
 * OpenAI-compatible model servers: local inference servers found by probing
 * their default ports (Ollama, vLLM, LM Studio, llama.cpp) and endpoints the
 * owner added in settings.json (`endpoints`). Each reachable server becomes a
 * pi-ai custom provider on the MutableModels the PiAiProviderAdapter streams
 * through, so its models list and stream like any other pi-ai model.
 *
 * Models are listed through `/v1/models` everywhere; Ollama's are then served
 * through its native `/api/chat` (ollama-chat.ts), which can set the context
 * window, refuse to truncate and take the model's own thinking values.
 * Servers with llama.cpp's `/props` (llama-server, Strata) add the window they
 * run with, vision and the chat template, whose thinking switches are then
 * driven through `chat_template_kwargs`.
 */

export { maxTokensFor };

export type LocalServerKind = "ollama" | "vllm" | "lmstudio" | "llamacpp";

export interface OpenAICompatSource {
  /** pi-ai provider id and teacode `ModelInfo.provider`, e.g. "ollama" or an endpoint's id. */
  providerId: string;
  /** Human name, e.g. "Ollama" or an endpoint's name. */
  label: string;
  /** Mention-safe agent alias (letters, digits, `.`, `_`, `-`), e.g. "Ollama". */
  alias: string;
  kind: LocalServerKind | "custom";
  /** Ends in `/v1`. */
  baseUrl: string;
  apiKey?: string;
  /** The efforts the owner says its models take, the default first (settings.json `reasoningEfforts`). */
  reasoningEfforts?: string[];
  /** teacode starts it when needed (settings.json `launch`): its models stay listed while it is down. */
  launchable?: boolean;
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
 * The window of an Ollama model is the one it runs with. A Modelfile `num_ctx` is
 * sent with every request; otherwise Ollama picks (see ollama-context.ts) and
 * teacode reads the choice from `/api/ps`. Until a model's window is known (not
 * set by its Modelfile, not loaded, no OLLAMA_CONTEXT_LENGTH we can see) this is
 * what teacode budgets for: Ollama's smallest default, which newer servers
 * exceed (32k from 24 GiB of VRAM), so it can only be too careful.
 */
export const OLLAMA_DEFAULT_NUM_CTX = 4_096;
const LOCAL_PROBE_TIMEOUT_MS = 800;
/** Loading a model into memory before its first request can take minutes. */
const LOAD_TIMEOUT_MS = 300_000;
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
    providerId: e.id,
    label: e.name,
    alias: aliasFromName(e.name),
    kind: "custom" as const,
    baseUrl: normalizeBaseUrl(e.baseUrl),
    apiKey: e.apiKey || undefined,
    ...(e.reasoningEfforts?.length ? { reasoningEfforts: e.reasoningEfforts } : {}),
    ...(e.launch ? { launchable: true } : {}),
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

/** One entry of `GET /lora-adapters` (llama.cpp's llama-server, NInfer). */
export interface LoadedAdapter extends ModelAdapter {
  id: number;
}

/**
 * What an adapter file is called and shown as: its name without folder and extension, and for
 * people only what follows the base model's name and size, where it has them
 * ("Muse-Glimmer-1.5-30B-OpenUncensored.gguf" -> "OpenUncensored").
 */
export function adapterFromPath(path: string): ModelAdapter {
  const name = (path.split(/[\\/]/).pop() || path).replace(/\.(gguf|safetensors|bin)$/i, "").slice(0, 200) || "adapter";
  const rest = /^.*\d+(?:\.\d+)?B(?:-A\d+(?:\.\d+)?B)?[-_.](.+)$/i.exec(name)?.[1];
  return { name, label: (rest ?? name).replace(/[-_.]lora$/i, "").replace(/_/g, " ") || name };
}

export interface DiscoveredModel {
  id: string;
  name: string;
  contextWindow: number;
  /** The most one reply may run to (see outputLimitFor). */
  maxTokens: number;
  /** What the server advertised as its reply limit (`limit.output`), if it did. */
  outputLimit?: number;
  input: ("text" | "image")[];
  /** Present for a model that thinks (Ollama `thinking` capability): what effort it accepts. */
  reasoning?: LocalReasoning;
  /** Ollama only: where `contextWindow` comes from. */
  contextBasis?: ContextBasis;
  /** Ollama only: the context the model was trained for. */
  trainedContext?: number;
  /**
   * Other servers: how a chosen effort reaches the chat template (`chat_template_kwargs`),
   * learned from the template `/props` returns. Present exactly when `reasoning` is.
   */
  templateThinking?: TemplateThinking;
  /** The LoRA adapters the server scales per request, with the ids its `lora` field takes. */
  adapters?: LoadedAdapter[];
  /** The server keeps the prompt prefix cached between requests (Ollama, llama.cpp-style servers). */
  promptCache?: boolean;
}

/** Which chat template variables carry thinking: `enable_thinking` (on/off) and `reasoning_effort` (the level). */
export interface TemplateThinking {
  enableThinking: boolean;
  reasoningEffort: boolean;
}

/**
 * The reasoning effort a local model accepts. `levels` is what the pickers
 * offer (`none` = thinking can be turned off); `think` is the value Ollama's
 * `think` gets for each of them, always one the model accepts.
 */
export interface LocalReasoning {
  levels: ReasoningLevel[];
  defaultLevel: ReasoningLevel;
  think: OllamaThinkMap;
}

/** `/api/show` `thinking`: the values the model's `think` accepts and the one used when it is left out. */
export interface OllamaThinkingInfo {
  values: Array<boolean | string>;
  default: boolean | string;
}

/** What `/api/show` told us about one Ollama model; cached per model revision. */
interface OllamaDetails {
  /** The trained context (`model_info.*.context_length`). */
  contextLength?: number;
  /** The context the model is set to run with (`num_ctx` in its Modelfile parameters). */
  numCtx?: number;
  capabilities?: string[];
  template?: string;
  /** `/api/show` `thinking` (newer servers, models with a renderer or known template). */
  thinking?: OllamaThinkingInfo;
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

/** `/api/show` `thinking` when it is usable: distinct bool/name values and a default among them (Ollama's own `Valid`). */
export function parseThinkingInfo(raw: unknown): OllamaThinkingInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { values, default: def } = raw as { values?: unknown; default?: unknown };
  if (!Array.isArray(values) || values.length === 0) return undefined;
  const seen = new Set<boolean | string>();
  for (const v of values) {
    if (!(typeof v === "boolean" || (typeof v === "string" && v)) || seen.has(v)) return undefined;
    seen.add(v);
  }
  if (!(typeof def === "boolean" || typeof def === "string") || !seen.has(def)) return undefined;
  return { values: values as Array<boolean | string>, default: def };
}

/** A teacode effort for one of a model's own level names. */
function levelForName(name: string, names: readonly string[]): ReasoningLevel | undefined {
  const n = name.toLowerCase();
  if (n === "minimal") return names.includes("low") ? undefined : "low";
  if (n === "max") return names.includes("xhigh") ? undefined : "xhigh";
  return asLevel(n);
}

/**
 * Efforts from the model's own thinking controls (`/api/show` `thinking`):
 * every level is sent as exactly the value listed there. `false` is `none`; a
 * bare `true` is "medium" on an on/off model. Undefined when it can't think
 * (`values: [false]`).
 */
function reasoningFromThinkingInfo(info: OllamaThinkingInfo): LocalReasoning | undefined {
  const names = info.values.filter((v): v is string => typeof v === "string");
  const think: OllamaThinkMap = {};
  for (const name of names) {
    const level = levelForName(name, names);
    if (level && think[level] === undefined) think[level] = name;
  }
  if (info.values.includes(false) && think.none === undefined) think.none = false;
  if (info.values.includes(true) && names.length === 0) think.medium = true;
  const levels = sortedLevels(Object.keys(think) as ReasoningLevel[]);
  if (!levels.some((l) => l !== "none")) return undefined;
  const byDefault = (Object.entries(think) as Array<[ReasoningLevel, boolean | string]>).find(([, v]) => v === info.default)?.[0];
  const defaultLevel =
    byDefault ?? (levels.includes("medium") ? "medium" : (levels.find((l) => l !== "none") ?? "medium"));
  return { levels, defaultLevel, think };
}

/**
 * Reasoning efforts for one Ollama model from its `/api/show` answer; undefined
 * when it doesn't think.
 *  - `thinking` metadata: the values listed there, exactly;
 *  - otherwise Ollama lets only low/medium/high (and booleans) through as
 *    `think`, and a Jinja template gets them as `reasoning_effort` (true:
 *    none, so the template's own default; false: `enable_thinking` off). So a
 *    template with `reasoning_effort` offers the names of low/medium/high it
 *    accepts, its own default (as `true`), and `none` when it has `enable_thinking`;
 *  - gpt-oss style models take low/medium/high and can't be switched off;
 *    every other thinking model is on/off, "medium" meaning on.
 */
export function ollamaReasoning(
  details: { capabilities?: string[]; template?: string; thinking?: OllamaThinkingInfo },
  modelId = "",
): LocalReasoning | undefined {
  if (!details.capabilities?.includes("thinking")) return undefined;
  if (details.thinking) return reasoningFromThinkingInfo(details.thinking);
  const template = details.template ?? "";
  const effort = parseEffortTemplate(template);
  if (effort) {
    const think: OllamaThinkMap = {};
    for (const level of effort.accepted) if (level === "low" || level === "medium" || level === "high") think[level] = level;
    if (effort.defaultLevel && effort.defaultLevel !== "none") think[effort.defaultLevel] = true;
    if (/\benable_thinking\b/.test(template)) think.none = false;
    const levels = sortedLevels(Object.keys(think) as ReasoningLevel[]);
    if (levels.some((l) => l !== "none")) {
      const defaultLevel: ReasoningLevel =
        effort.defaultLevel && effort.defaultLevel !== "none"
          ? effort.defaultLevel
          : levels.includes("medium")
            ? "medium"
            : (levels.find((l) => l !== "none") ?? "medium");
      return { levels, defaultLevel, think };
    }
  }
  if (/gpt-oss/i.test(modelId) || /\bThinkLevel\b/.test(template)) {
    return { levels: ["low", "medium", "high"], defaultLevel: "medium", think: { low: "low", medium: "medium", high: "high" } };
  }
  return { levels: ["none", "medium"], defaultLevel: "medium", think: { none: false, medium: true } };
}

/**
 * Reasoning efforts from a chat template served by an OpenAI-compatible server
 * (llama.cpp's and Strata's `/props`), sent back as `chat_template_kwargs`.
 *  - `reasoning_effort` with readable values: those levels (the template's own
 *    words), `none` when `enable_thinking` can turn it off;
 *  - only `enable_thinking`: on/off, "medium" meaning on;
 *  - neither: undefined (the template has no thinking switch to drive).
 */
export function templateReasoning(template: string): { reasoning: LocalReasoning; thinking: TemplateThinking } | undefined {
  const enableThinking = /\benable_thinking\b/.test(template);
  const effort = parseEffortTemplate(template);
  if (effort) {
    const levels = sortedLevels([...effort.accepted, ...(enableThinking ? (["none"] as const) : [])]);
    const defaultLevel =
      effort.defaultLevel && effort.defaultLevel !== "none" && levels.includes(effort.defaultLevel)
        ? effort.defaultLevel
        : (["medium", "high", "low", "xhigh"] as const).find((l) => levels.includes(l)) ?? "medium";
    const think: OllamaThinkMap = Object.fromEntries(levels.map((l) => [l, l === "none" ? false : l]));
    return { reasoning: { levels, defaultLevel, think }, thinking: { enableThinking, reasoningEffort: true } };
  }
  if (enableThinking) {
    return {
      reasoning: { levels: ["none", "medium"], defaultLevel: "medium", think: { none: false, medium: true } },
      thinking: { enableThinking, reasoningEffort: false },
    };
  }
  return undefined;
}

/** What a llama.cpp-style `/props` says about the model a server runs; null when the server has no `/props`. */
export interface ServerProps {
  chatTemplate?: string;
  vision?: boolean;
  contextWindow?: number;
}

/** `GET <root>/props?model=<id>` (llama.cpp's llama-server, Strata). */
async function serverProps(source: OpenAICompatSource, id: string, opts: ProbeOptions): Promise<ServerProps | null> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (source.apiKey) headers.authorization = `Bearer ${source.apiKey}`;
  const root = source.baseUrl.replace(/\/v\d+[a-z]*$/i, "");
  const body = await fetchJson(`${root}/props?model=${encodeURIComponent(id)}`, opts, { headers });
  if (!body || typeof body !== "object") return null;
  const obj = body as {
    chat_template?: unknown;
    modalities?: { vision?: unknown };
    default_generation_settings?: { n_ctx?: unknown };
  };
  // Anything else answering /props (a proxy's own page, another API) isn't this.
  if (typeof obj.chat_template !== "string" && !obj.modalities && !obj.default_generation_settings) return null;
  return {
    ...(typeof obj.chat_template === "string" ? { chatTemplate: obj.chat_template } : {}),
    ...(typeof obj.modalities?.vision === "boolean" ? { vision: obj.modalities.vision } : {}),
    ...(positiveInt(obj.default_generation_settings?.n_ctx) ? { contextWindow: positiveInt(obj.default_generation_settings?.n_ctx) } : {}),
  };
}

/** The adapters a llama.cpp-style server has loaded; none when it has no such route. */
async function serverAdapters(source: OpenAICompatSource, opts: ProbeOptions): Promise<LoadedAdapter[]> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (source.apiKey) headers.authorization = `Bearer ${source.apiKey}`;
  const body = await fetchJson(`${source.baseUrl.replace(/\/v\d+[a-z]*$/i, "")}/lora-adapters`, opts, { headers });
  if (!Array.isArray(body)) return [];
  const out: LoadedAdapter[] = [];
  for (const row of body as Array<{ id?: unknown; path?: unknown } | null>) {
    if (!row || typeof row !== "object" || !Number.isInteger(row.id) || typeof row.path !== "string") continue;
    const adapter = adapterFromPath(row.path);
    // Two files of one name in different folders still need a key each.
    if (out.some((a) => a.name === adapter.name)) adapter.name = `${adapter.name}#${String(row.id)}`;
    out.push({ id: row.id as number, ...adapter });
  }
  return out;
}

/** A `/v1/models` row's `input_modalities`: its own (Seppia) or under `architecture` (OpenRouter, Strata). */
function rowTakesImages(row: Record<string, unknown>): boolean {
  const arch = row.architecture as { input_modalities?: unknown } | undefined;
  return [row.input_modalities, arch?.input_modalities].some((m) => Array.isArray(m) && m.includes("image"));
}

/** pi-ai's view of a model's levels: which exist (the values are only names; ollama-chat sends `think`). */
function thinkingLevelMapFor(reasoning: LocalReasoning): NonNullable<Model<Api>["thinkingLevelMap"]> {
  const has = (l: ReasoningLevel) => reasoning.levels.includes(l);
  /** What the model calls the level ("max" for xhigh). */
  const word = (l: ReasoningLevel) => (typeof reasoning.think[l] === "string" ? (reasoning.think[l] as string) : l);
  return {
    off: has("none") ? "none" : null,
    minimal: null,
    low: has("low") ? word("low") : null,
    medium: has("medium") ? word("medium") : null,
    high: has("high") ? word("high") : null,
    // pi-ai only offers xhigh when it is mapped explicitly.
    ...(has("xhigh") ? { xhigh: word("xhigh") } : {}),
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
  const root = ollamaRootUrl(source.baseUrl);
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

/** Where `ollamaRuntimeContext` got its answer from. */
export function ollamaContextBasis(details: Pick<OllamaDetails, "numCtx"> | null, loaded?: number): ContextBasis {
  return details?.numCtx ? "modelfile" : loaded ? "loaded" : "assumed";
}

/** Ollama's native `/api/show`: trained context length, Modelfile num_ctx, capabilities (vision, thinking, embedding), thinking controls and chat template. */
async function ollamaDetails(
  source: OpenAICompatSource,
  id: string,
  opts: ProbeOptions,
  revision = "",
): Promise<OllamaDetails | null> {
  const cacheKey = `${source.baseUrl}\n${id}\n${revision}`;
  const cached = revision ? opts.showCache?.get(cacheKey) : undefined;
  if (cached) return cached;
  const root = ollamaRootUrl(source.baseUrl);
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
    thinking?: unknown;
  };
  let contextLength: number | undefined;
  for (const [k, v] of Object.entries(obj.model_info ?? {})) {
    if (k.endsWith(".context_length")) contextLength = positiveInt(v) ?? contextLength;
  }
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities.filter((c): c is string => typeof c === "string")
    : undefined;
  const template = typeof obj.template === "string" ? obj.template : undefined;
  const thinking = parseThinkingInfo(obj.thinking);
  const details: OllamaDetails = {
    contextLength,
    numCtx: parseNumCtx(obj.parameters),
    capabilities,
    template,
    ...(thinking ? { thinking } : {}),
  };
  if (revision) opts.showCache?.set(cacheKey, details);
  return details;
}

/** `/api/version` of an Ollama server ("0.13.0"); undefined when it doesn't say. */
export async function ollamaVersion(source: OpenAICompatSource, opts: Partial<ProbeOptions> = {}): Promise<string | undefined> {
  const body = await fetchJson(`${ollamaRootUrl(source.baseUrl)}/api/version`, {
    timeoutMs: opts.timeoutMs ?? LOCAL_PROBE_TIMEOUT_MS,
    fetch: opts.fetch ?? fetch,
  });
  const v = body && typeof body === "object" ? (body as { version?: unknown }).version : undefined;
  return typeof v === "string" ? v : undefined;
}

/**
 * Ollama before 0.13 has no `truncate`/`shift` on `/api/chat`: a prompt past
 * `num_ctx` is still cut from the front without a word. Unknown versions are
 * taken as current (no version string, a proxy, a build from source: 0.0.0).
 */
export function ollamaTruncatesSilently(version: string | undefined): boolean {
  const m = version ? /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim()) : null;
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major === 0 && minor === 0 && patch === 0) return false;
  return major === 0 && minor < 13;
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
  let loadedAdapters: Promise<LoadedAdapter[]> | undefined;
  // `/api/ps` is asked once, and only for a model whose own context isn't set.
  let loadedContexts: Promise<Map<string, number>> | undefined;
  const out = await Promise.all(
    rows.map(async (row): Promise<DiscoveredModel | null> => {
      const id = row.id as string;
      const limit = (row.limit ?? {}) as Record<string, unknown>;
      const meta = (row.meta ?? {}) as Record<string, unknown>;
      const listedContext =
        positiveInt(limit.context) ?? // Strata (OpenCode-style `limit`)
        positiveInt(row.max_model_len) ?? // vLLM, Strata
        positiveInt(row.context_length) ?? // OpenRouter-style proxies
        positiveInt(row.max_context_length) ?? // LM Studio
        positiveInt(meta.n_ctx) ?? // the window it runs with (Strata, llama.cpp-style)
        positiveInt(meta.n_ctx_train); // llama.cpp (only what it was trained for)
      // The longest reply the server says it will write (Strata's output_cap, llama-swap).
      const advertisedOutput =
        positiveInt(limit.output) ?? positiveInt((meta.llamaswap as Record<string, unknown> | undefined)?.max_output_tokens);
      let contextWindow = listedContext ?? DEFAULT_CONTEXT_WINDOW;
      let input: ("text" | "image")[] = rowTakesImages(row) ? ["text", "image"] : ["text"];
      let reasoning: LocalReasoning | undefined;
      let templateThinking: TemplateThinking | undefined;
      // Seppia has no /props; its row says whose it is, and it keeps the last prompts' state.
      let promptCache = row.owned_by === "seppia";
      let contextBasis: ContextBasis | undefined;
      let trainedContext: number | undefined;
      let adapters: LoadedAdapter[] = [];
      if (source.kind !== "ollama" && !/embed|rerank/i.test(id.slice(id.lastIndexOf("/") + 1))) {
        // llama.cpp-style servers (llama-server, Strata) say more on /props: the chat template, vision, the window.
        const props = await serverProps(source, id, probe);
        if (props) {
          promptCache = true;
          if (props.vision) input = ["text", "image"];
          // llama-server lists only the trained context (n_ctx_train); /props has the one it runs with.
          if (props.contextWindow) contextWindow = Math.min(props.contextWindow, listedContext ?? props.contextWindow);
          const found = props.chatTemplate ? templateReasoning(props.chatTemplate) : undefined;
          if (found) {
            reasoning = found.reasoning;
            templateThinking = found.thinking;
          }
          loadedAdapters ??= serverAdapters(source, probe);
          adapters = await loadedAdapters;
        }
        // A server that keeps its template to itself (NInfer): what the owner says it takes.
        if (!reasoning && source.reasoningEfforts?.length) {
          reasoning = reasoningFromThinkingInfo({ values: source.reasoningEfforts, default: source.reasoningEfforts[0]! });
          if (reasoning) templateThinking = { enableThinking: false, reasoningEffort: true };
        }
      }
      if (source.kind === "ollama") {
        promptCache = true;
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
        contextBasis = ollamaContextBasis(details, loaded);
        trainedContext = details?.contextLength;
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
        maxTokens: outputLimitFor(source.kind, contextWindow, advertisedOutput),
        ...(advertisedOutput ? { outputLimit: advertisedOutput } : {}),
        input,
        ...(reasoning ? { reasoning } : {}),
        ...(templateThinking ? { templateThinking } : {}),
        ...(contextBasis ? { contextBasis, trainedContext } : {}),
        ...(promptCache ? { promptCache } : {}),
        ...(adapters.length > 0 ? { adapters } : {}),
      };
    }),
  );
  return out.filter((m): m is DiscoveredModel => m !== null);
}

/**
 * Output limit of a served model. Ollama: a quarter of its window, within
 * 1k..16k (its server ends the reply where the window does). Every `/v1`
 * server: what it advertises, else 32k, at most 256k; each request
 * is then fitted to the room its prompt leaves (pi-provider.ts, reply-sizing.ts).
 */
export function outputLimitFor(kind: OpenAICompatSource["kind"], contextWindow: number, advertised?: number): number {
  return kind === "ollama" ? maxTokensFor(contextWindow) : localOutputLimit(advertised);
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

/**
 * A chosen effort as `chat_template_kwargs`: `enable_thinking` on/off and the
 * level as `reasoning_effort` (left out when off, where templates like Qwen4's
 * refuse a level next to `enable_thinking: false`).
 */
function templateCompat(base: OpenAICompletionsCompat, thinking: TemplateThinking): OpenAICompletionsCompat {
  return {
    ...base,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: {
      ...(thinking.enableThinking ? { enable_thinking: { $var: "thinking.enabled" as const } } : {}),
      ...(thinking.reasoningEffort ? { reasoning_effort: { $var: "thinking.effort" as const, omitWhenOff: true } } : {}),
    },
  };
}

/**
 * The pi-ai provider for one reachable server. Ollama's models go through its
 * native `/api/chat` (ollama-chat.ts) at the server root; every other server
 * through `/v1/chat/completions`.
 */
export function buildCompatProvider(
  source: OpenAICompatSource,
  models: readonly DiscoveredModel[],
  contexts?: OllamaContextTracker,
): Provider {
  const native = source.kind === "ollama";
  const baseUrl = native ? ollamaRootUrl(source.baseUrl) : source.baseUrl;
  const compat = compatFor(source.kind);
  const piModels: Model<Api>[] = models.map((m) => ({
    id: m.id,
    name: m.name,
    api: native ? OLLAMA_CHAT_API : "openai-completions",
    provider: source.providerId,
    baseUrl,
    // Thinking on a /v1 server is only driven through its chat template; without that the server decides.
    reasoning: Boolean(m.reasoning && (native || m.templateThinking)),
    ...(m.reasoning ? { thinkingLevelMap: thinkingLevelMapFor(m.reasoning) } : {}),
    input: m.input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    ...(native ? {} : { compat: m.templateThinking ? templateCompat(compat, m.templateThinking) : compat }),
  }));
  const think = new Map(models.map((m) => [m.id, m.reasoning?.think]));
  const apiKey = source.apiKey || PLACEHOLDER_API_KEY;
  return createProvider({
    id: source.providerId,
    name: source.label,
    baseUrl,
    auth: {
      apiKey: {
        name: source.apiKey ? `${source.label} API key` : `${source.label} (no key)`,
        resolve: async () => ({ auth: { apiKey }, source: source.apiKey ? "settings.json" : "local" }),
      },
    },
    models: piModels,
    api: native
      ? ollamaChatApi({
          thinkFor: (id) => think.get(id),
          sendApiKey: Boolean(source.apiKey),
          ...(contexts
            ? {
                contextFor: (id) => contexts.contextFor(source.providerId, id),
                onServed: (id) => contexts.refresh(source.providerId, id, { force: true }),
              }
            : {}),
        })
      : openAICompletionsApi(),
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
  /** Clock (tests). Default Date.now. */
  now?: () => number;
  /** Retry delays after a failed probe (tests). Default RETRY_BACKOFF. */
  retryBackoff?: RetryBackoff;
  /** How long a reachable server's model list counts as current (tests). Default LIVE_TTL_MS. */
  liveTtlMs?: number;
}

/** Delay before re-probing a server that didn't answer: doubles per failure, from `firstMs` up to `maxMs`. */
export interface RetryBackoff {
  firstMs: number;
  maxMs: number;
}

/**
 * A server that didn't answer is tried again after 10 s, 20 s, 40 s… up to
 * 5 min between tries: one started after the daemon shows up on its own,
 * and a dead one costs a probe every few minutes. (Codex's model catalog
 * likewise re-fetches on demand once its 5-minute cache is stale.)
 */
export const RETRY_BACKOFF: RetryBackoff = { firstMs: 10_000, maxMs: 300_000 };
/** A reachable server's model list is re-read in the background when listed after this long (models loaded or removed). */
export const LIVE_TTL_MS = 300_000;

export function retryDelay(failures: number, backoff: RetryBackoff = RETRY_BACKOFF): number {
  return Math.min(backoff.maxMs, backoff.firstMs * 2 ** Math.max(0, failures - 1));
}

/** The last probe of one source. */
interface SourceHealth {
  ok: boolean;
  /** Probes failed in a row. */
  failures: number;
  checkedAt: number;
  /** When a background re-probe is due (failed: the backoff; reachable: the TTL). */
  dueAt: number;
  /** The source as it was probed (a changed endpoint is a new source). */
  key: string;
}

const sourceKey = (s: OpenAICompatSource) =>
  `${s.kind}\n${s.baseUrl}\n${s.apiKey ?? ""}\n${s.reasoningEfforts?.join() ?? ""}\n${s.launchable ? "launch" : ""}`;

/**
 * The models each server teacode starts itself had when it last ran, by provider id: listed,
 * so they can be picked, while it is down. Kept over restarts (`<home>/model-servers.json`).
 */
export interface RememberedModels {
  load(): Record<string, DiscoveredModel[]>;
  save(models: Record<string, DiscoveredModel[]>): void;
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
  /** Ollama servers too old to refuse an over-long prompt (see ollamaTruncatesSilently). */
  private silentTruncation = new Set<string>();
  private readonly showCache = new Map<string, OllamaDetails>();
  private inflight: Promise<OpenAICompatSource[]> | null = null;
  /** A re-probe of some sources (refreshSome); a full refresh waits for it. */
  private partial: Promise<OpenAICompatSource[]> | null = null;
  /** The last probe of each source, by provider id (see dueSources). */
  private readonly health = new Map<string, SourceHealth>();
  /** The models of each registered server (by provider id), kept current as Ollama's chosen windows are learned. */
  private readonly served = new Map<string, DiscoveredModel[]>();
  /** Servers listed from memory: they are down, and start when used. */
  private readonly asleep = new Set<string>();
  private remembered: Record<string, DiscoveredModel[]> = {};
  private memory: RememberedModels | null = null;
  private stateOf: (providerId: string) => ModelServerState | null = () => null;
  private readonly contextListeners = new Set<(change: ContextChange & { maxTokens: number }) => void>();
  /** What Ollama runs its models with when their Modelfile doesn't say (see ollama-context.ts). */
  private readonly contexts: OllamaContextTracker;

  constructor(
    private readonly models: MutableModels,
    private readonly opts: OpenAICompatDiscoveryOptions = {},
  ) {
    this.endpoints = opts.endpoints ?? [];
    this.contexts = new OllamaContextTracker({
      loadedContext: async (ref, modelId) => {
        const source = this.sourceFor(ref.providerId);
        if (!source) return undefined;
        return (await ollamaLoadedContexts(source, this.probeOptions(source))).get(modelId.replace(/:latest$/, ""));
      },
      load: async (ref, modelId, signal) => {
        const source = this.sourceFor(ref.providerId);
        if (!source) return;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (source.apiKey) headers.authorization = `Bearer ${source.apiKey}`;
        try {
          // An empty prompt only loads the model, with the context Ollama picks for it. A cold load can take minutes.
          const res = await (this.opts.fetch ?? fetch)(`${ollamaRootUrl(source.baseUrl)}/api/generate`, {
            method: "POST",
            headers,
            body: JSON.stringify({ model: modelId, prompt: "", stream: false }),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(LOAD_TIMEOUT_MS)]) : AbortSignal.timeout(LOAD_TIMEOUT_MS),
          });
          await res.arrayBuffer();
        } catch {
          // Not loaded: the window stays a guess until a request loads it.
        }
      },
    });
    this.contexts.onChange((change) => this.applyLearnedContext(change));
  }

  private probeOptions(source: OpenAICompatSource): ProbeOptions {
    return {
      timeoutMs: this.opts.timeoutMs ?? (source.kind === "custom" ? ENDPOINT_PROBE_TIMEOUT_MS : LOCAL_PROBE_TIMEOUT_MS),
      fetch: this.opts.fetch ?? fetch,
    };
  }

  /** Called when the window Ollama runs a model with became known or changed. */
  onContextChange(listener: (change: ContextChange & { maxTokens: number }) => void): () => void {
    this.contextListeners.add(listener);
    return () => this.contextListeners.delete(listener);
  }

  /** Whether the server, not teacode, chooses this model's window (it can change when the model is loaded again). */
  choosesContext(providerId: string, modelId: string): boolean {
    return this.contexts.tracks(providerId, modelId);
  }

  /**
   * Read what Ollama runs the model with now (cached for a few seconds), loading the
   * model first if `load` is set and its window is only a guess. Never throws.
   */
  refreshContext(providerId: string, modelId: string, opts?: RefreshOptions): Promise<void> {
    return this.contexts.refresh(providerId, modelId, opts);
  }

  private applyLearnedContext(change: ContextChange): void {
    const source = this.registered.get(change.providerId);
    const rows = this.served.get(change.providerId);
    if (!source || !rows) return;
    const maxTokens = maxTokensFor(change.contextWindow);
    const next = rows.map((m) =>
      m.id === change.modelId ? { ...m, contextWindow: change.contextWindow, maxTokens, contextBasis: "loaded" as const } : m,
    );
    this.served.set(change.providerId, next);
    this.models.setProvider(buildCompatProvider(source, next, this.contexts));
    for (const l of this.contextListeners) {
      try {
        l({ ...change, maxTokens });
      } catch {
        // A listener must not break a request.
      }
    }
  }

  setEndpoints(endpoints: readonly OpenAICompatEndpoint[]): void {
    this.endpoints = endpoints;
  }

  currentEndpoints(): readonly OpenAICompatEndpoint[] {
    return this.endpoints;
  }

  /** Where the models of the servers teacode starts are kept (see RememberedModels). */
  setMemory(memory: RememberedModels): void {
    this.memory = memory;
    this.remembered = memory.load();
  }

  /** What the launcher knows about a server that isn't up (see server-launcher.ts). */
  setServerStates(stateOf: (providerId: string) => ModelServerState | null): void {
    this.stateOf = stateOf;
  }

  private remember(id: string, models: DiscoveredModel[]): void {
    if (JSON.stringify(this.remembered[id]) === JSON.stringify(models)) return;
    this.remembered = { ...this.remembered, [id]: models };
    this.memory?.save(this.remembered);
  }

  /**
   * The `lora` field of a request to this model: every adapter with a strength above 0, the
   * others off. Undefined for a model without adapters. Always sent, since a server applies its
   * own startup strengths to a request without the field.
   */
  loraFor(providerId: string, modelId: string, scales: AdapterScales | undefined): Array<{ id: number; scale: number }> | undefined {
    const adapters = this.served.get(providerId)?.find((m) => m.id === modelId)?.adapters;
    if (!adapters?.length) return undefined;
    return adapters.flatMap((a) => {
      const scale = Math.min(1, Math.max(0, scales?.[a.name] ?? 0));
      return scale > 0 ? [{ id: a.id, scale }] : [];
    });
  }

  /** Provider ids registered by the last refresh. */
  providerIds(): string[] {
    return [...this.registered.keys()];
  }

  sourceFor(providerId: string): OpenAICompatSource | undefined {
    return this.registered.get(providerId);
  }

  /** Every source that would be probed now; an endpoint whose id matches a local preset's replaces it. */
  sources(): OpenAICompatSource[] {
    const custom = endpointSources(this.endpoints);
    const taken = new Set(custom.map((s) => s.providerId));
    const local = this.opts.probeLocal === false ? [] : (this.opts.localServers ?? LOCAL_OPENAI_SERVERS);
    return [...local.filter((s) => !taken.has(s.providerId)), ...custom];
  }

  /** Probe every source at once and (re)register the reachable ones. Concurrent calls share one probe. */
  refresh(): Promise<OpenAICompatSource[]> {
    this.inflight ??= (this.partial ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.probe(this.sources(), true))
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** The discovery's clock (Date.now outside tests). */
  now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * Provider ids of the sources a background re-probe is due for: ones that
   * didn't answer, once their backoff has passed, and (unless `failedOnly`)
   * reachable ones whose model list is older than the TTL. Sources never probed
   * yet (an endpoint just added) count as due.
   */
  dueSources(opts: { failedOnly?: boolean } = {}): string[] {
    const now = this.now();
    return this.sources()
      .filter((s) => {
        const h = this.health.get(s.providerId);
        if (!h || h.key !== sourceKey(s)) return true;
        if (opts.failedOnly && h.ok) return false;
        return h.dueAt <= now;
      })
      .map((s) => s.providerId);
  }

  /** When the next re-probe of a failed source among `providerIds` is due (ms since epoch), or null when none failed. */
  nextRetryAt(providerIds?: readonly string[]): number | null {
    let next: number | null = null;
    for (const s of this.sources()) {
      if (providerIds && !providerIds.includes(s.providerId)) continue;
      const h = this.health.get(s.providerId);
      if (!h || h.ok) continue;
      next = next === null ? h.dueAt : Math.min(next, h.dueAt);
    }
    return next;
  }

  /** Whether the last probe of this source failed (it is retried with backoff). */
  failed(providerId: string): boolean {
    return this.health.get(providerId)?.ok === false;
  }

  /**
   * Re-probe only these sources, leaving every other server's registration as
   * it is. Waits for a full refresh already running instead. Resolves with the
   * provider ids that were probed.
   */
  async refreshSome(providerIds: readonly string[]): Promise<string[]> {
    if (this.inflight) {
      await this.inflight.catch(() => {});
      return [];
    }
    if (this.partial) await this.partial.catch(() => {});
    const wanted = new Set(providerIds);
    const sources = this.sources().filter((s) => wanted.has(s.providerId));
    if (sources.length === 0) return [];
    const run = this.probe(sources, false);
    this.partial = run;
    try {
      await run;
    } finally {
      if (this.partial === run) this.partial = null;
    }
    return sources.map((s) => s.providerId);
  }

  /**
   * Probe `sources` and apply what was found to each of them. `full`: they are
   * every source, so a registered server no longer among them (an endpoint
   * removed from settings) goes away too.
   */
  private async probe(sources: readonly OpenAICompatSource[], full: boolean): Promise<OpenAICompatSource[]> {
    const found = await Promise.all(
      sources.map(async (source) => {
        const probe = { timeoutMs: this.opts.timeoutMs, fetch: this.opts.fetch };
        const [models, version] = await Promise.all([
          listServerModels(source, { ...probe, showCache: this.showCache }),
          source.kind === "ollama" ? ollamaVersion(source, probe) : Promise.resolve(undefined),
        ]);
        return { source, models, version };
      }),
    );
    const now = this.now();
    const live: OpenAICompatSource[] = [];
    const drop = (id: string) => {
      if (this.registered.has(id)) {
        this.models.deleteProvider(id);
        this.contexts.forget(id);
        this.registered.delete(id);
      }
      this.served.delete(id);
      this.asleep.delete(id);
      this.silentTruncation.delete(id);
      for (const k of [...this.reasoning.keys()]) if (k.startsWith(`${id}\n`)) this.reasoning.delete(k);
    };
    for (const { source, models: listed, version } of found) {
      const id = source.providerId;
      let models = listed;
      const before = this.health.get(id);
      // A server that answers with no chat models is up; it is re-read like any other after the TTL.
      const reachable = models !== null;
      const failures = reachable ? 0 : (before && before.key === sourceKey(source) ? before.failures : 0) + 1;
      this.health.set(id, {
        ok: reachable,
        failures,
        checkedAt: now,
        dueAt: now + (reachable ? (this.opts.liveTtlMs ?? LIVE_TTL_MS) : retryDelay(failures, this.opts.retryBackoff)),
        key: sourceKey(source),
      });
      if (source.launchable) {
        if (models?.length) this.remember(id, models);
        // Down (or still reading its model): listed as it last was, and started when used.
        else if (!models) models = this.remembered[id] ?? null;
      }
      if (!models || models.length === 0) {
        drop(id);
        continue;
      }
      if (reachable) this.asleep.delete(id);
      else this.asleep.add(id);
      // Still there: its learned windows stay; what it says about its models is replaced.
      this.silentTruncation.delete(id);
      for (const k of [...this.reasoning.keys()]) if (k.startsWith(`${id}\n`)) this.reasoning.delete(k);
      let rows = models;
      if (source.kind === "ollama") {
        // An Ollama before 0.13 stays pinned to the window teacode picked: its default and /api/ps can't be trusted.
        const windows = this.contexts.adopt(
          source,
          models.map((m) => ({ id: m.id, contextWindow: m.contextWindow, basis: m.contextBasis ?? "assumed", trained: m.trainedContext })),
          ollamaTruncatesSilently(version),
        );
        rows = models.map((m) => {
          const contextWindow = windows.get(m.id) ?? m.contextWindow;
          return contextWindow === m.contextWindow ? m : { ...m, contextWindow, maxTokens: maxTokensFor(contextWindow) };
        });
      }
      this.served.set(id, rows);
      this.models.setProvider(buildCompatProvider(source, rows, this.contexts));
      this.registered.set(id, source);
      live.push(source);
      for (const m of models) if (m.reasoning) this.reasoning.set(`${id}\n${m.id}`, m.reasoning);
      if (source.kind === "ollama" && ollamaTruncatesSilently(version)) this.silentTruncation.add(id);
    }
    if (full) {
      const current = new Set(sources.map((s) => s.providerId));
      for (const id of [...this.registered.keys()]) if (!current.has(id)) drop(id);
      for (const id of [...this.health.keys()]) if (!current.has(id)) this.health.delete(id);
    }
    return live;
  }

  /**
   * Whether this provider's server may cut an over-long prompt without saying
   * so (an Ollama older than 0.13), so the engine has to compare the reported
   * prompt size with what it sent. Current Ollama refuses such a prompt instead.
   */
  truncatesSilently(providerId: string): boolean {
    return this.silentTruncation.has(providerId);
  }

  /**
   * Whether teacode fits the reply budget of this provider's requests itself
   * (reply-sizing.ts): every `/v1` server found here, not Ollama's `/api/chat`.
   */
  sizesReplies(providerId: string): boolean {
    const source = this.registered.get(providerId);
    return Boolean(source && source.kind !== "ollama");
  }

  /** teacode's view of a model row from one of these servers: alias, source name, description, prompt cache. */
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
    const row = this.served.get(info.provider)?.find((m) => m.id === info.id);
    return {
      ...info,
      agentAlias: source.alias,
      providerLabel: source.label,
      // Ollama and llama.cpp-style servers reuse the longest matching prompt prefix by themselves; the others vary.
      supportsPromptCache: Boolean(row?.promptCache),
      description: `${source.label} at ${host}`,
      ...(row?.adapters?.length ? { adapters: row.adapters.map(({ name, label }) => ({ name, label })) } : {}),
      ...(this.asleep.has(info.provider) ? { serverState: this.stateOf(info.provider) ?? "stopped" } : {}),
      // The levels the model itself accepts, not pi-ai's generic ladder.
      ...(reasoning
        ? {
            supportsReasoning: true,
            defaultReasoning: reasoning.defaultLevel,
            supportedReasoningLevels: reasoning.levels,
          }
        : {}),
    };
  }
}
