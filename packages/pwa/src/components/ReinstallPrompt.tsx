import { useEffect, useState } from "preact/hooks";
import { canOfferInstall, deferredInstallPrompt, triggerInstallPrompt } from "../lib/install.ts";
import {
  browserName,
  copyFallbackLink,
  dismissReinstall,
  openInBrowser,
  reinstallBusy,
  reinstallFallbackUrl,
  reinstallView,
} from "../state/reinstall.ts";
import { rpc } from "../state/store.ts";
import { Icon } from "./Icon.tsx";

/**
 * Reinstalling for a new home-screen icon, in the tips' quiet voice on a small
 * floating card: in the installed app, the offer to open teacode in the
 * browser; in that browser tab, the steps to add it again (state/reinstall.ts).
 */
export function ReinstallPrompt() {
  const view = reinstallView.value;
  if (!view) return null;
  return (
    <section class="reinstall-card tip-note" role="note" aria-label="Update the home-screen icon">
      <Icon name="sparkle" class="tip-glyph icon-xs" />
      <div class="tip-body">{view.kind === "offer" ? <Offer platform={view.platform} /> : <Landing platform={view.platform} />}</div>
    </section>
  );
}

function Offer({ platform }: { platform: "ios" | "android" | "other" }) {
  const browser = browserName(platform);
  const fallback = reinstallFallbackUrl.value;
  return (
    <>
      <div class="tip-title">Update the home-screen icon</div>
      <div class="tip-why">
        {platform === "ios"
          ? `iOS keeps the icon an app was added with. Add teacode again from ${browser}, then remove this one. You'll stay signed in.`
          : `${browser} updates installed apps on its own, usually within a day${
              platform === "android" ? " (it may ask under ⋮ › Review app update)" : ""
            }. To switch now, reinstall from ${browser}. You'll stay signed in.`}
      </div>
      {fallback && (
        <div class="tip-outcome" role="status">
          <span>{`${browser} didn't open? Copy the link into ${browser} within 5 minutes.`}</span>
        </div>
      )}
      <div class="tip-actions">
        <button
          type="button"
          class="text-btn text-btn-xs tip-accept"
          disabled={reinstallBusy.value}
          onClick={() => void openInBrowser()}
        >
          {`Open in ${browser}`}
        </button>
        {fallback && (
          <button type="button" class="text-btn text-btn-xs tip-quiet" onClick={() => void copyFallbackLink()}>
            Copy link
          </button>
        )}
        <button type="button" class="text-btn text-btn-xs tip-quiet" onClick={dismissReinstall}>
          Not now
        </button>
      </div>
    </>
  );
}

function Landing({ platform }: { platform: "ios" | "android" | "other" }) {
  const [installed, setInstalled] = useState(false);
  useEffect(() => {
    const onInstalled = () => setInstalled(true);
    window.addEventListener("appinstalled", onInstalled);
    return () => window.removeEventListener("appinstalled", onInstalled);
  }, []);
  const browser = browserName(platform);
  const canPrompt = deferredInstallPrompt.value !== null && canOfferInstall.value;

  if (installed) {
    return (
      <>
        <div class="tip-title">Installed</div>
        <div class="tip-why">Open teacode from your home screen. You're signed in there already.</div>
        <div class="tip-actions">
          <button type="button" class="text-btn text-btn-xs tip-quiet" onClick={dismissReinstall}>
            Done
          </button>
        </div>
      </>
    );
  }

  const steps =
    platform === "ios"
      ? [
          "Tap Share, then Add to Home Screen.",
          "Open the new icon. You're signed in already.",
          "Press and hold the old icon, then remove it.",
        ]
      : platform === "android"
        ? [
            "Press and hold the old teacode icon, then Uninstall.",
            canPrompt ? "Come back and tap Install." : `Come back and choose ⋮ › Install app.`,
            "Open the new app. You're signed in already.",
          ]
        : [
            "Remove the installed teacode app.",
            canPrompt ? "Tap Install." : "Install it again from the address bar or the browser menu.",
            "Open the new app. You're signed in already.",
          ];

  return (
    <>
      <div class="tip-title">{platform === "ios" ? "Add teacode to your Home Screen" : "Reinstall teacode"}</div>
      {platform !== "ios" && (
        <div class="tip-why">{`Optional: ${browser} also updates the icon on its own.`}</div>
      )}
      <ol class="reinstall-steps">
        {steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <div class="tip-actions">
        {canPrompt && platform !== "ios" && (
          <button
            type="button"
            class="text-btn text-btn-xs tip-accept"
            onClick={() => void triggerInstallPrompt(rpc)}
          >
            Install
          </button>
        )}
        <button type="button" class="text-btn text-btn-xs tip-quiet" onClick={dismissReinstall}>
          Done
        </button>
      </div>
    </>
  );
}
