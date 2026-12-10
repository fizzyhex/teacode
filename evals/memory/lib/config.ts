import { readFileSync } from "node:fs";
import { loadCatalog } from "./catalog.ts";
import { CONDITIONS, type ConditionId } from "./adapter.ts";
import type { ModelRef } from "./session.ts";

export interface ModelSpec {
  label: string;
  /** Resolve against the daemon's model list: exact provider/id, or a provider suffix / id prefix. */
  find: { provider?: string; id?: string; providerSuffix?: string; idPrefix?: string };
  reasoning?: ModelRef["reasoning"];
  phaseA: string[];
  phaseB: string[];
  wallCapMin: number;
  reviewCapMin: number;
  maxNudges: number;
  estMinPerTask: number;
  estMinPerReview: number;
}

export interface EvalConfig {
  name: string;
  note?: string;
  conditions: ConditionId[];
  feedbackForNone: boolean;
  nudgeText: string;
  resultSuffix: string;
  models: ModelSpec[];
}

export function loadConfig(path: string): EvalConfig {
  const cfg = JSON.parse(readFileSync(path, "utf8")) as EvalConfig;
  const known = new Set(loadCatalog().map((t) => t.id));
  for (const m of cfg.models) {
    for (const id of [...m.phaseA, ...m.phaseB]) if (!known.has(id)) throw new Error(`${path}: model ${m.label} lists unknown task ${id}`);
  }
  for (const c of cfg.conditions) if (!(c in CONDITIONS)) throw new Error(`${path}: unknown condition ${c}`);
  return cfg;
}

export interface DaemonModel {
  provider: string;
  id: string;
  displayName?: string;
  contextWindow?: number;
  defaultReasoning?: string;
  supportsReasoning?: boolean;
}

/** Picks the daemon's model for a spec; throws with the candidates if it matches none or several. */
export function resolveModel(spec: ModelSpec, models: DaemonModel[]): DaemonModel {
  const f = spec.find;
  const hits = models.filter(
    (m) =>
      (f.provider === undefined || m.provider === f.provider) &&
      (f.id === undefined || m.id === f.id) &&
      (f.providerSuffix === undefined || m.provider.endsWith(f.providerSuffix)) &&
      (f.idPrefix === undefined || m.id.toLowerCase().startsWith(f.idPrefix.toLowerCase())),
  );
  if (hits.length === 1) return hits[0]!;
  const list = (hits.length ? hits : models.filter((m) => m.id.toLowerCase().includes(spec.label.toLowerCase()))).map((m) => `${m.provider} / ${m.id}`);
  throw new Error(`Model "${spec.label}": ${hits.length === 0 ? "no daemon model matches" : "several daemon models match"} ${JSON.stringify(f)}. ${list.length ? `Candidates:\n  ${list.join("\n  ")}` : "Run `bun evals/memory/run.ts models` to list them."}`);
}
