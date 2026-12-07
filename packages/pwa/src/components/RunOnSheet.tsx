import { useEffect, useState } from "preact/hooks";
import {
  createSession,
  daemonIdentity,
  hostName,
  linkedPeers,
  runOnPreselectDevice,
  runOnSheetOpen,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useEscape } from "./useDismiss.ts";

export function RunOnSheet() {
  const open = runOnSheetOpen.value;
  const close = () => {
    runOnSheetOpen.value = false;
  };
  useEscape(open, close);

  const [selectedDevice, setSelectedDevice] = useState<string | null>(null);
  const [cwd, setCwd] = useState("");

  useEffect(() => {
    if (open) {
      setSelectedDevice(runOnPreselectDevice.value);
      setCwd("");
    }
  }, [open]);

  if (!open) return null;

  const localName = daemonIdentity.value?.deviceName || hostName.value || "This device";
  const peerList = linkedPeers.value;
  const targetName = selectedDevice
    ? peerList.find((p) => p.deviceId === selectedDevice)?.name ?? selectedDevice
    : localName;

  const handleStart = async () => {
    close();
    await createSession({
      ...(selectedDevice ? { device: selectedDevice } : {}),
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
    });
  };

  return (
    <div class="modal-backdrop" onClick={close}>
      <div class="modal-sheet mesh-sheet" role="dialog" aria-label="New session" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <div class="mesh-header-title">
            <Icon name="plus" class="icon-sm mesh-header-icon" />
            <h2 class="modal-title">New session</h2>
          </div>
          <button type="button" class="icon-btn" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        <div class="mesh-sheet-body">
          <section class="mesh-section">
            <h3 class="mesh-section-label">Run on</h3>
            <div class="mesh-list">
              <button
                type="button"
                class={`mesh-card mesh-choice ${selectedDevice === null ? "mesh-choice-active" : ""}`}
                onClick={() => setSelectedDevice(null)}
              >
                <Icon name="laptop" class="icon-sm" />
                <div class="mesh-row-copy">
                  <div class="mesh-row-title">{localName}</div>
                  <div class="mesh-row-sub">This device</div>
                </div>
                {selectedDevice === null && <Icon name="check" class="icon-sm mesh-header-icon" />}
              </button>

              {peerList.map((peer) => {
                const active = selectedDevice === peer.deviceId;
                return (
                  <button
                    key={peer.deviceId}
                    type="button"
                    class={`mesh-card mesh-choice ${active ? "mesh-choice-active" : ""}`}
                    onClick={() => setSelectedDevice(peer.deviceId)}
                  >
                    <Icon name="link" class="icon-sm" />
                    <div class="mesh-row-copy">
                      <div class="mesh-row-title">{peer.name}</div>
                      <div class="mesh-row-sub">
                        {peer.rttMs != null ? `${Math.round(peer.rttMs)} ms` : "Linked"}
                      </div>
                    </div>
                    {active && <Icon name="check" class="icon-sm mesh-header-icon" />}
                  </button>
                );
              })}
            </div>
          </section>

          <section class="mesh-section">
            <h3 class="mesh-section-label">Working folder</h3>
            <input
              type="text"
              class="mesh-input"
              placeholder="Optional path (e.g. ~/projects/app)"
              value={cwd}
              onInput={(e) => setCwd((e.target as HTMLInputElement).value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleStart();
              }}
            />
          </section>

          <div class="mesh-inline-actions mesh-actions-end">
            <button type="button" class="mesh-btn mesh-btn-quiet" onClick={close}>
              Cancel
            </button>
            <button type="button" class="mesh-btn mesh-btn-primary" onClick={() => void handleStart()}>
              Start on {targetName}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
