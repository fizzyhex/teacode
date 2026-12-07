import { useState } from "preact/hooks";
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
  revokePairedDevice,
  setAvailableToDevices,
  unlinkPeer,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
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

function osGlyph(os?: string): string {
  switch (os?.toLowerCase()) {
    case "win32":
    case "windows":
      return "⊞";
    case "darwin":
    case "macos":
      return "⌘";
    case "linux":
      return "◈";
    default:
      return "○";
  }
}

function osShort(os?: string): string {
  switch (os?.toLowerCase()) {
    case "win32":
    case "windows":
      return "Win";
    case "darwin":
    case "macos":
      return "Mac";
    case "linux":
      return "Lin";
    default:
      return "OS";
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
          const lineClass = isLinked
            ? `mesh-link mesh-link-${health}`
            : peer.state === "offline"
              ? "mesh-link mesh-link-offline"
              : "mesh-link mesh-link-pending";
          return (
            <g key={peer.deviceId}>
              <line x1={cx} y1={cy} x2={x} y2={y} class={lineClass} />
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
          <span class={`health-dot health-dot-${health}`} />
          <span class="mesh-node-os" aria-hidden="true">{osGlyph(peer.os)}</span>
          <span class="mesh-node-name">{peer.name}</span>
          {peer.rttMs != null && <span class="mesh-node-rtt">{Math.round(peer.rttMs)}ms</span>}
        </div>
      ))}

      <div class="mesh-node mesh-node-self" style={{ left: "50%", top: "50%" }}>
        <span class="health-dot health-dot-leaf" />
        <span class="mesh-node-os" aria-hidden="true">{osGlyph(localOs)}</span>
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
  const [confirmUnlinkId, setConfirmUnlinkId] = useState<string | null>(null);
  const [addingEndpoint, setAddingEndpoint] = useState(false);
  const [epName, setEpName] = useState("");
  const [epUrl, setEpUrl] = useState("");
  const [epKey, setEpKey] = useState("");
  const [epError, setEpError] = useState<string | null>(null);

  if (!open) return null;

  const localName = daemonIdentity.value?.deviceName || hostName.value || "This device";
  const localOs = daemonIdentity.value?.os;
  const settings = daemonSettings.value;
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
    const name = epName.trim();
    const baseUrl = epUrl.trim();
    const apiKey = epKey.trim();
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(name)) {
      setEpError("Name may only use letters, digits, '.', '_' or '-'.");
      return;
    }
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

  return (
    <div class="modal-backdrop" onClick={close}>
      <div class="modal-sheet mesh-sheet" role="dialog" aria-label="Devices" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <div class="mesh-header-title">
            <Icon name="laptop" class="icon-sm mesh-header-icon" />
            <h2 class="modal-title">Devices</h2>
          </div>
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
                  <Icon name="laptop" class="icon-sm" />
                </div>
                <div class="mesh-row-copy">
                  <div class="mesh-row-title">{localName}</div>
                  <div class="mesh-row-sub">
                    {osShort(localOs)} · {settings.availableToDevices ? "Available on your tailnet" : "Local only"}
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
            </div>
          </section>

          {/* Linked devices */}
          <section class="mesh-section">
            <h3 class="mesh-section-label">Linked devices</h3>
            {linked.length === 0 && paired.length === 0 ? (
              <p class="mesh-empty">No linked or paired devices yet.</p>
            ) : (
              <div class="mesh-list">
                {linked.map((peer) => {
                  const health = peerHealthClass(peer);
                  const confirming = confirmUnlinkId === peer.deviceId;
                  return (
                    <div key={peer.deviceId} class="mesh-card">
                      <div class="mesh-row">
                        <div class={`mesh-avatar mesh-avatar-${health}`}>
                          <span aria-hidden="true">{osGlyph(peer.os)}</span>
                        </div>
                        <div class="mesh-row-copy">
                          <div class="mesh-row-title-line">
                            <span class={`health-dot health-dot-${health}`} />
                            <span class="mesh-row-title">{peer.name}</span>
                            <span class="mesh-pill">{osShort(peer.os)}</span>
                          </div>
                          <div class="mesh-row-sub mesh-mono">
                            {peer.rttMs != null ? `${Math.round(peer.rttMs)} ms` : "Connected"}
                            {peer.tailscale?.dnsName ? ` · ${peer.tailscale.dnsName}` : ""}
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
                Mesh peer discovery is not enabled on this daemon yet.
              </div>
            ) : tailnet.length === 0 ? (
              <p class="mesh-empty">
                {peersLoading.value ? "Scanning tailnet…" : "No other devices found on your tailnet."}
              </p>
            ) : (
              <div class="mesh-list">
                {tailnet.map((peer) => {
                  const health = peerHealthClass(peer);
                  const isLinking = linkingPeerId === peer.deviceId;
                  const target = installTargetFor(peer);
                  const steps = progressMap[target] ?? [];
                  const badge =
                    peer.state === "linkable"
                      ? { label: "Linkable", cls: "mesh-pill-leaf" }
                      : peer.state === "installable"
                        ? { label: "SSH ready", cls: "mesh-pill-blue" }
                        : peer.state === "incompatible"
                          ? { label: "Update needed", cls: "mesh-pill-amber" }
                          : { label: "Offline", cls: "" };

                  return (
                    <div key={peer.deviceId} class={`mesh-card ${peer.state === "offline" ? "mesh-card-offline" : ""}`}>
                      <div class="mesh-row">
                        <div class="mesh-avatar">
                          <span aria-hidden="true">{osGlyph(peer.os)}</span>
                        </div>
                        <div class="mesh-row-copy">
                          <div class="mesh-row-title-line">
                            <span class={`health-dot health-dot-${health}`} />
                            <span class="mesh-row-title">{peer.name}</span>
                            <span class={`mesh-pill ${badge.cls}`}>{badge.label}</span>
                          </div>
                          <div class="mesh-row-sub mesh-mono">
                            {peer.state === "offline"
                              ? peer.lastSeen
                                ? `Last seen ${formatRelativeTime(peer.lastSeen)}`
                                : "Unreachable"
                              : peer.state === "installable"
                                ? `ssh ${peer.ssh?.host ?? peer.name}`
                                : peer.state === "incompatible" && peer.teacode
                                  ? `teacode v${peer.teacode.version} (protocol ${peer.teacode.protocol})`
                                  : peer.tailscale?.dnsName ?? (peer.sameUser ? "Same Tailscale user" : "Requires pairing code")}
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
                            onClick={() => void installOrUpgradePeer(peer, false)}
                          >
                            Install over SSH
                          </button>
                        )}
                        {!isLinking && peer.state === "incompatible" && peer.ssh?.installable && (
                          <button
                            type="button"
                            class="mesh-btn mesh-btn-secondary"
                            onClick={() => void installOrUpgradePeer(peer, true)}
                          >
                            Upgrade
                          </button>
                        )}
                      </div>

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
                {addingEndpoint ? "Close" : "+ Add"}
              </button>
            </div>

            {addingEndpoint && (
              <div class="mesh-card mesh-form">
                <input
                  type="text"
                  class="mesh-input"
                  placeholder="Name (e.g. vllm-local)"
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
                {settings.endpoints.map((ep) => (
                  <div key={ep.name} class="mesh-card">
                    <div class="mesh-row">
                      <Icon name="sparkle" class="icon-sm mesh-ep-icon" />
                      <div class="mesh-row-copy">
                        <div class="mesh-row-title-line">
                          <span class="mesh-row-title">{ep.name}</span>
                          {ep.hasApiKey && <span class="mesh-pill mesh-pill-green">API key</span>}
                        </div>
                        <div class="mesh-row-sub mesh-mono">{ep.baseUrl}</div>
                      </div>
                      <button
                        type="button"
                        class="icon-btn"
                        aria-label={`Remove ${ep.name}`}
                        onClick={() => void removeOpenAICompatEndpoint(ep.name)}
                      >
                        <Icon name="trash" class="icon-xs" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
