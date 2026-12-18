import { useEffect, useRef, useState } from "preact/hooks";
import { meshLayout, type MeshSelf } from "../lib/device-settings.ts";
import type { PeerInfo } from "../lib/protocol.ts";
import { Icon, osIconName } from "./Icon.tsx";

const W = 420;
const H = 152;
const PAN_MS = 420;

function healthOf(peer: PeerInfo | undefined): "green" | "amber" | "red" | "muted" {
  if (!peer) return "muted";
  if (peer.state === "linked") return (peer.rttMs ?? 0) > 120 ? "amber" : "green";
  if (peer.state === "offline") return "red";
  return "amber";
}

const reduceMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Node positions that glide to `target` when it changes (the mesh panning to
 * a new centre), both for the nodes and the lines between them.
 */
function useGlide(target: Record<string, { x: number; y: number }>): Record<string, { x: number; y: number }> {
  const [shown, setShown] = useState(target);
  const from = useRef(target);
  const key = JSON.stringify(target);
  useEffect(() => {
    const start = from.current;
    if (reduceMotion()) {
      from.current = target;
      setShown(target);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / PAN_MS);
      const e = 1 - Math.pow(1 - t, 3);
      const next: Record<string, { x: number; y: number }> = {};
      for (const [id, to] of Object.entries(target)) {
        const a = start[id] ?? to;
        next[id] = { x: a.x + (to.x - a.x) * e, y: a.y + (to.y - a.y) * e };
      }
      from.current = next;
      setShown(next);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return shown;
}

/**
 * The mesh: the device being configured in the centre, the others around it.
 * Tapping a linked device that's online pans it to the centre and shows its settings.
 */
export function MeshConstellation({
  self,
  peerList,
  selected,
  onSelect,
}: {
  self: MeshSelf;
  peerList: PeerInfo[];
  selected: string | null;
  onSelect: (deviceId: string | null) => void;
}) {
  const { nodes, edges } = meshLayout(self, peerList, selected);
  const pos = useGlide(Object.fromEntries(nodes.map((n) => [n.id, { x: n.x, y: n.y }])));
  const at = (id: string) => pos[id] ?? { x: 0.5, y: 0.5 };
  const centre = nodes.find((n) => n.centre);

  return (
    <div class="mesh-constellation" aria-label="Device mesh: choose a device to configure">
      <svg class="mesh-constellation-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet">
        <ellipse cx={W / 2} cy={H / 2} rx={W * 0.352} ry={H * 0.342} class="mesh-orbit" />
        {edges.map(({ from, to, peer }) => {
          const a = at(from);
          const b = at(to);
          const health = healthOf(peer);
          const isLinked = peer.state === "linked";
          const durSec = peer.rttMs != null ? Math.max(0.7, Math.min(2.8, (peer.rttMs * 22) / 1000)) : 1.8;
          const line = { x1: a.x * W, y1: a.y * H, x2: b.x * W, y2: b.y * H };
          return (
            <g key={to}>
              <line {...line} class={isLinked ? `mesh-link mesh-link-${health}` : "mesh-link mesh-link-offline"} />
              {/* Traffic runs along a live link, faster the lower its round trip. */}
              {isLinked && (
                <line
                  {...line}
                  class={`mesh-link-pulse mesh-link-${health}`}
                  style={{ animationDuration: `${durSec.toFixed(2)}s` }}
                />
              )}
            </g>
          );
        })}
      </svg>

      {nodes.map((n) => {
        const p = at(n.id);
        const health = n.self ? "leaf" : n.peer?.state === "linked" ? healthOf(n.peer) : "muted";
        const cls = [
          "mesh-node",
          n.centre ? "mesh-node-self" : "",
          n.peer?.state === "linked" ? "mesh-node-linked" : "",
          n.peer?.state === "offline" ? "mesh-node-offline" : "",
          n.selectable && !n.centre ? "mesh-node-pick" : "",
        ].join(" ");
        const tip = n.centre
          ? `Showing ${n.name}'s settings`
          : n.selectable
            ? `Show ${n.name}'s settings`
            : n.peer?.state === "offline"
              ? `${n.name} is offline`
              : `Link ${n.name} to change its settings from here`;
        const body = (
          <>
            <Icon name={osIconName(n.os)} class={`mesh-node-os mesh-health-${health}`} />
            <span class="mesh-node-name">{n.name}</span>
            {n.self && !n.centre && <span class="mesh-node-tag">this</span>}
            {!n.self && n.peer?.rttMs != null && <span class="mesh-node-rtt">{Math.round(n.peer.rttMs)}ms</span>}
          </>
        );
        const style = { left: `${p.x * 100}%`, top: `${p.y * 100}%` };
        return n.selectable && !n.centre ? (
          <button
            key={n.id}
            type="button"
            class={cls}
            style={style}
            title={tip}
            aria-label={tip}
            onClick={() => onSelect(n.self ? null : n.id)}
          >
            {body}
          </button>
        ) : (
          <div key={n.id} class={cls} style={style} title={tip} aria-current={n.centre ? "true" : undefined}>
            {body}
          </div>
        );
      })}
      {centre && !centre.self && <span class="sr-only" aria-live="polite">{`Showing ${centre.name}'s settings`}</span>}
    </div>
  );
}
