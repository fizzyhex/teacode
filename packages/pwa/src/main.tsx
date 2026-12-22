import { computed } from "@preact/signals";
import { render } from "preact";
import { App } from "./App.tsx";
import { listenForNotificationOpens, startPresenceReporting } from "./lib/presence.ts";
import { activeSession, principal, rpc } from "./state/store.ts";
import { startAppIconSync } from "./state/app-icon.ts";
import { startReinstallTracking } from "./state/reinstall.ts";
import { startTheme } from "./state/theme.ts";
import "./styles.css";

startTheme();

const root = document.getElementById("app");
if (root) {
  render(<App />, root);
}

if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
    // Non-fatal: SW may be unavailable on insecure non-localhost origins.
  });
  listenForNotificationOpens();
}

// The favicon follows this device's app icon setting.
startAppIconSync();
// An installed app offers a reinstall when that icon changes (state/reinstall.ts).
startReinstallTracking();

// Phone pushes about a session wait while it's on screen here.
startPresenceReporting(
  rpc,
  principal,
  computed(() => activeSession.value?.id ?? null),
);
