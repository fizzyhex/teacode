import { useEffect, useState } from "preact/hooks";
import { AppIconPicker } from "./AppIconPicker.tsx";
import { SchemePicker } from "./SchemePicker.tsx";
import { AvailabilityRow, DeviceSettingsGroups } from "./DeviceSettings.tsx";
import { MeshConstellation } from "./MeshConstellation.tsx";
import { pillTarget } from "../lib/device-settings.ts";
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
  remoteSettings,
  removeOpenAICompatEndpoint,
  renameOpenAICompatEndpoint,
  revokePairedDevice,
  selectDevicesTarget,
  devicesSelected,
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
  const self = { id: daemonIdentity.value?.deviceId ?? "self", name: localName, os: localOs };
  // The device being configured; a linked one only while it's linked and online.
  const selectedPeer = allPeers.find((p) => p.deviceId === devicesSelected.value && p.state === "linked") ?? null;
  const remote = selectedPeer && remoteSettings.value?.deviceId === selectedPeer.deviceId ? remoteSettings.value : null;
  // Opened from a device's pill: that device in the centre (configured too when it can be: see openDevicesSheet).
  const centred = selectedPeer?.deviceId ?? pillTarget(allPeers, focus, self.id).centre;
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
          <MeshConstellation
            self={self}
            peerList={allPeers}
            selected={centred}
            onSelect={(id) => {
              devicesFocus.value = null;
              void selectDevicesTarget(id);
            }}
          />
          {linked.length > 0 && (
            <p class="dev-mesh-caption">
              {selectedPeer ? `Configuring ${selectedPeer.name} over the mesh.` : "Tap a linked device to configure it from here."}
            </p>
          )}

          {/* The device being configured: this one, or a linked one over the mesh. */}
          <div class={`mesh-card dev-group dev-target ${selectedPeer ? "dev-target-remote" : ""}`}>
            <div class="mesh-row">
              <div class={`mesh-avatar ${selectedPeer ? "mesh-avatar-green" : "mesh-avatar-leaf"}`}>
                <Icon name={osIconName(selectedPeer ? selectedPeer.os : localOs)} class="icon-sm" />
              </div>
              <div class="mesh-row-copy">
                <div class="mesh-row-title-line">
                  <span class="mesh-row-title">{selectedPeer ? selectedPeer.name : localName}</span>
                  {selectedPeer && <span class="mesh-pill mesh-pill-green">Over the mesh</span>}
                </div>
                <div class="mesh-row-sub">
                  {selectedPeer
                    ? [
                        selectedPeer.rttMs != null ? `Linked · ${Math.round(selectedPeer.rttMs)} ms` : "Linked",
                        selectedPeer.teacode?.version ? `teacode ${selectedPeer.teacode.version}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : `This device${daemonIdentity.value?.version ? ` · teacode ${daemonIdentity.value.version}` : ""}`}
                </div>
              </div>
              {selectedPeer ? (
                <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => void selectDevicesTarget(null)}>
                  Back to {localName}
                </button>
              ) : null}
            </div>
            {(!selectedPeer || remote?.settings) && (
              <AvailabilityRow
                settings={selectedPeer ? remote!.settings! : settings}
                {...(selectedPeer ? { remote: { name: selectedPeer.name } } : {})}
              />
            )}
          </div>

          {!selectedPeer ? (
            <>
              <DeviceSettingsGroups settings={settings} self={self} peers={allPeers} />
              <section class="mesh-section">
                <h3 class="mesh-section-label">Appearance</h3>
                <SchemePicker />
                <AppIconPicker />
              </section>
            </>
          ) : remote?.settings ? (
            <>
              <DeviceSettingsGroups
                settings={remote.settings}
                self={self}
                peers={allPeers}
                remote={{ id: selectedPeer.deviceId, name: selectedPeer.name }}
              />
              <section class="mesh-section">
                <h3 class="mesh-section-label">Local model servers</h3>
                {remote.settings.endpoints.length === 0 ? (
                  <p class="mesh-empty">None on {selectedPeer.name}.</p>
                ) : (
                  <div class="mesh-list">
                    {remote.settings.endpoints.map((ep) => (
                      <div key={ep.id || ep.name} class="mesh-card">
                        <div class="mesh-row">
                          <Icon name="sparkle" class="icon-sm mesh-ep-icon" />
                          <div class="mesh-row-copy">
                            <div class="mesh-row-title-line">
                              <span class="mesh-row-title">{ep.name}</span>
                              {ep.hasApiKey && <span class="mesh-pill mesh-pill-green">API key</span>}
                            </div>
                            <div class="mesh-row-sub mesh-mono">{ep.baseUrl}</div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
              <p class="dev-footnote">
                Keys, model servers, the app icon and Discord stay with {selectedPeer.name}: change them there.
              </p>
            </>
          ) : remote?.status === "error" ? (
            <div class="mesh-card mesh-card-error dev-remote-state">
              <span class="mesh-row-sub">{remote.error}</span>
              <button type="button" class="mesh-btn mesh-btn-quiet" onClick={() => void selectDevicesTarget(selectedPeer.deviceId)}>
                Retry
              </button>
            </div>
          ) : (
            <p class="mesh-empty">Asking {selectedPeer.name}…</p>
          )}

          {!selectedPeer && (
            <>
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}
