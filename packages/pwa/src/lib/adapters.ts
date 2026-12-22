import { modelLabel } from "@teacode/protocol/mentions";
import type { AdapterScales, ModelInfo, SessionAdapters } from "@teacode/protocol";

// A model's adapters in a session (ModelInfo.adapters, SessionSummary.adapters), and what to
// say while the server of a model teacode starts itself isn't up (ModelInfo.serverState).

type Model = Pick<ModelInfo, "provider" | "id" | "adapters">;

export const adapterKey = (m: Pick<ModelInfo, "provider" | "id">): string => `${m.provider}/${m.id}`;

/** The session's strengths for the model's adapters; {} is all off. */
export function sessionScales(session: { adapters?: SessionAdapters } | null | undefined, model: Model): AdapterScales {
  return session?.adapters?.[adapterKey(model)] ?? {};
}

/** `scales` with one adapter's strength changed, to two decimals; off ones are left out. */
export function withScale(scales: AdapterScales, name: string, scale: number): AdapterScales {
  const { [name]: _old, ...rest } = scales;
  const next = Math.round(Math.min(1, Math.max(0, scale)) * 100) / 100;
  return next > 0 ? { ...rest, [name]: next } : rest;
}

/** What is on: "OpenUncensored 0.5". Null when nothing is. */
export function adaptersText(session: { adapters?: SessionAdapters } | null | undefined, model: Model | null): string | null {
  if (!model?.adapters?.length) return null;
  const scales = sessionScales(session, model);
  const on = model.adapters.filter((a) => (scales[a.name] ?? 0) > 0);
  return on.map((a) => `${a.label} ${scales[a.name]}`).join(", ") || null;
}

/** A model row's words while its server isn't up. */
export function serverNote(m: Pick<ModelInfo, "serverState">): string | null {
  switch (m.serverState) {
    case "stopped":
      return "starts when used";
    case "waiting":
      return "waiting to start";
    case "starting":
      return "starting";
    default:
      return null;
  }
}

/** What a running turn is held up by, when that is its model's server. */
export function turnServerNote(
  session: { activeAgents?: ReadonlyArray<{ provider?: string; model?: string }> } | null | undefined,
  models: readonly ModelInfo[],
): string | null {
  const agent = session?.activeAgents?.[0];
  const model = agent && models.find((m) => m.provider === agent.provider && m.id === agent.model);
  if (model?.serverState === "starting") return `Starting ${modelLabel(model)}…`;
  if (model?.serverState === "waiting") return `${modelLabel(model)} starts when another model's turn ends…`;
  return null;
}
