import { useRef } from "preact/hooks";
import { connectionMenu } from "../lib/context-menus.ts";
import { connectionStatus, isOwner } from "../state/store.ts";
import { useContextMenu } from "./ContextMenu.tsx";
import { Icon } from "./Icon.tsx";

const LABELS = {
  connected: "Connected",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  disconnected: "Offline",
} as const;

/** The connection is the teacup: leaf when connected, breathing while connecting, red when offline. */
export function ConnectionCup({ class: className }: { class?: string }) {
  const status = connectionStatus.value;
  const label = LABELS[status];
  // Desktop: the title bar's connection dot opens Devices… (owner only).
  const ref = useRef<HTMLSpanElement>(null);
  useContextMenu(ref, () => ({ label: "Connection", entries: connectionMenu({ owner: isOwner.value }) }), { longPress: ".cup-wrap" });
  return (
    <span ref={ref} class={className ? `cup-wrap ${className}` : "cup-wrap"} title={label} role="img" aria-label={label}>
      <Icon name="teacup-fill" class={`brand-mark cup-status cup-${status}`} />
    </span>
  );
}

/** Words for the header when the connection isn't healthy; nothing when it is. */
export function connectionProblem(): string | null {
  const status = connectionStatus.value;
  return status === "connected" ? null : LABELS[status];
}
