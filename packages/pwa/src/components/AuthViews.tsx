import { useEffect, useState } from "preact/hooks";
import { defaultDeviceName, formatPairingCodeInput } from "../lib/format.ts";
import { navigateToHash } from "../lib/routing.ts";
import { loadGuestName } from "../lib/storage.ts";
import {
  authError,
  completeGuestInvite,
  completePairing,
  connectionStatus,
  guestEnded,
  revokedReason,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";

export function PairView({ initialCode = "" }: { initialCode?: string }) {
  const [code, setCode] = useState(formatPairingCodeInput(initialCode));
  const [deviceName, setDeviceName] = useState(defaultDeviceName());
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (initialCode) {
      setCode(formatPairingCodeInput(initialCode));
    }
  }, [initialCode]);

  const errorText = localError || authError.value;

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setLocalError(null);
    setBusy(true);
    try {
      await completePairing(code, deviceName);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not pair this device.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="auth-screen">
      <div class="auth-card">
        <div class="auth-brand">
          <Icon
            name="teacup-fill"
            class={`auth-mark cup-status ${
              errorText || revokedReason.value
                ? "cup-disconnected"
                : busy
                  ? "cup-connecting"
                  : "cup-connected"
            }`}
          />
          <span class="auth-brand-name">teacode</span>
        </div>

        <h1 class="auth-title">{initialCode ? "Pair this device" : "Connect to teacode"}</h1>
        <p class="auth-subtitle">
          {initialCode
            ? "Confirm a name for this device to pair it with your desktop."
            : "Enter the pairing code shown in teacode on your desktop."}
        </p>

        {revokedReason.value && (
          <div class="alert alert-amber" role="alert">
            <Icon name="warning" />
            <span>{revokedReason.value}</span>
          </div>
        )}

        <form class="auth-form" onSubmit={handleSubmit}>
          <label class="field">
            <span class="field-label">Pairing code</span>
            <input
              type="text"
              class="input input-mono"
              value={code}
              onInput={(e) => setCode(formatPairingCodeInput((e.target as HTMLInputElement).value))}
              placeholder="XXXX-XXXX"
              autocomplete="one-time-code"
              autocapitalize="characters"
              spellcheck={false}
              maxLength={9}
              required
            />
          </label>

          <label class="field">
            <span class="field-label">Device name</span>
            <input
              type="text"
              class="input"
              value={deviceName}
              onInput={(e) => setDeviceName((e.target as HTMLInputElement).value)}
              placeholder="My phone"
              maxLength={64}
              required
            />
          </label>

          {errorText && (
            <div class="alert alert-red" role="alert">
              <Icon name="warning" />
              <span>{errorText}</span>
            </div>
          )}

          <button type="submit" class="btn btn-primary btn-full" disabled={busy}>
            {busy ? "Pairing…" : "Pair device"}
          </button>
        </form>
      </div>
    </div>
  );
}

/** Where a guest lands after leaving, or when the owner ends their invite. */
export function GuestEndedView() {
  const ended = guestEnded.value;
  if (!ended) return null;
  const rejoin = ended.rejoinToken;
  const name = loadGuestName();

  return (
    <div class="auth-screen">
      <div class="auth-card">
        <div class="auth-brand">
          <Icon
            name="teacup-fill"
            class={`auth-mark cup-status ${ended.reason ? "cup-disconnected" : "cup-idle"}`}
          />
          <span class="auth-brand-name">teacode</span>
        </div>

        <h1 class="auth-title">{ended.reason ? "This invite has ended" : "You left the session"}</h1>
        <p class="auth-subtitle">
          {ended.reason
            ? ended.reason
            : ended.title
              ? `Your invite to ${ended.title} still works, so you can come back any time.`
              : "Your invite still works, so you can come back any time."}
        </p>

        {rejoin && (
          <button
            type="button"
            class="btn btn-primary btn-full"
            onClick={() => (name ? completeGuestInvite(rejoin, name) : navigateToHash(`#invite=${rejoin}`))}
          >
            Rejoin session
          </button>
        )}
      </div>
    </div>
  );
}

export function InviteView({ token }: { token: string }) {
  const [name, setName] = useState(loadGuestName());
  const connecting = connectionStatus.value === "connecting";

  const handleSubmit = (e: Event) => {
    e.preventDefault();
    completeGuestInvite(token, name);
  };

  return (
    <div class="auth-screen">
      <div class="auth-card">
        <div class="auth-brand">
          <Icon
            name="teacup-fill"
            class={`auth-mark cup-status ${
              authError.value || revokedReason.value
                ? "cup-disconnected"
                : connecting
                  ? "cup-connecting"
                  : "cup-connected"
            }`}
          />
          <span class="auth-brand-name">teacode</span>
        </div>

        <h1 class="auth-title">Join shared session</h1>
        <p class="auth-subtitle">
          Choose the name shown next to your messages in this session.
        </p>

        {revokedReason.value && (
          <div class="alert alert-amber" role="alert">
            <Icon name="warning" />
            <span>{revokedReason.value}</span>
          </div>
        )}

        <form class="auth-form" onSubmit={handleSubmit}>
          <label class="field">
            <span class="field-label">Your name</span>
            <input
              type="text"
              class="input"
              value={name}
              onInput={(e) => setName((e.target as HTMLInputElement).value)}
              placeholder="Alex"
              maxLength={64}
              autocomplete="name"
              required
              autoFocus
            />
          </label>

          {authError.value && (
            <div class="alert alert-red" role="alert">
              <Icon name="warning" />
              <span>{authError.value}</span>
            </div>
          )}

          <button type="submit" class="btn btn-primary btn-full" disabled={connecting}>
            {connecting ? "Joining…" : "Join session"}
          </button>
        </form>
      </div>
    </div>
  );
}
