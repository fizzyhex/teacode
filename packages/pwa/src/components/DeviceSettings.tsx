import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  MAGIC_LICENCES,
  WEB_SEARCH_BACKENDS,
  magicKeyLine,
  onlyOnDevice,
  searxngSources,
  usesSearxng,
  webSearchLine,
  type MeshSelf,
} from "../lib/device-settings.ts";
import type { DaemonSettingsInfo, PeerInfo, RemoteSettingsPatch } from "../lib/protocol.ts";
import {
  deviceDependencies,
  installDependency,
  installRemoteDependency,
  installingDependency,
  refreshDependencies,
  refreshRemoteDependencies,
  remoteDependencies,
  remoteInstalling,
  registerMagicImagesKey,
  setAvailableToDevices,
  setMagicImages,
  setMemory,
  setOpenSearchResults,
  setRemoteSettings,
  setSandboxTools,
  setVoice,
  setWebSearch,
} from "../state/store.ts";

type WebSearch = NonNullable<DaemonSettingsInfo["webSearch"]>;
type MagicPatch = NonNullable<RemoteSettingsPatch["magicImages"]>;
type Magic = NonNullable<DaemonSettingsInfo["magicImages"]>;

const MAGIC_DEFAULT: Magic = { enabled: false, hasKey: false, verified: false, licence: "any", hideSensitive: true };

export function Switch({ on, label, disabled, onToggle }: { on: boolean; label: string; disabled?: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      class={on ? "switch switch-on" : "switch"}
      onClick={onToggle}
    >
      <span class="switch-knob" />
    </button>
  );
}

/** One setting: its name, what it does in a short line, and its control at the right. */
export function SettingRow({
  title,
  sub,
  control,
  children,
  nested,
}: {
  title: string;
  sub?: ComponentChildren;
  control?: ComponentChildren;
  /** Details shown under the row (only while the setting is on). */
  children?: ComponentChildren;
  nested?: boolean;
}) {
  return (
    <div class={nested ? "dev-row dev-row-nested" : "dev-row"}>
      <div class="dev-row-main">
        <div class="dev-row-copy">
          <div class="dev-row-title">{title}</div>
          {sub && <div class="dev-row-sub">{sub}</div>}
        </div>
        {control}
      </div>
      {children && <div class="dev-detail">{children}</div>}
    </div>
  );
}

function Select<T extends string>({
  value,
  options,
  label,
  onChange,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  label: string;
  onChange: (v: T) => void;
}) {
  return (
    <select
      class="input dev-select"
      aria-label={label}
      value={value}
      onChange={(e) => onChange((e.currentTarget as HTMLSelectElement).value as T)}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** "Available to my devices": switched here; over the mesh only shown, since turning it off would cut the link. */
export function AvailabilityRow({ settings, remote }: { settings: DaemonSettingsInfo; remote?: { name: string } }) {
  return (
    <SettingRow
      title="Available to my devices"
      sub={
        remote
          ? `${settings.availableToDevices ? "On" : "Off"}. ${onlyOnDevice(remote.name)} Turning it off would cut this link.`
          : "Linked devices and your phone reach it over Tailscale."
      }
      control={
        remote ? undefined : (
          <Switch
            on={settings.availableToDevices}
            label="Available to my devices"
            onToggle={() => void setAvailableToDevices(!settings.availableToDevices)}
          />
        )
      }
    />
  );
}

/**
 * The settings of the device being configured, grouped: how it's reached, and
 * what its agents can do. `remote` is a linked device configured over the mesh:
 * the same rows, minus what stays with that device (keys, reachability).
 */
export function DeviceSettingsGroups({
  settings,
  self,
  peers,
  remote,
}: {
  settings: DaemonSettingsInfo;
  self: MeshSelf;
  peers: PeerInfo[];
  /** A linked device's id and name; absent: this device. */
  remote?: { id: string; name: string };
}) {
  const configuring = remote ? { id: remote.id, name: remote.name, self: false } : { id: self.id, name: self.name, self: true };
  const ws: WebSearch = settings.webSearch ?? {};
  const backend = ws.backend ?? "auto";
  const magic: Magic = settings.magicImages ?? MAGIC_DEFAULT;

  const [urlDraft, setUrlDraft] = useState(ws.searxngUrl ?? "");
  useEffect(() => setUrlDraft(ws.searxngUrl ?? ""), [ws.searxngUrl, configuring.id]);
  const [keyForm, setKeyForm] = useState<"none" | "enter" | "register">("none");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [regName, setRegName] = useState(() => `teacode-${Math.random().toString(36).slice(2, 8)}`);
  const [regEmail, setRegEmail] = useState("");
  const [keyStatus, setKeyStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setKeyForm("none");
    setKeyStatus(null);
    if (remote) void refreshRemoteDependencies(remote.id);
    else void refreshDependencies();
  }, [configuring.id]);

  // Every change goes to the device being configured: here, or over the mesh.
  const changeMemory = (on: boolean) =>
    remote ? void setRemoteSettings(remote.id, { memory: on }, { ...settings, memory: on }) : void setMemory(on);
  // On unless turned off (an older daemon that doesn't say: on, as it never asked differently).
  const openResults = settings.openSearchResults !== false;
  const changeOpenResults = (on: boolean) =>
    remote
      ? void setRemoteSettings(remote.id, { openSearchResults: on }, { ...settings, openSearchResults: on })
      : void setOpenSearchResults(on);
  const changeWebSearch = (next: WebSearch) =>
    remote ? void setRemoteSettings(remote.id, { webSearch: next }, { ...settings, webSearch: next }) : void setWebSearch(next);
  const changeMagic = (patch: MagicPatch) => {
    if (!remote) return void setMagicImages(patch);
    const { clearKey, ...rest } = patch;
    const shown: Magic = { ...magic, ...rest, ...(clearKey ? { hasKey: false, verified: false } : {}) };
    void setRemoteSettings(remote.id, { magicImages: patch }, { ...settings, magicImages: shown });
  };
  const saveUrl = () => {
    const next = urlDraft.trim() || undefined;
    if (next !== ws.searxngUrl) changeWebSearch({ ...ws, searxngUrl: next });
  };

  const sources = searxngSources(configuring, self, peers, ws.peerId);

  return (
    <>
      <section class="mesh-section">
        <h3 class="mesh-section-label">Agents</h3>
        <div class="mesh-card dev-group">
          <SettingRow
            title="Memory"
            sub="Remember your preferences and project facts across sessions."
            control={<Switch on={settings.memory === true} label="Memory" onToggle={() => changeMemory(!settings.memory)} />}
          />

          {settings.webSearch === undefined && remote ? (
            <SettingRow title="Web search" sub={`Needs a newer teacode on ${remote.name}.`} />
          ) : (
            <SettingRow
              title="Web search"
              sub={!remote && deviceDependencies.value ? deviceDependencies.value.webSearch.detail : webSearchLine(backend)}
              control={
                <Select
                  label="Web search"
                  value={backend}
                  options={WEB_SEARCH_BACKENDS}
                  onChange={(b) => changeWebSearch({ ...ws, backend: b })}
                />
              }
            >
              {usesSearxng(backend) && (
                <>
                  {sources.length > 1 && (
                    <SettingRow
                      nested
                      title="SearXNG"
                      control={
                        <Select
                          label="SearXNG source"
                          value={ws.peerId ?? ""}
                          options={sources}
                          onChange={(v) => changeWebSearch({ ...ws, peerId: v || undefined })}
                        />
                      }
                    />
                  )}
                  {!ws.peerId && (
                    <input
                      type="url"
                      class="mesh-input"
                      aria-label="SearXNG URL"
                      placeholder="SearXNG URL, e.g. http://127.0.0.1:8888"
                      value={urlDraft}
                      onInput={(e) => setUrlDraft((e.currentTarget as HTMLInputElement).value)}
                      onBlur={saveUrl}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") saveUrl();
                      }}
                    />
                  )}
                  {!ws.peerId && ws.searxngUrl && (
                    <SettingRow
                      nested
                      title="Share with linked devices"
                      sub="They can search through it."
                      control={
                        <Switch
                          on={ws.shareSearxng === true}
                          label="Share SearXNG with linked devices"
                          onToggle={() => changeWebSearch({ ...ws, shareSearxng: !ws.shareSearxng || undefined })}
                        />
                      }
                    />
                  )}
                </>
              )}
              {backend !== "none" && (settings.openSearchResults !== undefined || !remote) && (
                <SettingRow
                  nested
                  title="Open sites from web results without asking"
                  sub="Sandboxed sessions open the sites a search found, until the turn ends."
                  control={
                    <Switch
                      on={openResults}
                      label="Open sites from web results without asking"
                      onToggle={() => changeOpenResults(!openResults)}
                    />
                  }
                />
              )}
            </SettingRow>
          )}

          {settings.magicImages === undefined && remote ? (
            <SettingRow title="Magic images" sub={`Needs a newer teacode on ${remote.name}.`} />
          ) : (
            <SettingRow
              title="Magic images"
              sub="Illustrate replies with openly licensed photos."
              control={<Switch on={magic.enabled} label="Magic images" onToggle={() => changeMagic({ enabled: !magic.enabled })} />}
            >
              {magic.enabled && (
                <>
                  <SettingRow
                    nested
                    title="Licence"
                    control={
                      <Select
                        label="Magic images licence"
                        value={magic.licence}
                        options={MAGIC_LICENCES}
                        onChange={(licence) => changeMagic({ licence })}
                      />
                    }
                  />
                  <SettingRow
                    nested
                    title="Hide sensitive images"
                    control={
                      <Switch
                        on={magic.hideSensitive !== false}
                        label="Hide sensitive images"
                        onToggle={() => changeMagic({ hideSensitive: !(magic.hideSensitive !== false) })}
                      />
                    }
                  />
                  <SettingRow
                    nested
                    title="Openverse key"
                    sub={remote ? `${magicKeyLine(magic)} Keys are added on ${remote.name} itself.` : magicKeyLine(magic)}
                    control={
                      <div class="mesh-inline-actions">
                        {magic.hasKey && (
                          <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => changeMagic({ clearKey: true })}>
                            Remove
                          </button>
                        )}
                        {!remote && (
                          <button
                            type="button"
                            class="mesh-btn mesh-btn-secondary"
                            aria-expanded={keyForm !== "none"}
                            onClick={() => {
                              setKeyStatus(null);
                              setKeyForm(keyForm === "none" ? "enter" : "none");
                            }}
                          >
                            {keyForm !== "none" ? "Close" : magic.hasKey ? "Replace" : "Add key"}
                          </button>
                        )}
                      </div>
                    }
                  />
                  {!remote && keyForm === "enter" && (
                    <div class="mesh-form dev-key-form">
                      <input
                        type="text"
                        class="mesh-input"
                        aria-label="Openverse client ID"
                        placeholder="Client ID"
                        value={clientId}
                        onInput={(e) => setClientId((e.currentTarget as HTMLInputElement).value)}
                      />
                      <input
                        type="password"
                        class="mesh-input"
                        aria-label="Openverse client secret"
                        placeholder="Client secret"
                        value={clientSecret}
                        onInput={(e) => setClientSecret((e.currentTarget as HTMLInputElement).value)}
                      />
                      <div class="mesh-inline-actions mesh-actions-split">
                        <button type="button" class="dev-link" onClick={() => setKeyForm("register")}>
                          No key? Get one free
                        </button>
                        <button
                          type="button"
                          class="mesh-btn mesh-btn-primary"
                          disabled={busy || !clientId.trim() || !clientSecret.trim()}
                          onClick={async () => {
                            setBusy(true);
                            const ok = await setMagicImages({ clientId: clientId.trim(), clientSecret: clientSecret.trim() });
                            setBusy(false);
                            if (ok) {
                              setClientId("");
                              setClientSecret("");
                              setKeyForm("none");
                            }
                          }}
                        >
                          Save key
                        </button>
                      </div>
                    </div>
                  )}
                  {!remote && keyForm === "register" && (
                    <div class="mesh-form dev-key-form">
                      <input
                        type="text"
                        class="mesh-input"
                        aria-label="Openverse app name"
                        placeholder="App name (unique on Openverse)"
                        value={regName}
                        onInput={(e) => setRegName((e.currentTarget as HTMLInputElement).value)}
                      />
                      <input
                        type="email"
                        class="mesh-input"
                        aria-label="Email for Openverse verification"
                        placeholder="you@example.com"
                        value={regEmail}
                        onInput={(e) => setRegEmail((e.currentTarget as HTMLInputElement).value)}
                      />
                      <div class="mesh-inline-actions mesh-actions-split">
                        <button type="button" class="dev-link" onClick={() => setKeyForm("enter")}>
                          I have a key
                        </button>
                        <button
                          type="button"
                          class="mesh-btn mesh-btn-primary"
                          disabled={busy || !regName.trim() || !regEmail.trim()}
                          onClick={async () => {
                            setBusy(true);
                            setKeyStatus(null);
                            const res = await registerMagicImagesKey(regName.trim(), regEmail.trim());
                            setBusy(false);
                            if (res.ok) {
                              setRegEmail("");
                              setKeyForm("none");
                              setKeyStatus("Check your email and click the link from Openverse.");
                            } else {
                              setKeyStatus(res.error ?? "Registration failed.");
                            }
                          }}
                        >
                          Register
                        </button>
                      </div>
                    </div>
                  )}
                  {keyStatus && <div class="dev-row-sub">{keyStatus}</div>}
                </>
              )}
            </SettingRow>
          )}
        </div>
      </section>
      {remote && remoteDependencies.value?.deviceId === remote.id && remoteDependencies.value.deps.voice && (
        <section class="mesh-section">
          <h3 class="mesh-section-label">Optional tools</h3>
          <div class="mesh-card dev-group">
            <VoiceRow settings={settings} remote={remote} />
          </div>
        </section>
      )}
      {!remote && deviceDependencies.value && (
        <section class="mesh-section">
          <h3 class="mesh-section-label">Optional tools</h3>
          <div class="mesh-card dev-group">
            {!deviceDependencies.value.git.installed && (
              <SettingRow
                title="Git for Windows"
                sub="Needed for bash commands, git branches, and the sandbox."
                control={
                  <button
                    type="button"
                    class="mesh-btn mesh-btn-primary"
                    disabled={installingDependency.value !== null}
                    onClick={() => void installDependency("git")}
                  >
                    {installingDependency.value === "git" ? "Installing…" : "Install"}
                  </button>
                }
              />
            )}
            <SettingRow
              title="Headless browser"
              sub={
                deviceDependencies.value.headlessBrowser.installed
                  ? "Installed — Discord and headless sessions can browse web pages."
                  : "Lets Discord and headless sessions browse web pages via agent-browser and Chrome."
              }
              control={
                deviceDependencies.value.headlessBrowser.installed ? (
                  <span class="mesh-pill mesh-pill-green">Installed</span>
                ) : (
                  <button
                    type="button"
                    class="mesh-btn mesh-btn-quiet"
                    disabled={installingDependency.value !== null}
                    onClick={() => void installDependency("agent-browser")}
                  >
                    {installingDependency.value === "agent-browser" ? "Installing…" : "Install"}
                  </button>
                )
              }
            />
            <SettingRow
              title="Sandbox toolchain"
              sub="Adds pandoc, ImageMagick, ripgrep and Remotion (video) inside sandboxed sessions, plus system ffmpeg. About 230 MB to download, most of it Remotion."
              control={
                <Switch
                  on={settings.sandboxTools?.toolchain === true}
                  label="Sandbox toolchain"
                  onToggle={() => void setSandboxTools({ toolchain: !(settings.sandboxTools?.toolchain === true) })}
                />
              }
            >
              {settings.sandboxTools?.toolchain === true && (
                <div class="dev-row-sub">
                  {[
                    `pandoc: ${deviceDependencies.value.sandboxToolchain.pandoc}`,
                    `ImageMagick: ${deviceDependencies.value.sandboxToolchain.imagemagick}`,
                    `ripgrep: ${deviceDependencies.value.sandboxToolchain.ripgrep}`,
                    `ffmpeg: ${deviceDependencies.value.sandboxToolchain.ffmpeg}`,
                    ...(deviceDependencies.value.sandboxToolchain.remotion ? [`Remotion: ${deviceDependencies.value.sandboxToolchain.remotion}`] : []),
                  ].join(" · ")}
                </div>
              )}
            </SettingRow>
            <SettingRow
              title="Sandbox Python & yt-dlp"
              sub="Adds uv-managed Python packages and yt-dlp inside sandboxed sessions."
              control={
                <Switch
                  on={settings.sandboxTools?.python === true}
                  label="Sandbox Python & yt-dlp"
                  onToggle={() => void setSandboxTools({ python: !(settings.sandboxTools?.python === true) })}
                />
              }
            >
              {settings.sandboxTools?.python === true && (
                <div class="mesh-inline-actions mesh-actions-split">
                  <span class="dev-row-sub">{deviceDependencies.value.sandboxPython.detail}</span>
                  {!deviceDependencies.value.sandboxPython.uvInstalled && (
                    <button
                      type="button"
                      class="mesh-btn mesh-btn-quiet"
                      disabled={installingDependency.value !== null}
                      onClick={() => void installDependency("uv")}
                    >
                      {installingDependency.value === "uv" ? "Installing…" : "Install uv"}
                    </button>
                  )}
                </div>
              )}
            </SettingRow>
            <VoiceRow settings={settings} />
          </div>
        </section>
      )}
    </>
  );
}

/** Discord voice calls: an opt-in download, with its own (optional) ElevenLabs key for cloned voices. */
function VoiceRow({ settings, remote }: { settings: DaemonSettingsInfo; remote?: { id: string; name: string } }) {
  const voice = remote
    ? remoteDependencies.value?.deviceId === remote.id
      ? remoteDependencies.value.deps.voice
      : undefined
    : deviceDependencies.value?.voice;
  const [keyOpen, setKeyOpen] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  if (!voice) return null;
  // Over the mesh, the install runs there; this page only starts it and watches.
  const pending = remote ? remoteInstalling.value !== null : installingDependency.value !== null;
  const install = (target: "voice" | "voice-remove") =>
    remote ? void installRemoteDependency(remote.id, target) : void installDependency(target);
  const installing = voice.state === "installing" || (remote ? remoteInstalling.value === remote.id : installingDependency.value === "voice");
  const on = voice.state === "ready";
  const hasKey = settings.voice?.hasElevenLabsKey === true;
  return (
    <SettingRow
      title="Discord voice calls"
      sub={installing && voice.fraction !== undefined ? `${voice.detail} ${Math.round(voice.fraction * 100)}%` : voice.detail}
      control={
        installing ? (
          <span class="mesh-pill">Installing…</span>
        ) : on ? (
          <button type="button" class="mesh-btn mesh-btn-quiet" disabled={pending} onClick={() => install("voice-remove")}>
            Remove
          </button>
        ) : (
          <button type="button" class="mesh-btn mesh-btn-primary" disabled={pending} onClick={() => install("voice")}>
            {voice.state === "failed" ? "Retry" : "Install"}
          </button>
        )
      }
    >
      {on && remote && (
        <div class="dev-row-sub">
          {hasKey
            ? "ElevenLabs key set: /clone can give the agent a cloned voice."
            : `Optional: an ElevenLabs key lets /clone give the agent a cloned voice. Keys are added on ${remote.name} itself.`}
        </div>
      )}
      {on && !remote && (
        <div class="mesh-inline-actions mesh-actions-split">
          <span class="dev-row-sub">
            {hasKey ? "ElevenLabs key set: /clone can give the agent a cloned voice." : "Optional: your own ElevenLabs key lets /clone give the agent a cloned voice."}
          </span>
          <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => setKeyOpen(!keyOpen)}>
            {keyOpen ? "Close" : hasKey ? "Replace key" : "Add key"}
          </button>
        </div>
      )}
      {on && !remote && keyOpen && (
        <div class="mesh-form dev-key-form">
          <input
            type="password"
            class="mesh-input"
            aria-label="ElevenLabs API key"
            placeholder="ElevenLabs API key"
            value={key}
            onInput={(e) => setKey((e.currentTarget as HTMLInputElement).value)}
          />
          <div class="mesh-inline-actions mesh-actions-split">
            {hasKey ? (
              <button
                type="button"
                class="dev-link"
                onClick={async () => {
                  await setVoice({ elevenLabsKey: "" });
                  setKeyOpen(false);
                }}
              >
                Remove key
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              class="mesh-btn mesh-btn-primary"
              disabled={busy || !key.trim()}
              onClick={async () => {
                setBusy(true);
                const ok = await setVoice({ elevenLabsKey: key.trim() });
                setBusy(false);
                if (ok) {
                  setKey("");
                  setKeyOpen(false);
                }
              }}
            >
              Save key
            </button>
          </div>
        </div>
      )}
    </SettingRow>
  );
}
