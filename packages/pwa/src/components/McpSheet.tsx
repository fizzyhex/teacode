import { useState } from "preact/hooks";
import type { McpServerInfo, McpTransport } from "../lib/protocol.ts";
import {
  addMcpServer,
  daemonIdentity,
  loadMcpServers,
  mcpLoading,
  mcpNotImplemented,
  mcpServers,
  mcpSheetOpen,
  removeMcpServer,
  restartMcpServer,
  setMcpServerEnabled,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useEscape } from "./useDismiss.ts";

function serverKey(s: McpServerInfo): string {
  return `${s.device.id}:${s.id}`;
}

function sourcePillClass(source: string): string {
  switch (source) {
    case "teacode":
      return "mesh-pill-leaf";
    case "claude":
    case "claude-project":
      return "mesh-pill-amber";
    case "codex":
      return "mesh-pill-blue";
    case "project":
      return "mesh-pill-purple";
    default:
      return "";
  }
}

export function McpSheet() {
  const open = mcpSheetOpen.value;
  const close = () => {
    mcpSheetOpen.value = false;
  };
  useEscape(open, close);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [addOpen, setAddOpen] = useState(false);
  const [transport, setTransport] = useState<McpTransport>("stdio");
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [url, setUrl] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  if (!open) return null;

  const localId = daemonIdentity.value?.deviceId;
  const list = mcpServers.value;

  // Group by device, local first
  const groups: Array<{ deviceId: string; deviceName: string; isLocal: boolean; items: McpServerInfo[] }> = [];
  for (const srv of list) {
    const existing = groups.find((g) => g.deviceId === srv.device.id);
    if (existing) existing.items.push(srv);
    else {
      groups.push({
        deviceId: srv.device.id,
        deviceName: srv.device.name,
        isLocal: Boolean(localId && srv.device.id === localId),
        items: [srv],
      });
    }
  }
  groups.sort((a, b) => Number(b.isLocal) - Number(a.isLocal));

  const toggleExpand = (key: string) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleAdd = async () => {
    const cleanName = name.trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(cleanName)) {
      setFormError("Name may only use letters, digits, '.', '_' or '-'.");
      return;
    }
    if (transport === "stdio" && !command.trim()) {
      setFormError("Enter a command to run.");
      return;
    }
    if (transport !== "stdio" && !/^https?:\/\//.test(url.trim())) {
      setFormError("Enter a valid http:// or https:// URL.");
      return;
    }
    setFormError(null);
    const args = argsText.trim() ? argsText.trim().split(/\s+/) : undefined;
    await addMcpServer({
      name: cleanName,
      transport,
      ...(transport === "stdio" ? { command: command.trim(), args } : { url: url.trim() }),
    });
    setName("");
    setCommand("");
    setArgsText("");
    setUrl("");
    setAddOpen(false);
  };

  return (
    <div class="modal-backdrop" onClick={close}>
      <div class="modal-sheet mesh-sheet" role="dialog" aria-label="MCP servers" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title">MCP servers</h2>
          <div class="mesh-inline-actions">
            {!mcpNotImplemented.value && (
              <>
                <button
                  type="button"
                  class="mesh-btn mesh-btn-quiet"
                  onClick={() => {
                    setAddOpen(!addOpen);
                    setFormError(null);
                  }}
                >
                  {addOpen ? "Cancel" : "Add"}
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  aria-label="Refresh MCP servers"
                  onClick={() => void loadMcpServers(true)}
                >
                  <Icon name="arrow-clockwise" class="icon-sm" />
                </button>
              </>
            )}
            <button type="button" class="icon-btn" onClick={close} aria-label="Close">
              <Icon name="x" />
            </button>
          </div>
        </div>

        <div class="mesh-sheet-body">
          {addOpen && (
            <div class="mesh-card mesh-form">
              <div class="mesh-section-header">
                <span class="mesh-section-label">New local server</span>
                <div class="mesh-inline-actions">
                  <button
                    type="button"
                    class={transport === "stdio" ? "mesh-btn mesh-btn-primary" : "mesh-btn mesh-btn-quiet"}
                    onClick={() => setTransport("stdio")}
                  >
                    Command
                  </button>
                  <button
                    type="button"
                    class={transport !== "stdio" ? "mesh-btn mesh-btn-primary" : "mesh-btn mesh-btn-quiet"}
                    onClick={() => setTransport("http")}
                  >
                    URL
                  </button>
                </div>
              </div>
              <input
                type="text"
                class="mesh-input"
                placeholder="Server name (e.g. blender)"
                value={name}
                onInput={(e) => setName((e.target as HTMLInputElement).value)}
              />
              {transport === "stdio" ? (
                <>
                  <input
                    type="text"
                    class="mesh-input"
                    placeholder="Command (e.g. uvx)"
                    value={command}
                    onInput={(e) => setCommand((e.target as HTMLInputElement).value)}
                  />
                  <input
                    type="text"
                    class="mesh-input"
                    placeholder="Arguments (space-separated, optional)"
                    value={argsText}
                    onInput={(e) => setArgsText((e.target as HTMLInputElement).value)}
                  />
                </>
              ) : (
                <input
                  type="url"
                  class="mesh-input"
                  placeholder="Server URL (https://…)"
                  value={url}
                  onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
                />
              )}
              {formError && <p class="mesh-error-text">{formError}</p>}
              <div class="mesh-inline-actions mesh-actions-end">
                <button type="button" class="mesh-btn mesh-btn-primary" onClick={() => void handleAdd()}>
                  Add server
                </button>
              </div>
            </div>
          )}

          {mcpNotImplemented.value ? (
            <div class="mesh-card mesh-empty-card">
              <div class="mesh-row-title">MCP hub is not enabled on this daemon yet</div>
              <div class="mesh-row-sub">Update the daemon to manage MCP servers across your devices.</div>
            </div>
          ) : groups.length === 0 ? (
            <p class="mesh-empty">
              {mcpLoading.value ? "Loading MCP servers…" : "No MCP servers configured."}
            </p>
          ) : (
            groups.map((group) => {
              const enabledCount = group.items.filter((s) => s.enabled).length;
              return (
                <section key={group.deviceId} class="mesh-section">
                  <div class="mesh-section-header">
                    <h3 class="mesh-section-label mesh-section-label-icon mesh-section-label-device">
                      <Icon name={group.isLocal ? "laptop" : "link"} class="icon-xs" />
                      <span>{group.isLocal ? `${group.deviceName} · This device` : group.deviceName}</span>
                    </h3>
                    <span class="mesh-section-count">
                      {enabledCount}/{group.items.length}
                    </span>
                  </div>

                  <div class="mesh-list">
                    {group.items.map((srv) => {
                      const key = serverKey(srv);
                      const isExpanded = Boolean(expanded[key]);
                      const detail = srv.command
                        ? [srv.command, ...(srv.args ?? [])].join(" ")
                        : srv.url || srv.transport;
                      // A ready server needs no mark; only a state worth noticing gets one.
                      const state =
                        !srv.enabled || srv.status === "ready"
                          ? null
                          : srv.status === "connecting"
                            ? { label: "Starting", cls: "mesh-state-amber" }
                            : srv.status === "error"
                              ? { label: "Failed", cls: "mesh-state-red" }
                              : { label: "Stopped", cls: "" };

                      return (
                        <div key={key} class="mesh-card">
                          <div class="mesh-row">
                            <div class="mesh-row-copy">
                              <div class="mesh-row-title-line">
                                <span class={srv.enabled ? "mesh-row-title" : "mesh-row-title mesh-row-muted"}>
                                  {srv.name}
                                </span>
                                <span class={`mesh-pill ${sourcePillClass(srv.source)}`}>{srv.source}</span>
                                {state && <span class={`mesh-state ${state.cls}`}>{state.label}</span>}
                              </div>
                              <div class="mesh-row-sub mesh-mono">{detail}</div>
                            </div>

                            <div class="mesh-inline-actions">
                              {srv.tools.length > 0 && (
                                <button
                                  type="button"
                                  class="mesh-tools-chip"
                                  aria-expanded={isExpanded}
                                  onClick={() => toggleExpand(key)}
                                >
                                  <span>{srv.tools.length} {srv.tools.length === 1 ? "tool" : "tools"}</span>
                                  <Icon name={isExpanded ? "caret-up" : "caret-down"} class="icon-xs" />
                                </button>
                              )}
                              <button
                                type="button"
                                class="icon-btn"
                                aria-label={`Restart ${srv.name}`}
                                onClick={() => void restartMcpServer(srv.id, srv.device.id)}
                              >
                                <Icon name="arrow-clockwise" class="icon-xs" />
                              </button>
                              {srv.source === "teacode" && group.isLocal && (
                                <button
                                  type="button"
                                  class="icon-btn"
                                  aria-label={`Remove ${srv.name}`}
                                  onClick={() => void removeMcpServer(srv.id)}
                                >
                                  <Icon name="trash" class="icon-xs" />
                                </button>
                              )}
                              <button
                                type="button"
                                role="switch"
                                aria-checked={srv.enabled}
                                aria-label={srv.enabled ? `Disable ${srv.name}` : `Enable ${srv.name}`}
                                class={srv.enabled ? "switch switch-on" : "switch"}
                                onClick={() => void setMcpServerEnabled(srv.id, srv.device.id, !srv.enabled)}
                              >
                                <span class="switch-knob" />
                              </button>
                            </div>
                          </div>

                          {srv.error && <div class="mesh-srv-error">{srv.error}</div>}

                          {isExpanded && srv.tools.length > 0 && (
                            <div class="mesh-tools-list">
                              {srv.tools.map((t) => (
                                <div key={t.name} class="mesh-tool-item">
                                  <span class="mesh-tool-name">{t.name}</span>
                                  {t.description && <span class="mesh-tool-desc">{t.description}</span>}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
