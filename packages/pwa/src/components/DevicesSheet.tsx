import { useEffect, useState } from "preact/hooks";
import { AppIconPicker } from "./AppIconPicker.tsx";
import { checkEndpointName, endpointKey } from "../lib/endpoints.ts";
import { formatRelativeTime } from "../lib/format.ts";
import type { PeerInfo } from "../lib/protocol.ts";
import {
  addOpenAICompatEndpoint,
  daemonIdentity,
  daemonSettings,
  devicesSheetOpen,
  discoverPeers,
  hostName,
  installOrUpgradePeer,
  installProgressByTarget,
  linkPeer,
  meshNotImplemented,
  pairedDevices,
  peers,
  peersLoading,
  removeOpenAICompatEndpoint,
  renameOpenAICompatEndpoint,
  registerMagicImagesKey,
  revokePairedDevice,
  setAvailableToDevices,
  setMagicImages,
  setMemory,
  setWebSearch,
  unlinkPeer,
  devicesFocus,
} from "../state/store.ts";
import { Icon, osIconName } from "./Icon.tsx";
import { useEscape } from "./useDismiss.ts";

/** Verbatim warning shown before linking any device. */
export const PAIRING_WARNING_TEXT =
  "Never pair untrusted devices! They can edit session file, and ask your agents to do anything.";

const INSTALL_STEPS: ReadonlyArray<[string, string]> = [
  ["connect", "SSH connect"],
  ["detect", "Detect OS"],
  ["build", "Prepare binary"],
  ["upload", "Upload"],
  ["configure", "Configure"],
  ["autostart", "Autostart"],
  ["start", "Start daemon"],
  ["serve", "Tailscale serve"],
  ["link", "Link peer"],
  ["done", "Ready"],
];

function osName(os?: string): string | null {
  switch (os?.toLowerCase()) {
    case "win32":
    case "windows":
      return "Windows";
    case "darwin":
    case "macos":
      return "macOS";
    case "linux":
      return "Linux";
    case "android":
      return "Android";
    case "ios":
      return "iOS";
    default:
      return null;
  }
}

function peerHealthClass(peer: PeerInfo): "green" | "amber" | "red" {
  if (peer.state === "linked") {
    return (peer.rttMs ?? 0) > 120 ? "amber" : "green";
  }
  if (peer.state === "offline") return "red";
  return "amber";
}

function installTargetFor(peer: PeerInfo): string {
  return peer.ssh?.alias || peer.ssh?.host || peer.deviceId;
}

function MeshConstellation({ localName, localOs, peerList }: {
  localName: string;
  localOs?: string;
  peerList: PeerInfo[];
}) {
  const shown = peerList.slice(0, 6);
  const w = 420;
  const h = 152;
  const cx = w / 2;
  const cy = h / 2;
  const rx = 148;
  const ry = 52;

  // Only devices in the mesh (linked, or linked and now offline) get a line;
  // the rest of the tailnet sits on the orbit unconnected.
  const nodes = shown.map((peer, i) => {
    const angle = -Math.PI / 2 + (i / Math.max(shown.length, 1)) * Math.PI * 2 + (shown.length === 2 ? 0.45 : 0.25);
    return {
      peer,
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
      health: peerHealthClass(peer),
      durSec: peer.rttMs != null ? Math.max(0.7, Math.min(2.8, (peer.rttMs * 22) / 1000)) : 1.8,
    };
  });

  return (
    <div class="mesh-constellation" aria-label="Device mesh constellation">
      <svg class="mesh-constellation-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="xMidYMid meet">
        <ellipse cx={cx} cy={cy} rx={rx} ry={ry} class="mesh-orbit" />
        {nodes.map(({ peer, x, y, health, durSec }) => {
          const isLinked = peer.state === "linked";
          if (!isLinked && peer.state !== "offline") return null;
          return (
            <g key={peer.deviceId}>
              <line
                x1={cx}
                y1={cy}
                x2={x}
                y2={y}
                class={isLinked ? `mesh-link mesh-link-${health}` : "mesh-link mesh-link-offline"}
              />
              {/* Traffic runs along a live link, faster the lower its round trip. */}
              {isLinked && (
                <line
                  x1={cx}
                  y1={cy}
                  x2={x}
                  y2={y}
                  class={`mesh-link-pulse mesh-link-${health}`}
                  style={{ animationDuration: `${durSec.toFixed(2)}s` }}
                />
              )}
            </g>
          );
        })}
      </svg>

      {nodes.map(({ peer, x, y, health }) => (
        <div
          key={peer.deviceId}
          class={`mesh-node ${peer.state === "linked" ? "mesh-node-linked" : ""} ${peer.state === "offline" ? "mesh-node-offline" : ""}`}
          style={{ left: `${(x / w) * 100}%`, top: `${(y / h) * 100}%` }}
        >
          <Icon name={osIconName(peer.os)} class={`mesh-node-os mesh-health-${peer.state === "linked" ? health : "muted"}`} />
          <span class="mesh-node-name">{peer.name}</span>
          {peer.rttMs != null && <span class="mesh-node-rtt">{Math.round(peer.rttMs)}ms</span>}
        </div>
      ))}

      <div class="mesh-node mesh-node-self" style={{ left: "50%", top: "50%" }}>
        <Icon name={osIconName(localOs)} class="mesh-node-os mesh-health-leaf" />
        <span class="mesh-node-name">{localName}</span>
      </div>
    </div>
  );
}

export function DevicesSheet() {
  const open = devicesSheetOpen.value;
  const close = () => {
    devicesSheetOpen.value = false;
  };
  useEscape(open, close);

  const [linkingPeerId, setLinkingPeerId] = useState<string | null>(null);
  const [linkCode, setLinkCode] = useState("");
  const [installSandbox, setInstallSandbox] = useState(false);
  const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
  const settings = daemonSettings.value;
  const [searxngDraft, setSearxngDraft] = useState(settings.webSearch?.searxngUrl ?? "");
  useEffect(() => {
    setSearxngDraft(settings.webSearch?.searxngUrl ?? "");
  }, [settings.webSearch?.searxngUrl]);
  const [magicMode, setMagicMode] = useState<"none" | "enter" | "register">("none");
  const [magicClientId, setMagicClientId] = useState("");
  const [magicClientSecret, setMagicClientSecret] = useState("");
  const [magicRegName, setMagicRegName] = useState(() => `teacode-${Math.random().toString(36).slice(2, 8)}`);
  const [magicRegEmail, setMagicRegEmail] = useState("");
  const [magicRegStatus, setMagicRegStatus] = useState<string | null>(null);
  const [magicBusy, setMagicBusy] = useState(false);
  const [addingEndpoint, setAddingEndpoint] = useState(false);
  const [epName, setEpName] = useState("");
  const [epUrl, setEpUrl] = useState("");
  const [epKey, setEpKey] = useState("");
  const [epError, setEpError] = useState<string | null>(null);
  /** The endpoint being renamed (by id), its name as typed, and what's wrong with it. */
  const [renamingEp, setRenamingEp] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);

  // Opened from a device pill: that device's card, marked and in view.
  const focus = devicesFocus.value;
  useEffect(() => {
    if (!open || !focus) return;
    const el = document.querySelector<HTMLElement>(`.mesh-card[data-device-id="${CSS.escape(focus)}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [open, focus, peers.value]);

  if (!open) return null;

  const localName = daemonIdentity.value?.deviceName || hostName.value || "This device";
  const localOs = daemonIdentity.value?.os;
  const allPeers = peers.value;
  const linked = allPeers.filter((p) => p.state === "linked");
  const tailnet = allPeers.filter((p) => p.state !== "linked");
  const paired = pairedDevices.value.filter((d) => d.kind !== "daemon");
  const progressMap = installProgressByTarget.value;

  const handleConfirmLink = async (peer: PeerInfo) => {
    if (!peer.sameUser && !linkCode.trim()) return;
    setLinkingPeerId(null);
    await linkPeer(peer, peer.sameUser ? undefined : linkCode);
    setLinkCode("");
  };

  const handleAddEndpoint = async () => {
    const checked = checkEndpointName(epName);
    const baseUrl = epUrl.trim();
    const apiKey = epKey.trim();
    if ("error" in checked) {
      setEpError(checked.error);
      return;
    }
    const { name } = checked;
    if (!/^https?:\/\//.test(baseUrl)) {
      setEpError("Enter a valid http:// or https:// URL.");
      return;
    }
    setEpError(null);
    await addOpenAICompatEndpoint({ name, baseUrl, ...(apiKey ? { apiKey } : {}) });
    setEpName("");
    setEpUrl("");
    setEpKey("");
    setAddingEndpoint(false);
  };

  const startRename = (id: string, name: string) => {
    setRenamingEp(id);
    setRenameValue(name);
    setRenameError(null);
  };

  const handleRename = async (id: string, current: string) => {
    const checked = checkEndpointName(renameValue);
    if ("error" in checked) {
      setRenameError(checked.error);
      return;
    }
    setRenamingEp(null);
    if (checked.name !== current) await renameOpenAICompatEndpoint(id, checked.name);
  };

  return (
    <div class="modal-backdrop" onClick={close}>
      <div class="modal-sheet mesh-sheet" role="dialog" aria-label="Devices" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title">Devices</h2>
          <button type="button" class="icon-btn" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        <div class="mesh-sheet-body">
          <MeshConstellation localName={localName} localOs={localOs} peerList={allPeers} />

          {/* This device */}
          <section class="mesh-section">
            <h3 class="mesh-section-label">This device</h3>
            <div class="mesh-card">
              <div class="mesh-row">
                <div class="mesh-avatar mesh-avatar-leaf">
                  <Icon name={osIconName(localOs)} class="icon-sm" />
                </div>
                <div class="mesh-row-copy">
                  <div class="mesh-row-title">{localName}</div>
                  <div class="mesh-row-sub">
                    {settings.availableToDevices ? "On your tailnet" : "This device only"}
                    {daemonIdentity.value?.version ? ` · teacode ${daemonIdentity.value.version}` : ""}
                  </div>
                </div>
                <label class="mesh-toggle-wrap">
                  <span class="mesh-toggle-label">Available to my devices</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.availableToDevices}
                    class={settings.availableToDevices ? "switch switch-on" : "switch"}
                    onClick={() => void setAvailableToDevices(!settings.availableToDevices)}
                  >
                    <span class="switch-knob" />
                  </button>
                </label>
              </div>
              <label class="mesh-setting-row" title="Agents remember your preferences and project facts across sessions">
                <span class="mesh-setting-label">Memory</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.memory === true}
                  aria-label="Memory"
                  class={settings.memory ? "switch switch-on" : "switch"}
                  onClick={() => void setMemory(!settings.memory)}
                >
                  <span class="switch-knob" />
                </button>
              </label>
              <div class="mesh-setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: "8px" }}>
                <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }} title="Agents can illustrate replies with openly licensed Openverse photos using ![caption](✨words)">
                  <span class="mesh-setting-label">Magic images</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.magicImages?.enabled === true}
                    aria-label="Magic images"
                    class={settings.magicImages?.enabled ? "switch switch-on" : "switch"}
                    onClick={() => void setMagicImages({ enabled: !settings.magicImages?.enabled })}
                  >
                    <span class="switch-knob" />
                  </button>
                </label>
                {settings.magicImages?.enabled && (
                  <>
                    <div class="mesh-row-sub">
                      {settings.magicImages.hasKey
                        ? settings.magicImages.verified
                          ? "Openverse key active."
                          : "Waiting for email confirmation — anonymous limit (10 searches/day) applies until confirmed."
                        : "No Openverse key yet (anonymous limit is 10 searches/day)."}
                    </div>
                    <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setMagicRegStatus(null);
                          setMagicMode(magicMode === "enter" ? "none" : "enter");
                        }}
                      >
                        {settings.magicImages.hasKey ? "Replace key" : "I have a key"}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setMagicRegStatus(null);
                          setMagicMode(magicMode === "register" ? "none" : "register");
                        }}
                      >
                        Get a key
                      </button>
                      {settings.magicImages.hasKey && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={() => void setMagicImages({ clearKey: true })}
                        >
                          Remove key
                        </button>
                      )}
                    </div>
                    {magicMode === "enter" && (
                      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                        <input
                          type="text"
                          aria-label="Openverse client ID"
                          placeholder="Client ID"
                          value={magicClientId}
                          onInput={(e) => setMagicClientId((e.currentTarget as HTMLInputElement).value)}
                        />
                        <input
                          type="password"
                          aria-label="Openverse client secret"
                          placeholder="Client secret"
                          value={magicClientSecret}
                          onInput={(e) => setMagicClientSecret((e.currentTarget as HTMLInputElement).value)}
                        />
                        <div style={{ display: "flex", gap: "6px" }}>
                          <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={magicBusy || !magicClientId.trim() || !magicClientSecret.trim()}
                            onClick={async () => {
                              setMagicBusy(true);
                              const ok = await setMagicImages({
                                clientId: magicClientId.trim(),
                                clientSecret: magicClientSecret.trim(),
                              });
                              setMagicBusy(false);
                              if (ok) {
                                setMagicClientId("");
                                setMagicClientSecret("");
                                setMagicMode("none");
                              }
                            }}
                          >
                            Save key
                          </button>
                          <button type="button" class="btn btn-sm" onClick={() => setMagicMode("none")}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                    {magicMode === "register" && (
                      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                        <input
                          type="text"
                          aria-label="Openverse app name"
                          placeholder="App name (unique on Openverse)"
                          value={magicRegName}
                          onInput={(e) => setMagicRegName((e.currentTarget as HTMLInputElement).value)}
                        />
                        <input
                          type="email"
                          aria-label="Email for Openverse verification"
                          placeholder="you@example.com"
                          value={magicRegEmail}
                          onInput={(e) => setMagicRegEmail((e.currentTarget as HTMLInputElement).value)}
                        />
                        <div style={{ display: "flex", gap: "6px" }}>
                          <button
                            type="button"
                            class="btn btn-sm btn-primary"
                            disabled={magicBusy || !magicRegName.trim() || !magicRegEmail.trim()}
                            onClick={async () => {
                              setMagicBusy(true);
                              setMagicRegStatus(null);
                              const res = await registerMagicImagesKey(magicRegName.trim(), magicRegEmail.trim());
                              setMagicBusy(false);
                              if (res.ok) {
                                setMagicRegEmail("");
                                setMagicMode("none");
                                setMagicRegStatus("Check your email and click the link from Openverse.");
                              } else {
                                setMagicRegStatus(res.error ?? "Registration failed.");
                              }
                            }}
                          >
                            Register
                          </button>
                          <button type="button" class="btn btn-sm" onClick={() => setMagicMode("none")}>
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                    {magicRegStatus && <div class="mesh-row-sub">{magicRegStatus}</div>}
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                      <span class="mesh-row-sub">Licence</span>
                      <select
                        aria-label="Magic images licence filter"
                        value={settings.magicImages.licence ?? "any"}
                        onChange={(e) => {
                          const licence = (e.currentTarget as HTMLSelectElement).value as "any" | "commercial" | "cc0";
                          void setMagicImages({ licence });
                        }}
                      >
                        <option value="any">Any open licence</option>
                        <option value="commercial">Commercial use OK</option>
                        <option value="cc0">No credit needed (CC0 / PD)</option>
                      </select>
                    </div>
                    <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }} title="Send mature=false to Openverse">
                      <span class="mesh-row-sub">Hide sensitive images</span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={settings.magicImages.hideSensitive !== false}
                        aria-label="Hide sensitive images"
                        class={settings.magicImages.hideSensitive !== false ? "switch switch-on" : "switch"}
                        onClick={() =>
                          void setMagicImages({ hideSensitive: !(settings.magicImages?.hideSensitive !== false) })
                        }
                      >
                        <span class="switch-knob" />
                      </button>
                    </label>
                  </>
                )}
              </div>
              <div class="mesh-setting-row" style={{ flexDirection: "column", alignItems: "stretch", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                  <span class="mesh-setting-label">Web search</span>
                  <select
                    aria-label="Web search backend"
                    value={settings.webSearch?.backend ?? "auto"}
                    onChange={(e) => {
                      const backend = (e.currentTarget as HTMLSelectElement).value as "auto" | "searxng" | "donsetch" | "none";
                      void setWebSearch({ ...settings.webSearch, backend });
                    }}
                  >
                    <option value="auto">Auto</option>
                    <option value="searxng">SearXNG</option>
                    <option value="donsetch">donsetch</option>
                    <option value="none">None</option>
                  </select>
                </div>
                {(settings.webSearch?.backend ?? "auto") !== "donsetch" && (settings.webSearch?.backend ?? "auto") !== "none" && (
                  <>
                    {linked.length > 0 && (
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                        <span class="mesh-row-sub">SearXNG source</span>
                        <select
                          aria-label="SearXNG source"
                          value={settings.webSearch?.peerId ?? ""}
                          onChange={(e) => {
                            const peerId = (e.currentTarget as HTMLSelectElement).value || undefined;
                            void setWebSearch({ ...settings.webSearch, peerId });
                          }}
                        >
                          <option value="">Local URL</option>
                          {linked.map((p) => (
                            <option key={p.deviceId} value={p.deviceId}>
                              Peer: {p.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    {!settings.webSearch?.peerId && (
                      <div style={{ display: "flex", gap: "6px" }}>
                        <input
                          type="url"
                          aria-label="SearXNG URL"
                          placeholder="http://127.0.0.1:8888"
                          value={searxngDraft}
                          onInput={(e) => setSearxngDraft((e.currentTarget as HTMLInputElement).value)}
                          onBlur={() => {
                            const next = searxngDraft.trim() || undefined;
                            if (next !== settings.webSearch?.searxngUrl) {
                              void setWebSearch({ ...settings.webSearch, searxngUrl: next });
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              const next = searxngDraft.trim() || undefined;
                              void setWebSearch({ ...settings.webSearch, searxngUrl: next });
                            }
                          }}
                          style={{ flex: 1, minWidth: 0 }}
                        />
                      </div>
                    )}
                    {settings.webSearch?.searxngUrl && !settings.webSearch?.peerId && (
                      <label class="mesh-setting-row" style={{ padding: 0, borderTop: "none" }} title="Allow linked mesh devices to search through this device's SearXNG">
                        <span class="mesh-row-sub">Share SearXNG with linked devices</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={settings.webSearch?.shareSearxng === true}
                          aria-label="Share SearXNG with linked devices"
                          class={settings.webSearch?.shareSearxng ? "switch switch-on" : "switch"}
                          onClick={() =>
                            void setWebSearch({
                              ...settings.webSearch,
                              shareSearxng: !settings.webSearch?.shareSearxng,
                            })
                          }
                        >
                          <span class="switch-knob" />
                        </button>
                      </label>
                    )}
                  </>
                )}
              </div>
            </div>
            <AppIconPicker />
          </section>

          {/* Linked devices */}
          <section class="mesh-section">
            <h3 class="mesh-section-label">Linked devices</h3>
            {linked.length === 0 && paired.length === 0 ? (
              <p class="mesh-empty">None yet.</p>
            ) : (
              <div class="mesh-list">
                {linked.map((peer) => {
                  const health = peerHealthClass(peer);
                  const confirming = confirmUnlinkId === peer.deviceId;
                  return (
                    <div
                      key={peer.deviceId}
                      class={`mesh-card ${focus === peer.deviceId ? "is-focused" : ""}`}
                      data-device-id={peer.deviceId}
                    >
                      <div class="mesh-row">
                        <div class={`mesh-avatar mesh-avatar-${health}`} title={osName(peer.os) ?? undefined}>
                          <Icon name={osIconName(peer.os)} class="icon-sm" />
                        </div>
                        <div class="mesh-row-copy">
                          <div class="mesh-row-title">{peer.name}</div>
                          <div class="mesh-row-sub">
                            {[
                              peer.rttMs != null ? `${Math.round(peer.rttMs)} ms` : "Connected",
                              peer.hostName,
                              peer.tailscale?.dnsName,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                        </div>
                        {confirming ? (
                          <div class="mesh-inline-actions">
                            <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => setConfirmUnlinkId(null)}>
                              Cancel
                            </button>
                            <button
                              type="button"
                              class="mesh-btn mesh-btn-danger"
                              onClick={() => {
                                setConfirmUnlinkId(null);
                                void unlinkPeer(peer.deviceId);
                              }}
                            >
                              Unlink
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            class="mesh-btn mesh-btn-quiet"
                            onClick={() => setConfirmUnlinkId(peer.deviceId)}
                          >
                            Unlink
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

                {paired.map((dev) => (
                  <div key={dev.id} class="mesh-card">
                    <div class="mesh-row">
                      <div class={`mesh-avatar ${dev.online ? "mesh-avatar-leaf" : ""}`}>
                        <Icon name={dev.kind === "phone" ? "device-mobile" : dev.kind === "browser" ? "globe" : "terminal"} class="icon-sm" />
                      </div>
                      <div class="mesh-row-copy">
                        <div class="mesh-row-title">{dev.name}</div>
                        <div class="mesh-row-sub">
                          {dev.online
                            ? "Online"
                            : dev.lastSeenAt
                              ? `Last seen ${formatRelativeTime(dev.lastSeenAt)}`
                              : "Paired client"}
                        </div>
                      </div>
                      <button
                        type="button"
                        class="mesh-btn mesh-btn-quiet"
                        onClick={() => void revokePairedDevice(dev.id)}
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* On your tailnet */}
          <section class="mesh-section">
            <div class="mesh-section-header">
              <h3 class="mesh-section-label">On your tailnet</h3>
              {!meshNotImplemented.value && (
                <button
                  type="button"
                  class="mesh-btn mesh-btn-quiet"
                  disabled={peersLoading.value}
                  onClick={() => void discoverPeers()}
                >
                  {peersLoading.value ? "Scanning…" : "Scan"}
                </button>
              )}
            </div>

            {meshNotImplemented.value ? (
              <div class="mesh-card mesh-empty-card">
                This daemon can't look for devices yet.
              </div>
            ) : tailnet.length === 0 ? (
              <p class="mesh-empty">
                {peersLoading.value ? "Scanning…" : "Nothing else on your tailnet."}
              </p>
            ) : (
              <div class="mesh-list">
                {tailnet.map((peer) => {
                  const isLinking = linkingPeerId === peer.deviceId;
                  const target = installTargetFor(peer);
                  const steps = progressMap[target] ?? [];
                  const badge =
                    peer.state === "linkable"
                      ? { label: "Linkable", cls: "mesh-pill-leaf" }
                      : peer.state === "installable"
                        ? { label: "SSH ready", cls: "mesh-pill-blue" }
                        : peer.state === "incompatible"
                          ? { label: "Outdated", cls: "mesh-pill-amber" }
                          : { label: "Offline", cls: "" };

                  return (
                    <div
                      key={peer.deviceId}
                      class={`mesh-card ${peer.state === "offline" ? "mesh-card-offline" : ""} ${focus === peer.deviceId ? "is-focused" : ""}`}
                      data-device-id={peer.deviceId}
                    >
                      <div class="mesh-row">
                        <div class="mesh-avatar" title={osName(peer.os) ?? undefined}>
                          <Icon name={osIconName(peer.os)} class="icon-sm" />
                        </div>
                        <div class="mesh-row-copy">
                          <div class="mesh-row-title-line">
                            <span class="mesh-row-title">{peer.name}</span>
                            <span class={`mesh-pill ${badge.cls}`}>{badge.label}</span>
                          </div>
                          <div class="mesh-row-sub">
                            {/* The host name it reports ("XRSimPC") after what it's called here ("coi-sim"). */}
                            {[
                              peer.hostName,
                              peer.state === "offline"
                                ? peer.lastSeen
                                  ? `Last seen ${formatRelativeTime(peer.lastSeen)}`
                                  : "Unreachable"
                                : peer.state === "installable"
                                  ? `ssh ${peer.ssh?.host ?? peer.name}`
                                  : peer.state === "incompatible" && peer.teacode
                                    ? `teacode ${peer.teacode.version}`
                                    : peer.tailscale?.dnsName ?? (peer.sameUser ? "Same Tailscale user" : "Needs a pairing code"),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                        </div>

                        {!isLinking && peer.state === "linkable" && (
                          <button
                            type="button"
                            class="mesh-btn mesh-btn-primary"
                            onClick={() => {
                              setLinkingPeerId(peer.deviceId);
                              setLinkCode("");
                            }}
                          >
                            Link
                          </button>
                        )}
                        {!isLinking && peer.state === "installable" && peer.ssh?.installable && (
                          <button
                            type="button"
                            class="mesh-btn mesh-btn-primary"
                            onClick={() => void installOrUpgradePeer(peer, false, installSandbox)}
                          >
                            Install
                          </button>
                        )}
                        {!isLinking && peer.state === "incompatible" && peer.ssh?.installable && (
                          <button
                            type="button"
                            class="mesh-btn mesh-btn-secondary"
                            onClick={() => void installOrUpgradePeer(peer, true, installSandbox)}
                          >
                            Upgrade
                          </button>
                        )}
                      </div>

                      {!isLinking &&
                        (peer.state === "installable" || peer.state === "incompatible") &&
                        peer.ssh?.installable && (
                          <label class="mesh-sandbox-opt">
                            <input
                              type="checkbox"
                              checked={installSandbox}
                              onChange={(e) => setInstallSandbox((e.target as HTMLInputElement).checked)}
                            />
                            <span>
                              Sandbox for Discord friends
                              <span class="mesh-row-sub">
                                adds a hidden srt-sandbox user on that PC so friends' Discord sessions run sandboxed
                              </span>
                            </span>
                          </label>
                        )}

                      {isLinking && (
                        <div class="mesh-warning-box">
                          <div class="mesh-warning-row">
                            <Icon name="warning" class="icon-sm mesh-warning-icon" />
                            <p class="mesh-warning-text">{PAIRING_WARNING_TEXT}</p>
                          </div>
                          {!peer.sameUser && (
                            <input
                              type="text"
                              class="mesh-input"
                              placeholder="Pairing code (XXXX-XXXX)"
                              value={linkCode}
                              onInput={(e) => setLinkCode((e.target as HTMLInputElement).value)}
                            />
                          )}
                          <div class="mesh-inline-actions mesh-actions-end">
                            <button
                              type="button"
                              class="mesh-btn mesh-btn-quiet"
                              onClick={() => setLinkingPeerId(null)}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              class="mesh-btn mesh-btn-primary"
                              disabled={!peer.sameUser && !linkCode.trim()}
                              onClick={() => void handleConfirmLink(peer)}
                            >
                              {peer.sameUser ? "Link device" : "Link with code"}
                            </button>
                          </div>
                        </div>
                      )}

                      {steps.length > 0 && (
                        <div class="mesh-timeline">
                          {INSTALL_STEPS.map(([key, label]) => {
                            const hit = steps.find((s) => s.step === key);
                            if (!hit) return null;
                            return (
                              <div key={key} class="mesh-timeline-step">
                                <span class={`mesh-step-dot mesh-step-${hit.status}`} />
                                <span class="mesh-step-label">{label}</span>
                                {hit.message && <span class="mesh-step-msg">{hit.message}</span>}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Local model servers */}
          <section class="mesh-section">
            <div class="mesh-section-header">
              <h3 class="mesh-section-label">Local model servers</h3>
              <button
                type="button"
                class="mesh-btn mesh-btn-quiet"
                onClick={() => {
                  setAddingEndpoint(!addingEndpoint);
                  setEpError(null);
                }}
              >
                {addingEndpoint ? "Cancel" : "Add"}
              </button>
            </div>

            {addingEndpoint && (
              <div class="mesh-card mesh-form">
                <input
                  type="text"
                  class="mesh-input"
                  placeholder="Name (e.g. GPU box)"
                  value={epName}
                  onInput={(e) => setEpName((e.target as HTMLInputElement).value)}
                />
                <input
                  type="url"
                  class="mesh-input"
                  placeholder="Base URL (http://127.0.0.1:8000/v1)"
                  value={epUrl}
                  onInput={(e) => setEpUrl((e.target as HTMLInputElement).value)}
                />
                <input
                  type="password"
                  class="mesh-input"
                  placeholder="API key (optional)"
                  value={epKey}
                  onInput={(e) => setEpKey((e.target as HTMLInputElement).value)}
                />
                {epError && <p class="mesh-error-text">{epError}</p>}
                <div class="mesh-inline-actions mesh-actions-end">
                  <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => setAddingEndpoint(false)}>
                    Cancel
                  </button>
                  <button type="button" class="mesh-btn mesh-btn-primary" onClick={() => void handleAddEndpoint()}>
                    Add server
                  </button>
                </div>
              </div>
            )}

            {settings.endpoints.length === 0 && !addingEndpoint ? (
              <p class="mesh-empty">Add a vLLM, Ollama, LM Studio, or OpenAI-compatible URL.</p>
            ) : (
              <div class="mesh-list">
                {settings.endpoints.map((ep) => {
                  const id = endpointKey(ep);
                  if (renamingEp === id) {
                    return (
                      <div key={id || ep.name} class="mesh-card mesh-form">
                        <input
                          type="text"
                          class="mesh-input"
                          aria-label={`New name for ${ep.name}`}
                          maxLength={40}
                          value={renameValue}
                          ref={(el) => el?.focus()}
                          onInput={(e) => setRenameValue((e.target as HTMLInputElement).value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void handleRename(id, ep.name);
                          }}
                        />
                        <div class="mesh-row-sub mesh-mono">{ep.baseUrl}</div>
                        {renameError && <p class="mesh-error-text">{renameError}</p>}
                        <div class="mesh-inline-actions mesh-actions-end">
                          <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => setRenamingEp(null)}>
                            Cancel
                          </button>
                          <button type="button" class="mesh-btn mesh-btn-primary" onClick={() => void handleRename(id, ep.name)}>
                            Rename
                          </button>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div key={id || ep.name} class="mesh-card">
                      <div class="mesh-row">
                        <Icon name="sparkle" class="icon-sm mesh-ep-icon" />
                        <div class="mesh-row-copy">
                          <div class="mesh-row-title-line">
                            <span class="mesh-row-title">{ep.name}</span>
                            {ep.hasApiKey && <span class="mesh-pill mesh-pill-green">API key</span>}
                          </div>
                          <div class="mesh-row-sub mesh-mono">{ep.baseUrl}</div>
                        </div>
                        {id && (
                          <button
                            type="button"
                            class="icon-btn"
                            aria-label={`Rename ${ep.name}`}
                            title="Rename"
                            onClick={() => startRename(id, ep.name)}
                          >
                            <Icon name="pencil-simple" class="icon-xs" />
                          </button>
                        )}
                        <button
                          type="button"
                          class="icon-btn"
                          aria-label={`Remove ${ep.name}`}
                          onClick={() => void removeOpenAICompatEndpoint(id)}
                        >
                          <Icon name="trash" class="icon-xs" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
