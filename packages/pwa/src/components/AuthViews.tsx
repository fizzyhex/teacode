import { useEffect, useState } from "preact/hooks";
import { defaultDeviceName, formatPairingCodeInput, isStandalonePwa } from "../lib/format.ts";
import { wasMovedToNewInstall } from "../lib/reinstall.ts";
import { navigateToHash, normalizeRecoveryUrl, resolveDaemonEndpoints } from "../lib/routing.ts";
import { loadGuestName } from "../lib/storage.ts";
import {
  authError,
  completeGuestInvite,
  completePairing,
  connectionStatus,
  guestEnded,
  reachabilityState,
  retryConnection,
  revokedReason,
  signOut,
  storedAuth,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useConfirmTap } from "./useConfirmTap.ts";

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

        {!initialCode && isStandalonePwa() && wasMovedToNewInstall() && (
          <div class="alert alert-amber" role="note">
            <Icon name="device-mobile" />
            <span>teacode moved to your new home-screen icon. You can remove this one.</span>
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
          Pick the name others in this session will see.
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

/**
 * Shown when the PWA boots from cache (or loses its host before authenticating)
 * and cannot reach the daemon at the installed origin.
 */
export function UnreachableView() {
  const [showAddressForm, setShowAddressForm] = useState(false);
  const [nextAddress, setNextAddress] = useState("");
  const [addressError, setAddressError] = useState<string | null>(null);
  const [forgetArmed, forgetTap] = useConfirmTap(signOut);

  const auth = storedAuth.value;
  const isGuest = auth?.mode === "guest";
  const probe = reachabilityState.value;
  const currentOrigin = resolveDaemonEndpoints().httpBase;
  const retrying = connectionStatus.value === "connecting";

  const title = isGuest ? "Can't reach shared session" : "Can't reach teacode";
  const subtitle = isGuest
    ? probe === "http-error"
      ? "This shared link isn't active anymore. The owner may have stopped sharing this session."
      : "Couldn't connect to the shared session. Check your connection, or ask the owner if sharing is still on."
    : probe === "http-error"
      ? "The host responded, but teacode isn't serving at this address. Check that /ts-serve is running on your desktop and that its port hasn't changed."
      : "Check that Tailscale is connected on this device and that teacode is running on your desktop.";

  const handleOpenAddress = (e: Event) => {
    e.preventDefault();
    const normalized = normalizeRecoveryUrl(nextAddress);
    if (!normalized) {
      setAddressError(
        nextAddress.trim() ? "That doesn't look like an address. Try https://my-pc.tail1234.ts.net" : "Enter the new teacode address first.",
      );
      return;
    }
    setAddressError(null);
    window.open(normalized, "_blank", "noopener,noreferrer");
  };

  return (
    <div class="auth-screen">
      <div class="auth-card">
        <div class="auth-brand">
          <Icon
            name="teacup-fill"
            class={`auth-mark cup-status ${retrying ? "cup-connecting" : "cup-disconnected"}`}
          />
          <span class="auth-brand-name">teacode</span>
        </div>

        <h1 class="auth-title">{title}</h1>
        <p class="auth-subtitle">{subtitle}</p>

        <div class="recovery-origin" title={currentOrigin}>
          {currentOrigin}
        </div>

        <div class="recovery-actions">
          <button
            type="button"
            class="btn btn-primary btn-full"
            onClick={() => retryConnection()}
            disabled={retrying}
          >
            <Icon name="arrow-clockwise" class="icon-sm" />
            <span>{retrying ? "Checking…" : "Try again"}</span>
          </button>

          <button
            type="button"
            class="btn btn-secondary btn-full"
            onClick={() => {
              setShowAddressForm((open) => !open);
              setAddressError(null);
            }}
          >
            <span>{showAddressForm ? "Hide address recovery" : "Open a different address"}</span>
          </button>
        </div>

        {showAddressForm && (
          <form class="auth-form recovery-form" onSubmit={handleOpenAddress} noValidate>
            {/* noValidate: the browser's own URL check refuses a bare host (my-pc.ts.net) and, in an
                installed PWA, often silently. handleOpenAddress adds https:// and explains what's wrong. */}
            <label class="field">
              <span class="field-label">New teacode address</span>
              <input
                type="text"
                inputMode="url"
                class="input input-mono"
                value={nextAddress}
                onInput={(e) => {
                  setNextAddress((e.target as HTMLInputElement).value);
                  setAddressError(null);
                }}
                placeholder="https://my-pc.tail1234.ts.net"
                autocapitalize="none"
                autocorrect="off"
                spellcheck={false}
                aria-invalid={addressError ? "true" : undefined}
              />
            </label>

            <p class="recovery-hint">
              Opens in your browser so you can sign in and add the new address to your Home Screen.
            </p>

            {addressError && (
              <div class="alert alert-red" role="alert">
                <Icon name="warning" />
                <span>{addressError}</span>
              </div>
            )}

            <button type="submit" class="btn btn-primary btn-full">
              Open in browser
            </button>
          </form>
        )}

        <div class="recovery-footer">
          <button
            type="button"
            class={forgetArmed ? "text-btn text-btn-danger" : "text-btn"}
            onClick={isGuest ? signOut : forgetTap}
          >
            {isGuest
              ? "Leave session"
              : forgetArmed
                ? "Tap again to forget this device"
                : "Forget this device"}
          </button>
        </div>
      </div>
    </div>
  );
}
