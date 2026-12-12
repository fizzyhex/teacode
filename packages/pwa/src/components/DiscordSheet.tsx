import { useState } from "preact/hooks";
import { modelLabel } from "@teacode/protocol/mentions";
import {
  chatModels,
  closeDiscordSheet,
  connectDiscord,
  disconnectDiscord,
  discordEnabled,
  discordGuestModels,
  discordHasToken,
  enableDiscord,
  forgetDiscord,
  discordHostName,
  discordLoading,
  discordSheetOpen,
  discordStatus,
  guestModelKey,
  revokeSandboxGrant,
  sandboxGrants,
  setGuestModels,
  shortFolder,
} from "../state/discord.ts";
import { openProseLab } from "../state/prose-lab.ts";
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

/**
 * Models for friends: the owner may use any; friends get these, the first
 * being their default. Checking a model adds it, "Default" moves it first.
 */
function GuestModels() {
  const keys = discordGuestModels.value;
  const all = chatModels.value;
  const byKey = new Map(all.map((m) => [guestModelKey(m), m]));
  const allowed = keys.flatMap((k) => byKey.get(k) ?? []);
  const rest = all.filter((m) => !keys.includes(guestModelKey(m)));
  if (all.length === 0) return null;

  const row = (m: (typeof all)[number], on: boolean, first: boolean) => {
    const key = guestModelKey(m);
    const only = on && allowed.length === 1;
    return (
      <div class="mesh-row" key={key}>
        <div class="mesh-row-copy">
          <div class="mesh-row-title-line">
            <span class="mesh-row-title">{modelLabel(m)}</span>
            {first && <span class="mesh-pill mesh-pill-leaf">Default</span>}
          </div>
          <div class="mesh-row-sub">{m.device?.name ?? m.provider}</div>
        </div>
        <div class="mesh-inline-actions">
          {on && !first && (
            <button
              type="button"
              class="mesh-btn mesh-btn-quiet"
              onClick={() => void setGuestModels([key, ...allowed.map(guestModelKey).filter((k) => k !== key)])}
            >
              Make default
            </button>
          )}
          <button
            type="button"
            role="switch"
            aria-label={modelLabel(m)}
            aria-checked={on}
            disabled={only}
            class={on ? "switch switch-on" : "switch"}
            onClick={() => void setGuestModels(on ? allowed.map(guestModelKey).filter((k) => k !== key) : [...allowed.map(guestModelKey), key])}
          >
            <span class="switch-knob" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <section class="mesh-section">
      <h3 class="mesh-section-label">Models for friends</h3>
      <p class="discord-lede">You can use any model. Friends get these, and the first answers unless they pick another.</p>
      <div class="mesh-card">
        {allowed.map((m, i) => row(m, true, i === 0))}
        {rest.map((m) => row(m, false, false))}
      </div>
    </section>
  );
}

/**
 * The sandbox Discord sessions run in: whether it's ready on this device (else why,
 * with the command that sets it up) and the hosts allowed for folders, each revocable.
 */
function SandboxSection() {
  const sandbox = discordStatus.value?.sandbox;
  const grants = sandboxGrants.value;
  if (!sandbox) return null;
  return (
    <section class="mesh-section">
      <h3 class="mesh-section-label">Sandbox</h3>
      <div class="mesh-card">
        <div class="mesh-row">
          <div class="mesh-row-copy">
            <div class="mesh-row-title-line">
              <span class="mesh-row-title">{sandbox.available ? "Ready on this device" : "Not ready on this device"}</span>
              <span class={sandbox.available ? "mesh-pill mesh-pill-green" : "mesh-pill"}>{sandbox.available ? "On" : "Off"}</span>
            </div>
            <div class="mesh-row-sub">
              {sandbox.available
                ? "Discord sessions run in it, and friends can't start one outside it."
                : (sandbox.reason ?? "It can't run here.")}
            </div>
          </div>
        </div>
        {grants.map((g) => (
          <div class="mesh-row" key={`${g.cwd}|${g.host}|${g.port ?? ""}`}>
            <div class="mesh-row-copy">
              <div class="mesh-row-title">{g.port === null ? g.host : `${g.host}:${g.port}`}</div>
              <div class="mesh-row-sub" title={g.cwd}>
                {shortFolder(g.cwd)}
              </div>
            </div>
            <div class="mesh-inline-actions">
              <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => void revokeSandboxGrant(g)}>
                Revoke
              </button>
            </div>
          </div>
        ))}
      </div>
      {grants.length === 0 && <p class="discord-lede">No hosts are allowed for folders yet. They appear when someone picks Allow for this folder.</p>}
    </section>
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

/** The prose lab: the writing guide tried on real turns, in a page of its own. */
function ProseLabEntry() {
  return (
    <section class="mesh-section">
      <h3 class="mesh-section-label">Writing</h3>
      <div class="mesh-card">
        <div class="mesh-row">
          <div class="mesh-avatar">
            <Icon name="pencil-simple" class="icon-sm" />
          </div>
          <div class="mesh-row-copy">
            <div class="mesh-row-title">Prose lab</div>
            <div class="mesh-row-sub">Edit how teapilot writes on Discord, and try it on real turns</div>
          </div>
          <div class="mesh-inline-actions">
            <button type="button" class="mesh-btn mesh-btn-primary" onClick={openProseLab}>
              Open
            </button>
          </div>
        </div>
      </div>
    </section>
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
            <>
              <Connected />
              <GuestModels />
              {discordStatus.value?.isHost !== false && <SandboxSection />}
            </>
          ) : !discordStatus.value && discordLoading.value ? (
            <p class="mesh-empty">Loading…</p>
          ) : discordHasToken.value ? (
            <TurnedOff />
          ) : (
            <SetUp />
          )}
          <ProseLabEntry />
        </div>
      </div>
    </div>
  );
}
