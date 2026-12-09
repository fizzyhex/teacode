import type { ServerTimings } from "@teacode/protocol";

/**
 * What a local server says about a call's speed, from one raw stream event:
 *  - llama.cpp's `llama-server` and Strata put a `timings` object on the last
 *    `/v1/chat/completions` chunk (prompt_n, prompt_ms, prompt_per_second,
 *    predicted_n, predicted_ms, predicted_per_second, and draft_n /
 *    draft_n_accepted when it drafts speculatively);
 *  - Ollama's `/api/chat` ends with `done: true` and durations in nanoseconds
 *    (prompt_eval_count, prompt_eval_duration, eval_count, eval_duration).
 * Anything else (or a chunk without them) gives undefined.
 */
export function parseServerTimings(raw: unknown): ServerTimings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const t = obj.timings;
  if (t && typeof t === "object") {
    const r = t as Record<string, unknown>;
    return compact({
      promptTokens: num(r.prompt_n),
      promptMs: num(r.prompt_ms),
      promptPerSecond: num(r.prompt_per_second),
      predictedTokens: num(r.predicted_n),
      predictedMs: num(r.predicted_ms),
      predictedPerSecond: num(r.predicted_per_second),
      draftTokens: num(r.draft_n),
      draftAccepted: num(r.draft_n_accepted),
    });
  }
  if (obj.done === true && (num(obj.eval_duration) !== undefined || num(obj.prompt_eval_duration) !== undefined)) {
    const promptTokens = num(obj.prompt_eval_count);
    const promptMs = nsToMs(obj.prompt_eval_duration);
    const predictedTokens = num(obj.eval_count);
    const predictedMs = nsToMs(obj.eval_duration);
    return compact({
      promptTokens,
      promptMs,
      promptPerSecond: rate(promptTokens, promptMs),
      predictedTokens,
      predictedMs,
      predictedPerSecond: rate(predictedTokens, predictedMs),
    });
  }
  return undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function nsToMs(v: unknown): number | undefined {
  const n = num(v);
  return n === undefined ? undefined : n / 1e6;
}

function rate(tokens: number | undefined, ms: number | undefined): number | undefined {
  return tokens !== undefined && ms !== undefined && ms > 0 && tokens > 0 ? (tokens * 1000) / ms : undefined;
}

function compact(t: ServerTimings): ServerTimings | undefined {
  const out: ServerTimings = {};
  for (const [k, v] of Object.entries(t) as Array<[keyof ServerTimings, number | undefined]>) {
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
