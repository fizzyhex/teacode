import { useRef, useState } from "preact/hooks";
import { prepareInstallHandoff } from "../lib/install.ts";
import { pushBusy, pushState, rpc, toggleNotifications } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useDismiss } from "./useDismiss.ts";

export function NotificationButton({ class: className }: { class?: string } = {}) {
  const [iosTipOpen, setIosTipOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, iosTipOpen, () => setIosTipOpen(false));
  const state = pushState.value;

  if (state === "unsupported") return null;

  const handleClick = () => {
    if (state === "ios-needs-install") {
      if (!iosTipOpen) {
        void prepareInstallHandoff(rpc, { openTip: true });
      }
      setIosTipOpen((open) => !open);
      return;
    }
    void toggleNotifications();
  };

  const label =
    state === "enabled"
      ? "Notifications on"
      : state === "denied"
        ? "Notifications blocked"
        : "Enable notifications";

  return (
    <div class={className ? `notif-wrap ${className}` : "notif-wrap"} ref={wrapRef}>
      <button
        type="button"
        class={state === "enabled" ? "icon-btn icon-btn-lit" : "icon-btn"}
        onClick={handleClick}
        disabled={pushBusy.value}
        title={label}
        aria-label={label}
      >
        <Icon name={state === "enabled" ? "bell-ringing" : "bell"} />
      </button>

      {iosTipOpen && (
        <div class="popover notif-popover" role="dialog" aria-label="iOS notifications">
          <div class="popover-title">Notifications on iOS</div>
          <p class="popover-copy">
            Add teacode to your Home Screen using the Share menu, then open it from there to turn
            on notifications.
          </p>
          <button type="button" class="btn btn-secondary btn-sm" onClick={() => setIosTipOpen(false)}>
            Got it
          </button>
        </div>
      )}
    </div>
  );
}
