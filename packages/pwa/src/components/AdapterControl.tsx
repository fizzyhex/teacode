import { useEffect, useState } from "preact/hooks";
import type { AdapterScales } from "@teacode/protocol";
import { sessionScales, withScale } from "../lib/adapters.ts";
import type { ModelInfo } from "../lib/protocol.ts";
import { activeSession, isOwner, setSessionAdapters } from "../state/store.ts";
import { Switch } from "./DeviceSettings.tsx";

/**
 * The model's adapters in the open session: each off, or on at a strength from
 * 0 to 1. Nothing for a model without any, or for guests.
 */
export function AdapterControl({ model }: { model: ModelInfo | null }) {
  const session = activeSession.value;
  if (!isOwner.value || !session || !model?.adapters?.length) return null;
  const scales = sessionScales(session, model);
  const set = (next: AdapterScales) => void setSessionAdapters(session.id, model, next);
  return (
    <div class="adapter-list" role="group" aria-label="Adapters">
      {model.adapters.map((a) => (
        <AdapterRow key={`${session.id}/${a.name}`} label={a.label} scale={scales[a.name] ?? 0} onScale={(s) => set(withScale(scales, a.name, s))} />
      ))}
    </div>
  );
}

function AdapterRow({ label, scale, onScale }: { label: string; scale: number; onScale: (scale: number) => void }) {
  const on = scale > 0;
  /** Where the thumb is while it is dragged; the session hears of it when it is let go. */
  const [drag, setDrag] = useState<number | null>(null);
  /** The strength it had, for turning it on again. */
  const [last, setLast] = useState(on ? scale : 1);
  useEffect(() => {
    setDrag(null);
    if (scale > 0) setLast(scale);
  }, [scale]);
  const shown = drag ?? scale;
  return (
    <div class="adapter-row">
      <div class="adapter-head">
        <span class="composer-sheet-key">{label}</span>
        <span class="adapter-value">{shown > 0 ? shown.toFixed(2) : "Off"}</span>
        <Switch on={on} label={label} onToggle={() => onScale(on ? 0 : last)} />
      </div>
      {/* It keeps its place while off (the sheet grows upwards: the switch would move from under the finger). */}
      <input
        type="range"
        class={shown > 0 ? "adapter-range" : "adapter-range adapter-range-off"}
        min={0}
        max={1}
        step={0.05}
        value={shown}
        style={{ "--at": `${shown * 100}%` }}
        aria-label={`${label} strength`}
        onInput={(e) => setDrag(Number(e.currentTarget.value))}
        onChange={(e) => {
          const to = Number(e.currentTarget.value);
          if (to === scale) setDrag(null);
          else onScale(to);
        }}
      />
    </div>
  );
}
