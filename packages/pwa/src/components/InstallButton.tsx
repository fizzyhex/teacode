import { useEffect, useRef, useState } from "preact/hooks";
import { detectClientKind, isIOS } from "../lib/format.ts";
import {
  canOfferInstall,
  deferredInstallPrompt,
  installTipRequested,
  triggerInstallPrompt,
} from "../lib/install.ts";
import { rpc } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useDismiss } from "./useDismiss.ts";

export function InstallButton() {
  const [tipOpen, setTipOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useDismiss(wrapRef, tipOpen, () => setTipOpen(false));

  useEffect(() => {
    if (installTipRequested.value) {
      installTipRequested.value = false;
      setTipOpen(true);
    }
  }, [installTipRequested.value]);

  const ios = isIOS();
  const hasNativePrompt = deferredInstallPrompt.value !== null;
  const isPhone = detectClientKind() === "phone";

  if (!canOfferInstall.value || (!ios && !hasNativePrompt && !isPhone)) {
    return null;
  }

  const handleClick = async () => {
    if (tipOpen) {
      setTipOpen(false);
      return;
    }
    setBusy(true);
    try {
      const outcome = await triggerInstallPrompt(rpc);
      if (outcome === "manual") {
        setTipOpen(true);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="notif-wrap" ref={wrapRef}>
      <button
        type="button"
        class="icon-btn"
        onClick={() => void handleClick()}
        disabled={busy}
        title="Add to Home Screen"
        aria-label="Add to Home Screen"
      >
        <Icon name="device-mobile" />
      </button>

      {tipOpen && (
        <div class="popover notif-popover" role="dialog" aria-label="Install teacode">
          <div class="popover-title">Add to Home Screen</div>
          <p class="popover-copy">
            {ios
              ? "Tap Safari's Share button, then choose Add to Home Screen. Your sign-in will transfer automatically."
              : "Open your browser menu and choose Install app or Add to Home screen. Your sign-in will transfer automatically."}
          </p>
          <button type="button" class="btn btn-secondary btn-sm" onClick={() => setTipOpen(false)}>
            Got it
          </button>
        </div>
      )}
    </div>
  );
}
