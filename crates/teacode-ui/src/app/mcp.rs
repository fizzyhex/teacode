//! `/mcp` sheet: manage MCP servers across this device and linked peers,
//! toggle them on/off, inspect tools, restart, or add new local servers.

use std::collections::HashSet;

use super::*;
use crate::protocol::{DeviceRef, McpServerInfo, McpServerStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum McpAddTransport {
    #[default]
    Stdio,
    Http,
}

impl McpAddTransport {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
        }
    }
}

pub(super) struct McpUiState {
    pub open: bool,
    pub opened_at: Instant,
    pub servers: Vec<McpServerInfo>,
    pub loading: bool,
    pub not_implemented: bool,
    pub expanded_keys: HashSet<String>,
    pub add_open: bool,
    pub add_transport: McpAddTransport,
    pub name_input: Entity<TextInput>,
    pub command_input: Entity<TextInput>,
    pub args_input: Entity<TextInput>,
    pub url_input: Entity<TextInput>,
    pub add_error: Option<String>,
}

impl McpUiState {
    pub fn new(
        name_input: Entity<TextInput>,
        command_input: Entity<TextInput>,
        args_input: Entity<TextInput>,
        url_input: Entity<TextInput>,
    ) -> Self {
        Self {
            open: false,
            opened_at: Instant::now(),
            servers: Vec::new(),
            loading: false,
            not_implemented: false,
            expanded_keys: HashSet::new(),
            add_open: false,
            add_transport: McpAddTransport::Stdio,
            name_input,
            command_input,
            args_input,
            url_input,
            add_error: None,
        }
    }
}

#[derive(Clone)]
pub(super) struct McpSheetSnapshot {
    pub servers: Vec<McpServerInfo>,
    pub loading: bool,
    pub not_implemented: bool,
    pub expanded_keys: HashSet<String>,
    pub add_open: bool,
    pub add_transport: McpAddTransport,
    pub add_error: Option<String>,
}

fn server_key(s: &McpServerInfo) -> String {
    format!("{}:{}", s.device.id, s.id)
}

fn status_color(status: McpServerStatus) -> Rgba {
    match status {
        McpServerStatus::Ready => colors::ACCENT_GREEN(),
        McpServerStatus::Connecting => colors::ACCENT_AMBER(),
        McpServerStatus::Error => colors::ACCENT_RED(),
        McpServerStatus::Idle | McpServerStatus::Disabled | McpServerStatus::Unknown => {
            colors::TEXT_MUTED()
        }
    }
}

fn source_color(source: &str) -> Rgba {
    match source {
        "teacode" => colors::ACCENT_LEAF(),
        "claude" | "claude-project" => colors::ACCENT_AMBER(),
        "codex" => colors::ACCENT_BLUE(),
        "project" => colors::ACCENT_PURPLE(),
        _ => colors::TEXT_SECONDARY(),
    }
}

fn is_not_implemented(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("not implemented") || lower.contains("-32010")
}

impl TeaCodeApp {
    pub(super) fn open_mcp_sheet(&mut self, cx: &mut Context<Self>) {
        if !self.is_owner() {
            return;
        }
        self.context_menu = None;
        self.picker = None;
        self.macro_picker = None;
        self.cwd_picker = None;
        self.git_picker = None;
        self.remote_ui.open = false;
        self.devices_ui.open = false;
        self.run_on_ui.open = false;
        self.mcp_ui.open = true;
        self.mcp_ui.opened_at = Instant::now();
        self.mcp_ui.add_error = None;
        if mesh_demo::is_demo_mesh() {
            if self.mcp_ui.servers.is_empty() {
                let local_name = self.local_device_name();
                self.mcp_ui.servers = mesh_demo::demo_mcp_servers(&local_name);
            }
            self.mcp_ui.loading = false;
            self.mcp_ui.not_implemented = false;
        } else {
            self.mcp_ui.loading = true;
            self.mcp_ui.not_implemented = false;
            self.client.call("mcp.list", "mcp.list", json!({ "includePeers": true }));
        }
        cx.notify();
    }

    pub(super) fn close_mcp_sheet(&mut self, cx: &mut Context<Self>) {
        self.mcp_ui.open = false;
        self.mcp_ui.add_open = false;
        self.mcp_ui.add_error = None;
        cx.notify();
    }

    pub(super) fn refresh_mcp_servers(&mut self, refresh: bool, cx: &mut Context<Self>) {
        if mesh_demo::is_demo_mesh() {
            let local_name = self.local_device_name();
            if self.mcp_ui.servers.is_empty() {
                self.mcp_ui.servers = mesh_demo::demo_mcp_servers(&local_name);
            }
            self.mcp_ui.loading = false;
            cx.notify();
            return;
        }
        self.mcp_ui.loading = true;
        self.client.call(
            "mcp.list",
            "mcp.list",
            json!({ "includePeers": true, "refresh": refresh }),
        );
        cx.notify();
    }

    pub(super) fn toggle_mcp_server(
        &mut self,
        server_id: String,
        device_id: String,
        enabled: bool,
        cx: &mut Context<Self>,
    ) {
        let local_id = self.local_device_id();
        let is_local = local_id.as_deref() == Some(device_id.as_str());
        if let Some(s) = self
            .mcp_ui
            .servers
            .iter_mut()
            .find(|s| s.id == server_id && s.device.id == device_id)
        {
            s.enabled = enabled;
            s.status = if enabled {
                if mesh_demo::is_demo_mesh() {
                    McpServerStatus::Ready
                } else {
                    McpServerStatus::Connecting
                }
            } else {
                McpServerStatus::Disabled
            };
            if !enabled {
                s.error = None;
            }
        }
        if !mesh_demo::is_demo_mesh() {
            let mut params = json!({ "serverId": server_id, "enabled": enabled });
            if !is_local {
                params["device"] = json!(device_id);
            }
            self.client.call("mcp.setEnabled", "mcp.setEnabled", params);
        }
        cx.notify();
    }

    pub(super) fn restart_mcp_server(
        &mut self,
        server_id: String,
        device_id: String,
        cx: &mut Context<Self>,
    ) {
        let local_id = self.local_device_id();
        let is_local = local_id.as_deref() == Some(device_id.as_str());
        if let Some(s) = self
            .mcp_ui
            .servers
            .iter_mut()
            .find(|s| s.id == server_id && s.device.id == device_id)
        {
            s.status = if mesh_demo::is_demo_mesh() {
                McpServerStatus::Ready
            } else {
                McpServerStatus::Connecting
            };
            s.error = None;
        }
        if mesh_demo::is_demo_mesh() {
            self.toast("MCP server restarted", false, cx);
        } else {
            let mut params = json!({ "serverId": server_id });
            if !is_local {
                params["device"] = json!(device_id);
            }
            self.client.call("mcp.restart", "mcp.restart", params);
        }
        cx.notify();
    }

    pub(super) fn remove_mcp_server(&mut self, server_id: String, cx: &mut Context<Self>) {
        self.mcp_ui
            .servers
            .retain(|s| !(s.id == server_id && s.source == "teacode"));
        if mesh_demo::is_demo_mesh() {
            self.toast("MCP server removed", false, cx);
        } else {
            self.client
                .call("mcp.remove", "mcp.remove", json!({ "serverId": server_id }));
        }
        cx.notify();
    }

    pub(super) fn submit_add_mcp_server(&mut self, cx: &mut Context<Self>) {
        let name = self.mcp_ui.name_input.read(cx).value().trim().to_string();
        if name.is_empty()
            || !name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            self.mcp_ui.add_error =
                Some("Name may only use letters, digits, '.', '_' or '-'.".into());
            cx.notify();
            return;
        }
        let transport = self.mcp_ui.add_transport;
        let command = self.mcp_ui.command_input.read(cx).value().trim().to_string();
        let args_raw = self.mcp_ui.args_input.read(cx).value().trim().to_string();
        let url = self.mcp_ui.url_input.read(cx).value().trim().to_string();

        let args: Vec<String> = if args_raw.is_empty() {
            Vec::new()
        } else {
            args_raw.split_whitespace().map(|s| s.to_string()).collect()
        };

        if transport == McpAddTransport::Stdio && command.is_empty() {
            self.mcp_ui.add_error = Some("Enter a command to run.".into());
            cx.notify();
            return;
        }
        if transport == McpAddTransport::Http && !url.starts_with("http://") && !url.starts_with("https://") {
            self.mcp_ui.add_error = Some("Enter an http:// or https:// URL.".into());
            cx.notify();
            return;
        }

        self.mcp_ui.add_error = None;
        if mesh_demo::is_demo_mesh() {
            let local = DeviceRef {
                id: self.local_device_id().unwrap_or_else(|| "dev-workstation".into()),
                name: self.local_device_name(),
            };
            self.mcp_ui.servers.push(McpServerInfo {
                id: format!("teacode:{name}"),
                name: name.clone(),
                device: local,
                source: "teacode".into(),
                project_path: None,
                transport: transport.as_str().into(),
                command: (transport == McpAddTransport::Stdio).then_some(command),
                args: (transport == McpAddTransport::Stdio && !args.is_empty()).then_some(args),
                env_keys: None,
                url: (transport == McpAddTransport::Http).then_some(url),
                header_keys: None,
                enabled: true,
                status: McpServerStatus::Ready,
                error: None,
                tools: vec![],
            });
            self.toast(format!("Added MCP server {name}"), false, cx);
        } else {
            let mut params = json!({
                "name": name,
                "transport": transport.as_str(),
            });
            if transport == McpAddTransport::Stdio {
                params["command"] = json!(command);
                if !args.is_empty() {
                    params["args"] = json!(args);
                }
            } else {
                params["url"] = json!(url);
            }
            self.client.call("mcp.add", "mcp.add", params);
        }

        self.mcp_ui.name_input.update(cx, |i, cx| i.clear(cx));
        self.mcp_ui.command_input.update(cx, |i, cx| i.clear(cx));
        self.mcp_ui.args_input.update(cx, |i, cx| i.clear(cx));
        self.mcp_ui.url_input.update(cx, |i, cx| i.clear(cx));
        self.mcp_ui.add_open = false;
        cx.notify();
    }

    pub(super) fn handle_mcp_response(
        &mut self,
        tag: &str,
        result: Result<Value, String>,
        cx: &mut Context<Self>,
    ) {
        match result {
            Ok(val) => match tag {
                "mcp.list" => {
                    self.mcp_ui.loading = false;
                    self.mcp_ui.not_implemented = false;
                    if let Ok(list) = serde_json::from_value::<Vec<McpServerInfo>>(val) {
                        self.mcp_ui.servers = list;
                    }
                }
                "mcp.setEnabled" | "mcp.add" | "mcp.restart" => {
                    if let Ok(info) = serde_json::from_value::<McpServerInfo>(val) {
                        if let Some(existing) = self
                            .mcp_ui
                            .servers
                            .iter_mut()
                            .find(|s| s.id == info.id && s.device.id == info.device.id)
                        {
                            *existing = info;
                        } else {
                            self.mcp_ui.servers.push(info);
                        }
                    }
                }
                "mcp.remove" => {}
                _ => {}
            },
            Err(err) => {
                if tag == "mcp.list" {
                    self.mcp_ui.loading = false;
                }
                if is_not_implemented(&err) {
                    self.mcp_ui.not_implemented = true;
                } else {
                    self.toast(err, true, cx);
                }
            }
        }
    }

    pub(super) fn render_mcp_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.mcp_ui.open {
            return None;
        }
        let presence = popover_open_presence(self.mcp_ui.opened_at, &self.motion_live);
        let snap = McpSheetSnapshot {
            servers: self.mcp_ui.servers.clone(),
            loading: self.mcp_ui.loading,
            not_implemented: self.mcp_ui.not_implemented,
            expanded_keys: self.mcp_ui.expanded_keys.clone(),
            add_open: self.mcp_ui.add_open,
            add_transport: self.mcp_ui.add_transport,
            add_error: self.mcp_ui.add_error.clone(),
        };
        Some(self.render_mcp_sheet_panel(&snap, true, presence, cx))
    }

    pub(super) fn render_closing_mcp_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.mcp_track.closing(&self.motion_live)?;
        Some(self.render_mcp_sheet_panel(snap, false, presence, cx))
    }

    fn render_mcp_sheet_panel(
        &self,
        snap: &McpSheetSnapshot,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id_pfx = if live { "mcp" } else { "mcp-closing" };
        let local_id = self.local_device_id();

        let header = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(10.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(icon(Icon::Stack, scale::ICON_LG, colors::ACCENT_LEAF()))
                    .child(
                        div()
                            .text_size(px(14.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(colors::TEXT_PRIMARY())
                            .child("MCP Servers"),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .when(!snap.not_implemented, |d| {
                        d.child(
                            sheet_button(
                                SharedString::from(format!("{id_pfx}-add-toggle")),
                                Some(if snap.add_open { Icon::X } else { Icon::Plus }),
                                if snap.add_open { "Cancel" } else { "Add server" },
                                if snap.add_open {
                                    ActionTone::Quiet
                                } else {
                                    ActionTone::Secondary
                                },
                                live,
                            )
                            .when(live, |d| {
                                d.on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.mcp_ui.add_open = !this.mcp_ui.add_open;
                                    this.mcp_ui.add_error = None;
                                    cx.notify();
                                }))
                            }),
                        )
                        .child(
                            row_icon_button(
                                SharedString::from(format!("{id_pfx}-refresh")),
                                Icon::ArrowClockwise,
                                colors::TEXT_SECONDARY(),
                                false,
                            )
                            .when(live, |d| {
                                d.tooltip(tooltip("Refresh servers", None))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.refresh_mcp_servers(true, cx);
                                    }))
                            }),
                        )
                    })
                    .child(
                        div()
                            .id(SharedString::from(format!("{id_pfx}-close")))
                            .size(px(scale::CONTROL))
                            .rounded(px(scale::RADIUS))
                            .flex()
                            .items_center()
                            .justify_center()
                            .when(live, |d| {
                                d.cursor_pointer()
                                    .hover(|s| s.bg(colors::BG_HOVER()))
                                    .on_click(cx.listener(|this, _ev, _w, cx| this.close_mcp_sheet(cx)))
                            })
                            .child(icon(Icon::X, scale::ICON, colors::TEXT_SECONDARY())),
                    ),
            )
            .into_any_element();

        let add_form: Option<AnyElement> = snap.add_open.then(|| {
            let is_stdio = snap.add_transport == McpAddTransport::Stdio;
            div()
                .w_full()
                .p(px(12.0))
                .rounded(px(scale::RADIUS_CARD))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(tint(colors::ACCENT_LEAF(), 0.24))
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(section_label("New local server"))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(4.0))
                                .child(
                                    inline_action(
                                        SharedString::from(format!("{id_pfx}-tr-stdio")),
                                        "Command",
                                        if is_stdio {
                                            ActionTone::Primary
                                        } else {
                                            ActionTone::Quiet
                                        },
                                    )
                                    .when(live, |d| {
                                        d.on_click(cx.listener(|this, _ev, _w, cx| {
                                            this.mcp_ui.add_transport = McpAddTransport::Stdio;
                                            cx.notify();
                                        }))
                                    }),
                                )
                                .child(
                                    inline_action(
                                        SharedString::from(format!("{id_pfx}-tr-http")),
                                        "URL",
                                        if !is_stdio {
                                            ActionTone::Primary
                                        } else {
                                            ActionTone::Quiet
                                        },
                                    )
                                    .when(live, |d| {
                                        d.on_click(cx.listener(|this, _ev, _w, cx| {
                                            this.mcp_ui.add_transport = McpAddTransport::Http;
                                            cx.notify();
                                        }))
                                    }),
                                ),
                        ),
                )
                .child(self.mcp_ui.name_input.clone())
                .when(is_stdio, |d| {
                    d.child(self.mcp_ui.command_input.clone())
                        .child(self.mcp_ui.args_input.clone())
                })
                .when(!is_stdio, |d| d.child(self.mcp_ui.url_input.clone()))
                .when_some(snap.add_error.clone(), |d, err| {
                    d.child(
                        div()
                            .text_size(px(11.5))
                            .text_color(colors::ACCENT_RED())
                            .child(err),
                    )
                })
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(8.0))
                        .child(
                            sheet_button(
                                SharedString::from(format!("{id_pfx}-add-submit")),
                                Some(Icon::Plus),
                                "Add server",
                                ActionTone::Primary,
                                live,
                            )
                            .when(live, |d| {
                                d.on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.submit_add_mcp_server(cx);
                                }))
                            }),
                        ),
                )
                .into_any_element()
        });

        // Group servers by device (local first, then peers in stable order).
        let mut device_order: Vec<(String, String, bool)> = Vec::new();
        for s in &snap.servers {
            if !device_order.iter().any(|(id, _, _)| id == &s.device.id) {
                let is_local = local_id.as_deref() == Some(s.device.id.as_str());
                device_order.push((s.device.id.clone(), s.device.name.clone(), is_local));
            }
        }
        device_order.sort_by_key(|(_, _, is_local)| !*is_local);

        let mut group_elements: Vec<AnyElement> = Vec::new();
        for (dev_id, dev_name, is_local) in device_order {
            let group_servers: Vec<&McpServerInfo> = snap
                .servers
                .iter()
                .filter(|s| s.device.id == dev_id)
                .collect();
            let enabled_count = group_servers.iter().filter(|s| s.enabled).count();
            let header_label = if is_local {
                format!("{dev_name} · This device")
            } else {
                dev_name.clone()
            };

            let rows: Vec<AnyElement> = group_servers
                .into_iter()
                .map(|srv| {
                    let key = server_key(srv);
                    let expanded = snap.expanded_keys.contains(&key);
                    let srv_id_toggle = srv.id.clone();
                    let dev_id_toggle = srv.device.id.clone();
                    let next_enabled = !srv.enabled;
                    let srv_id_restart = srv.id.clone();
                    let dev_id_restart = srv.device.id.clone();
                    let srv_id_remove = srv.id.clone();
                    let key_expand = key.clone();
                    let dot_color = status_color(srv.status);
                    let dot: AnyElement = if srv.status == McpServerStatus::Connecting {
                        pulse_dot(SharedString::from(format!("{id_pfx}-dot-{key}")), dot_color)
                    } else {
                        div()
                            .flex_shrink_0()
                            .size(px(7.0))
                            .rounded_full()
                            .bg(dot_color)
                            .into_any_element()
                    };
                    let detail_line = srv
                        .command
                        .as_deref()
                        .map(|c| {
                            if let Some(args) = &srv.args {
                                if !args.is_empty() {
                                    return format!("{c} {}", args.join(" "));
                                }
                            }
                            c.to_string()
                        })
                        .or_else(|| srv.url.clone())
                        .unwrap_or_else(|| srv.transport.clone());

                    let tool_count = srv.tools.len();
                    let tool_label = if tool_count == 1 {
                        "1 tool".to_string()
                    } else {
                        format!("{tool_count} tools")
                    };

                    div()
                        .id(SharedString::from(format!("{id_pfx}-srv-{key}")))
                        .w_full()
                        .rounded(px(scale::RADIUS_CARD))
                        .bg(colors::BG_SURFACE())
                        .border_1()
                        .border_color(if srv.status == McpServerStatus::Error {
                            tint(colors::ACCENT_RED(), 0.35)
                        } else {
                            colors::BORDER_SUBTLE()
                        })
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .w_full()
                                .px(px(10.0))
                                .py(px(8.0))
                                .flex()
                                .items_center()
                                .gap(px(9.0))
                                .child(dot)
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .flex()
                                        .flex_col()
                                        .gap(px(2.0))
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap(px(6.0))
                                                .min_w_0()
                                                .child(
                                                    div()
                                                        .min_w_0()
                                                        .truncate()
                                                        .text_size(px(12.5))
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(if srv.enabled {
                                                            colors::TEXT_PRIMARY()
                                                        } else {
                                                            colors::TEXT_MUTED()
                                                        })
                                                        .child(srv.name.clone()),
                                                )
                                                .child(pill(
                                                    srv.source.clone(),
                                                    source_color(&srv.source),
                                                )),
                                        )
                                        .child(
                                            div()
                                                .min_w_0()
                                                .truncate()
                                                .font_family(MONO_FONT)
                                                .text_size(px(10.5))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(detail_line),
                                        ),
                                )
                                .when(tool_count > 0, |d| {
                                    d.child(
                                        div()
                                            .id(SharedString::from(format!(
                                                "{id_pfx}-tools-btn-{key}"
                                            )))
                                            .px(px(6.0))
                                            .py(px(2.0))
                                            .rounded(px(scale::RADIUS_SM))
                                            .bg(colors::BG_ELEVATED())
                                            .border_1()
                                            .border_color(colors::BORDER_SUBTLE())
                                            .flex()
                                            .items_center()
                                            .gap(px(4.0))
                                            .text_size(px(10.5))
                                            .text_color(colors::TEXT_SECONDARY())
                                            .when(live, |d| {
                                                d.cursor_pointer()
                                                    .hover(|s| s.bg(colors::BG_HOVER()))
                                                    .on_click(cx.listener(
                                                        move |this, _ev, _w, cx| {
                                                            if !this
                                                                .mcp_ui
                                                                .expanded_keys
                                                                .remove(&key_expand)
                                                            {
                                                                this.mcp_ui
                                                                    .expanded_keys
                                                                    .insert(key_expand.clone());
                                                            }
                                                            cx.notify();
                                                        },
                                                    ))
                                            })
                                            .child(tool_label)
                                            .child(icon(
                                                if expanded {
                                                    Icon::CaretUp
                                                } else {
                                                    Icon::CaretDown
                                                },
                                                10.0,
                                                colors::TEXT_MUTED(),
                                            )),
                                    )
                                })
                                .child(
                                    row_icon_button(
                                        SharedString::from(format!("{id_pfx}-rst-{key}")),
                                        Icon::ArrowClockwise,
                                        colors::TEXT_SECONDARY(),
                                        false,
                                    )
                                    .when(live, |d| {
                                        d.tooltip(tooltip("Restart server", None)).on_click(
                                            cx.listener(move |this, _ev, _w, cx| {
                                                this.restart_mcp_server(
                                                    srv_id_restart.clone(),
                                                    dev_id_restart.clone(),
                                                    cx,
                                                );
                                            }),
                                        )
                                    }),
                                )
                                .when(srv.source == "teacode" && is_local, |d| {
                                    d.child(
                                        row_icon_button(
                                            SharedString::from(format!("{id_pfx}-rm-{key}")),
                                            Icon::Trash,
                                            colors::TEXT_MUTED(),
                                            true,
                                        )
                                        .when(live, |d| {
                                            d.tooltip(tooltip("Remove server", None)).on_click(
                                                cx.listener(move |this, _ev, _w, cx| {
                                                    this.remove_mcp_server(
                                                        srv_id_remove.clone(),
                                                        cx,
                                                    );
                                                }),
                                            )
                                        }),
                                    )
                                })
                                .child(toggle_switch(
                                    SharedString::from(format!("{id_pfx}-tog-{key}")),
                                    srv.enabled,
                                    live,
                                    Some(if srv.enabled {
                                        "Disable MCP server"
                                    } else {
                                        "Enable MCP server"
                                    }),
                                    cx.listener(move |this, _ev, _w, cx| {
                                        this.toggle_mcp_server(
                                            srv_id_toggle.clone(),
                                            dev_id_toggle.clone(),
                                            next_enabled,
                                            cx,
                                        );
                                    }),
                                )),
                        )
                        .when_some(srv.error.clone(), |d, err| {
                            d.child(
                                div()
                                    .mx(px(10.0))
                                    .mb(px(8.0))
                                    .px(px(8.0))
                                    .py(px(5.0))
                                    .rounded(px(scale::RADIUS_SM))
                                    .bg(tint(colors::ACCENT_RED(), 0.10))
                                    .border_1()
                                    .border_color(tint(colors::ACCENT_RED(), 0.25))
                                    .text_size(px(11.0))
                                    .text_color(colors::ACCENT_RED())
                                    .child(err),
                            )
                        })
                        .when(expanded && !srv.tools.is_empty(), |d| {
                            d.child(
                                div()
                                    .px(px(12.0))
                                    .pb(px(9.0))
                                    .pt(px(6.0))
                                    .border_t_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .flex_col()
                                    .gap(px(5.0))
                                    .children(srv.tools.iter().map(|t| {
                                        div()
                                            .flex()
                                            .flex_col()
                                            .gap(px(1.0))
                                            .child(
                                                div()
                                                    .font_family(MONO_FONT)
                                                    .text_size(px(11.0))
                                                    .text_color(colors::ACCENT_LEAF())
                                                    .child(t.name.clone()),
                                            )
                                            .when_some(t.description.clone(), |el, desc| {
                                                el.child(
                                                    div()
                                                        .text_size(px(11.0))
                                                        .text_color(colors::TEXT_MUTED())
                                                        .child(desc),
                                                )
                                            })
                                    })),
                            )
                        })
                        .into_any_element()
                })
                .collect();

            group_elements.push(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .px(px(2.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(5.0))
                                    .child(icon(
                                        if is_local { Icon::Laptop } else { Icon::Link },
                                        scale::ICON_SM,
                                        if is_local {
                                            colors::TEXT_MUTED()
                                        } else {
                                            colors::ACCENT_LEAF()
                                        },
                                    ))
                                    .child(section_label(header_label)),
                            )
                            .child(section_label(format!("{enabled_count}/{}", rows.len()))),
                    )
                    .children(rows)
                    .into_any_element(),
            );
        }

        let body = div()
            .id(SharedString::from(format!("{id_pfx}-scroll")))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .scroll_area(format!("{id_pfx}-scroll"))
            .flex()
            .flex_col()
            .gap(px(12.0))
            .children(add_form)
            .child(if snap.not_implemented {
                div()
                    .p(px(16.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .flex_col()
                    .gap(px(4.0))
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::TEXT_PRIMARY())
                            .child("MCP hub is not enabled on this daemon yet"),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(colors::TEXT_MUTED())
                            .child("Update the daemon to manage MCP servers across your devices."),
                    )
                    .into_any_element()
            } else if group_elements.is_empty() {
                div()
                    .py(px(20.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(if snap.loading {
                        "Loading MCP servers…"
                    } else {
                        "No MCP servers configured"
                    })
                    .into_any_element()
            } else {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(12.0))
                    .children(group_elements)
                    .into_any_element()
            });

        self.sheet_frame(
            id_pfx,
            live,
            presence,
            cx.listener(|this, _ev, _w, cx| this.close_mcp_sheet(cx)),
            vec![header, body.into_any_element()],
        )
    }
}
