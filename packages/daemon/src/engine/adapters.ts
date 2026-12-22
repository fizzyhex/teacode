import type { AdapterScales, ModelInfo, SessionAdapters } from "@teacode/protocol";

const key = (m: { provider: string; id: string }): string => `${m.provider}/${m.id}`;

/**
 * How strongly a session applies `model`'s adapters, wherever the model answers in it (its
 * turns, its subagents, its summaries). Undefined (off) for a model without adapters or one
 * the session never set any for.
 */
export function sessionAdapters(adapters: SessionAdapters | undefined, model: Pick<ModelInfo, "provider" | "id" | "adapters">): AdapterScales | undefined {
  return model.adapters?.length ? adapters?.[key(model)] : undefined;
}

/** The session's strengths with `model`'s replaced. Zeroes, and adapters the model hasn't got, are left out. */
export function withAdapters(adapters: SessionAdapters | undefined, model: Pick<ModelInfo, "provider" | "id" | "adapters">, scales: AdapterScales): SessionAdapters | undefined {
  const known = new Set((model.adapters ?? []).map((a) => a.name));
  const kept = Object.fromEntries(Object.entries(scales).filter(([name, scale]) => known.has(name) && scale > 0));
  const { [key(model)]: _old, ...rest } = adapters ?? {};
  const next = Object.keys(kept).length > 0 ? { ...rest, [key(model)]: kept } : rest;
  return Object.keys(next).length > 0 ? next : undefined;
}

/** What is on, for people: "OpenUncensored 0.5". Empty when nothing is. */
export function adapterText(model: Pick<ModelInfo, "adapters">, scales: AdapterScales | undefined): string {
  return (model.adapters ?? [])
    .filter((a) => (scales?.[a.name] ?? 0) > 0)
    .map((a) => `${a.label} ${Number((scales![a.name]!).toFixed(2))}`)
    .join(", ");
}
