import { useState } from "preact/hooks";
import {
  closeDiscordSheet,
  connectDiscord,
  disconnectDiscord,
  discordEnabled,
  discordHasToken,
  enableDiscord,
  forgetDiscord,
  discordHostName,
  discordLoading,
  discordSheetOpen,
  discordStatus,
} from "../state/discord.ts";
import { daemonSettings, showToast } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useConfirmTap } from "./useConfirmTap.ts";
import { useEscape } from "./useDismiss.ts";

const DEVELOPER_PORTAL = "https://discord.com/developers/applications";

function SetUp() {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    const t = token.trim();
    if (!t || busy) return;
    setBusy(true);
    setError(null);
    const failed = await connectDiscord(t);
    setBusy(false);
    if (failed) setError(failed);
    else setToken("");
  };

  return (
    <>
      <p class="discord-lede">Chat with your agents from Discord, in DMs or in any server you add the bot to.</p>
      <form
        class="mesh-card mesh-form"
        onSubmit={(e) => {
          e.preventDefault();
          void connect();
        }}
      >
        <input
          type="password"
          class="mesh-input"
          placeholder="Bot token"
          aria-label="Bot token"
          aria-invalid={error ? "true" : undefined}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          value={token}
          onInput={(e) => {
            setToken((e.target as HTMLInputElement).value);
            setError(null);
          }}
        />
        {error && (
          <p class="mesh-error-text" role="alert">
            {error}
          </p>
        )}
        <div class="discord-form-actions">
          <a class="mesh-btn mesh-btn-quiet discord-link" href={DEVELOPER_PORTAL} target="_blank" rel="noopener noreferrer">
            Create a bot
            <Icon name="arrow-square-out" class="icon-2xs" />
          </a>
          <button type="submit" class="mesh-btn mesh-btn-primary" disabled={!token.trim() || busy}>
            {busy ? "Connecting…" : "Connect"}
          </button>
        </div>
      </form>
    </>
  );
}

function Connected() {
  const status = discordStatus.value;
  const name = status?.botName ?? daemonSettings.value.discord?.botName ?? "Bot";
  const host = status ? discordHostName(status) : null;
  const [armed, tap] = useConfirmTap(() => void disconnectDiscord());
  const [busy, setBusy] = useState(false);
  const runHere = async () => {
    if (busy) return;
    setBusy(true);
    const failed = await enableDiscord();
    setBusy(false);
    if (failed) showToast(failed);
  };
  const where = status ? `Runs on ${host ?? "this device"}` : null;
  return (
    <div class="mesh-card">
      <div class="mesh-row">
        <div class="mesh-avatar mesh-avatar-leaf">
          <Icon name="chat-circle" class="icon-sm" />
        </div>
        <div class="mesh-row-copy">
          <div class="mesh-row-title">{name}</div>
          {where && <div class="mesh-row-sub">{where}</div>}
        </div>
        <div class="mesh-inline-actions">
          <button type="button" class={armed ? "mesh-btn mesh-btn-danger" : "mesh-btn mesh-btn-quiet"} onClick={tap}>
            {armed ? "Tap again" : "Disconnect"}
          </button>
          {host ? (
            <button type="button" class="mesh-btn mesh-btn-primary" disabled={busy} onClick={() => void runHere()}>
              {busy ? "Starting…" : "Run here"}
            </button>
          ) : (
            status?.installUrl && (
              <a class="mesh-btn mesh-btn-primary discord-link" href={status.installUrl} target="_blank" rel="noopener noreferrer">
                Add to server
              </a>
            )
          )}
        </div>
      </div>
    </div>
  );
}

/** Off, with the token still stored: turn it on again, or forget the token. */
function TurnedOff() {
  const status = discordStatus.value;
  const name = status?.botName ?? daemonSettings.value.discord?.botName ?? "Bot";
  const [busy, setBusy] = useState(false);
  const [armed, tap] = useConfirmTap(() => void forgetDiscord());
  const turnOn = async () => {
    if (busy) return;
    setBusy(true);
    const failed = await enableDiscord();
    setBusy(false);
    if (failed) showToast(failed);
  };
  return (
    <div class="mesh-card">
      <div class="mesh-row">
        <div class="mesh-avatar mesh-avatar-leaf">
          <Icon name="chat-circle" class="icon-sm" />
        </div>
        <div class="mesh-row-copy">
          <div class="mesh-row-title">{name}</div>
        </div>
        <div class="mesh-inline-actions">
          <button type="button" class={armed ? "mesh-btn mesh-btn-danger" : "mesh-btn mesh-btn-quiet"} onClick={tap}>
            {armed ? "Tap again" : "Forget token"}
          </button>
          <button type="button" class="mesh-btn mesh-btn-primary" disabled={busy} onClick={() => void turnOn()}>
            {busy ? "Starting…" : "Turn on"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** `/discord`: connect the bot (a token from Discord's developer portal), add it to servers, or disconnect it. Owner only. */
export function DiscordSheet() {
  const open = discordSheetOpen.value;
  useEscape(open, closeDiscordSheet);
  if (!open) return null;

  const enabled = discordEnabled.value;
  return (
    <div class="modal-backdrop" onClick={closeDiscordSheet}>
      <div class="modal-sheet mesh-sheet discord-sheet" role="dialog" aria-label="Discord" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title">Discord</h2>
          <button type="button" class="icon-btn" onClick={closeDiscordSheet} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div class="mesh-sheet-body">
          {enabled ? (
            <Connected />
          ) : !discordStatus.value && discordLoading.value ? (
            <p class="mesh-empty">Loading…</p>
          ) : discordHasToken.value ? (
            <TurnedOff />
          ) : (
            <SetUp />
          )}
        </div>
      </div>
    </div>
  );
}
