import { useState } from "preact/hooks";
import { pushBusy, pushState, toggleNotifications } from "../state/store.ts";
import { Icon } from "./Icon.tsx";

export function NotificationButton() {
  const [iosTipOpen, setIosTipOpen] = useState(false);
  const state = pushState.value;

  if (state === "unsupported") return null;

  const handleClick = () => {
    if (state === "ios-needs-install") {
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
    <div class="notif-wrap">
      <button
        type="button"
        class={state === "enabled" ? "icon-btn icon-btn-lit" : "icon-btn"}
        onClick={handleClick}
        disabled={pushBusy.value}
        title={label}
        aria-label={label}
      >
        <Icon name="bell" />
        {state === "enabled" && <span class="notif-dot" aria-hidden="true" />}
      </button>

      {iosTipOpen && (
        <div class="popover notif-popover" role="dialog" aria-label="iOS notifications">
          <div class="popover-title">Notifications on iOS</div>
          <p class="popover-copy">
            Add TeaCode to your Home Screen using the Share menu, then open it from there to turn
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
