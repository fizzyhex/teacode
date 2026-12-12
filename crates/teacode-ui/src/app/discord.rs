//! `/discord` sheet: connect the Discord bot (a token from Discord's developer
//! portal), add it to servers, turn it on again or run it here, or disconnect it
//! and forget the token. Owner only. The token goes to
//! the daemon and is never shown again.

use super::*;
use crate::mentions::model_label;
use crate::protocol::{DiscordConfigureResult, DiscordStatus, ModelInfo, SandboxGrantInfo, SandboxGrantsResult};

const DEVELOPER_PORTAL: &str = "https://discord.com/developers/applications";

pub(super) struct DiscordUiState {
    pub open: bool,
    pub opened_at: Instant,
    pub status: Option<DiscordStatus>,
    pub loading: bool,
    pub token_input: Entity<TextInput>,
    pub connecting: bool,
    pub error: Option<String>,
    /// The first tap on Disconnect (or Forget token, when off) is made; the second confirms.
    pub confirm_disconnect: bool,
    /// Turn on / Run here is in flight.
    pub enabling: bool,
    /// The folder network grants of sandboxed sessions.
    pub grants: Vec<SandboxGrantInfo>,
}

impl DiscordUiState {
    pub fn new(token_input: Entity<TextInput>) -> Self {
        Self {
            open: false,
            opened_at: Instant::now(),
            status: None,
            loading: false,
            token_input,
            connecting: false,
            error: None,
            confirm_disconnect: false,
            enabling: false,
            grants: Vec::new(),
        }
    }
}

#[derive(Clone)]
pub(super) struct DiscordSnapshot {
    status: Option<DiscordStatus>,
    loading: bool,
    connecting: bool,
    error: Option<String>,
    confirm_disconnect: bool,
    enabling: bool,
    /// The device that runs the bot, when it is not this one.
    host: Option<String>,
    token_ready: bool,
    /// Models for friends: the allowed ones in order, then the rest.
    guest_models: Vec<GuestModelRow>,
    grants: Vec<SandboxGrantInfo>,
}

/// A chat model in the guests' list, with the list a tap on it would save.
#[derive(Clone)]
struct GuestModelRow {
    label: String,
    sub: String,
    on: bool,
    first: bool,
    /// The list after switching it on or off (unchanged when it is the only one on).
    toggled: Vec<String>,
    /// The list with it first, for an allowed model that isn't.
    as_default: Option<Vec<String>>,
}

fn model_key(m: &ModelInfo) -> String {
    format!("{}/{}", m.provider, m.id)
}

impl TeaCodeApp {
    pub(super) fn open_discord_sheet(&mut self, cx: &mut Context<Self>) {
        if !self.is_owner() {
            return;
        }
        self.context_menu = None;
        self.picker = None;
        self.remote_ui.open = false;
        self.devices_ui.open = false;
        self.mcp_ui.open = false;
        self.run_on_ui.open = false;
        self.approvals_ui.open = false;
        self.approvals_ui.popover = None;
        self.discord_ui.error = None;
        self.discord_ui.confirm_disconnect = false;
        self.discord_ui.open = true;
        self.discord_ui.opened_at = Instant::now();
        self.load_discord_status(cx);
    }

    pub(super) fn close_discord_sheet(&mut self, cx: &mut Context<Self>) {
        self.discord_ui.open = false;
        cx.notify();
    }

    fn load_discord_status(&mut self, cx: &mut Context<Self>) {
        self.discord_ui.loading = self.discord_ui.status.is_none();
        self.client.call("discord.status", "discord.status", json!({}));
        self.client.call("discord.sandbox.grants", "sandbox.grants.list", json!({}));
        cx.notify();
    }

    pub(super) fn connect_discord(&mut self, cx: &mut Context<Self>) {
        let token = self.discord_ui.token_input.read(cx).value().trim().to_string();
        if token.is_empty() || self.discord_ui.connecting {
            return;
        }
        self.discord_ui.connecting = true;
        self.discord_ui.error = None;
        self.client.call("discord.configure", "discord.configure", json!({ "token": token }));
        cx.notify();
    }

    fn disconnect_discord(&mut self, cx: &mut Context<Self>) {
        self.discord_ui.confirm_disconnect = false;
        self.client.call("discord.disable", "discord.disable", json!({}));
        cx.notify();
    }

    /// Turn the bot on with the stored token, here (this device becomes the host).
    fn enable_discord(&mut self, cx: &mut Context<Self>) {
        if self.discord_ui.enabling {
            return;
        }
        self.discord_ui.enabling = true;
        self.client.call("discord.enable", "discord.enable", json!({}));
        cx.notify();
    }

    /// Save the models guests may use (an empty list: the daemon's default model only).
    fn set_guest_models(&mut self, keys: Vec<String>, cx: &mut Context<Self>) {
        self.client.call("discord.guestModels.set", "discord.guestModels.set", json!({ "models": keys }));
        cx.notify();
    }

    /// Take one folder network grant away.
    fn revoke_sandbox_grant(&mut self, g: &SandboxGrantInfo, cx: &mut Context<Self>) {
        self.client.call("discord.sandbox.revoke", "sandbox.grants.revoke", json!({ "cwd": g.cwd, "host": g.host, "port": g.port }));
        cx.notify();
    }

    /// Remove the stored token; the sheet goes back to the setup form.
    fn forget_discord(&mut self, cx: &mut Context<Self>) {
        self.discord_ui.confirm_disconnect = false;
        self.client.call("discord.forget", "discord.forget", json!({}));
        cx.notify();
    }

    pub(super) fn handle_discord_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        match (tag, result) {
            ("discord.status" | "discord.disable" | "discord.forget" | "discord.guestModels.set", Ok(val)) => {
                self.discord_ui.loading = false;
                if let Ok(status) = serde_json::from_value::<DiscordStatus>(val) {
                    self.discord_ui.status = Some(status);
                }
            }
            ("discord.sandbox.grants" | "discord.sandbox.revoke", Ok(val)) => {
                if let Ok(res) = serde_json::from_value::<SandboxGrantsResult>(val) {
                    if let Some(sb) = self.discord_ui.status.as_mut().and_then(|s| s.sandbox.as_mut()) {
                        sb.grants = res.grants.len() as u32;
                    }
                    self.discord_ui.grants = res.grants;
                }
            }
            ("discord.configure" | "discord.enable", Ok(val)) => {
                self.discord_ui.connecting = false;
                self.discord_ui.enabling = false;
                if let Ok(res) = serde_json::from_value::<DiscordConfigureResult>(val) {
                    self.discord_ui.status = Some(DiscordStatus {
                        enabled: true,
                        has_token: true,
                        running: true,
                        is_host: true,
                        host_device_id: self.daemon_identity.as_ref().map(|i| i.device_id.clone()),
                        bot_name: Some(res.bot_name),
                        application_id: Some(res.application_id),
                        install_url: Some(res.install_url),
                        guest_models: self.discord_ui.status.as_ref().map(|s| s.guest_models.clone()).unwrap_or_default(),
                        sandbox: self.discord_ui.status.as_ref().and_then(|s| s.sandbox.clone()),
                    });
                    self.discord_ui.token_input.update(cx, |input, cx| input.clear(cx));
                    self.load_discord_status(cx);
                }
            }
            ("discord.configure", Err(err)) => {
                self.discord_ui.connecting = false;
                self.discord_ui.error = Some(if err.is_empty() { "Could not connect to Discord.".into() } else { err });
            }
            (_, Err(err)) => {
                self.discord_ui.loading = false;
                self.discord_ui.enabling = false;
                self.toast(err, true, cx);
            }
            _ => {}
        }
        cx.notify();
    }

    /// The device that runs the bot, when it is not this one.
    fn discord_host_name(&self, status: &DiscordStatus) -> Option<String> {
        if status.is_host {
            return None;
        }
        let id = status.host_device_id.as_deref()?;
        Some(
            self.devices_ui
                .peers
                .iter()
                .find(|p| p.device_id == id)
                .map(|p| p.name.clone())
                .unwrap_or_else(|| "another device".into()),
        )
    }

    /// The chat models (no setup placeholders, researcher or licensing profiles) as friends' rows: the allowed ones in order, then the rest.
    fn guest_model_rows(&self, status: &DiscordStatus) -> Vec<GuestModelRow> {
        let chat: Vec<&ModelInfo> = self
            .models
            .iter()
            .filter(|m| !m.placeholder && m.role.as_deref() != Some("researcher") && m.role.as_deref() != Some("licensing"))
            .collect();
        let keys = &status.guest_models;
        let allowed: Vec<&ModelInfo> = keys.iter().filter_map(|k| chat.iter().copied().find(|m| model_key(m) == *k)).collect();
        let allowed_keys: Vec<String> = allowed.iter().map(|m| model_key(m)).collect();
        let rest = chat.iter().copied().filter(|m| !allowed_keys.contains(&model_key(m)));
        let row = |m: &ModelInfo, on: bool, first: bool| {
            let key = model_key(m);
            let others: Vec<String> = allowed_keys.iter().filter(|k| **k != key).cloned().collect();
            GuestModelRow {
                label: model_label(m),
                sub: m.device.as_ref().map(|d| d.name.clone()).unwrap_or_else(|| m.provider.clone()),
                on,
                first,
                // The last one on can't be switched off: guests always have a model.
                toggled: if on && allowed_keys.len() == 1 {
                    allowed_keys.clone()
                } else if on {
                    others.clone()
                } else {
                    [allowed_keys.clone(), vec![key.clone()]].concat()
                },
                as_default: (on && !first).then(|| [vec![key], others].concat()),
            }
        };
        allowed
            .iter()
            .enumerate()
            .map(|(i, m)| row(m, true, i == 0))
            .chain(rest.map(|m| row(m, false, false)))
            .collect()
    }

    fn discord_snapshot(&self, cx: &App) -> DiscordSnapshot {
        let ui = &self.discord_ui;
        DiscordSnapshot {
            guest_models: ui.status.as_ref().map(|s| self.guest_model_rows(s)).unwrap_or_default(),
            host: ui.status.as_ref().and_then(|s| self.discord_host_name(s)),
            status: ui.status.clone(),
            grants: ui.grants.clone(),
            loading: ui.loading,
            connecting: ui.connecting,
            error: ui.error.clone(),
            confirm_disconnect: ui.confirm_disconnect,
            enabling: ui.enabling,
            token_ready: !ui.token_input.read(cx).value().trim().is_empty(),
        }
    }

    pub(super) fn render_discord_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.discord_ui.open {
            return None;
        }
        let presence = popover_open_presence(self.discord_ui.opened_at, &self.motion_live);
        Some(self.render_discord_panel(&self.discord_snapshot(cx), true, presence, cx))
    }

    pub(super) fn render_closing_discord_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.discord_track.closing(&self.motion_live)?;
        Some(self.render_discord_panel(snap, false, presence, cx))
    }

    pub(super) fn discord_track_state(&self, cx: &App) -> Option<(Instant, DiscordSnapshot)> {
        self.discord_ui.open.then(|| (self.discord_ui.opened_at, self.discord_snapshot(cx)))
    }

    fn render_discord_panel(&self, snap: &DiscordSnapshot, live: bool, presence: f32, cx: &mut Context<Self>) -> AnyElement {
        let id_pfx = if live { "discord" } else { "discord-closing" };
        let header = sheet_header(
            id_pfx,
            icon(Icon::ChatCircle, scale::ICON_LG, colors::ACCENT_LEAF()).into_any_element(),
            "Discord",
            live,
            cx.listener(|this, _ev, _w, cx| this.close_discord_sheet(cx)),
        );
        let connected = snap.status.as_ref().is_some_and(|s| s.enabled);
        // Off with the token still stored: Turn on, or Forget token.
        let turned_off = !connected && snap.status.as_ref().is_some_and(|s| s.has_token);

        let body: AnyElement = if connected || turned_off {
            let status = snap.status.as_ref().expect("connected");
            let name = status.bot_name.clone().unwrap_or_else(|| "Bot".into());
            let runs_on = connected.then(|| format!("Runs on {}", snap.host.clone().unwrap_or_else(|| self.local_device_name())));
            let install = status.install_url.clone().filter(|_| connected && snap.host.is_none());
            let quiet_label = if turned_off { "Forget token" } else { "Disconnect" };
            let enabling = snap.enabling;
            // Another device hosts: this one can take over. Off: turn it on here.
            let run_label = if turned_off { Some("Turn on") } else { snap.host.as_ref().map(|_| "Run here") };
            let actions = if snap.confirm_disconnect {
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        inline_action(SharedString::from(format!("{id_pfx}-off-cancel")), "Cancel", ActionTone::Quiet).when(live, |d| {
                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                this.discord_ui.confirm_disconnect = false;
                                cx.notify();
                            }))
                        }),
                    )
                    .child(
                        inline_action(SharedString::from(format!("{id_pfx}-off-ok")), quiet_label, ActionTone::Destructive).when(live, |d| {
                            d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                if turned_off {
                                    this.forget_discord(cx)
                                } else {
                                    this.disconnect_discord(cx)
                                }
                            }))
                        }),
                    )
            } else {
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        inline_action(SharedString::from(format!("{id_pfx}-off")), quiet_label, ActionTone::Quiet).when(live, |d| {
                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                this.discord_ui.confirm_disconnect = true;
                                cx.notify();
                            }))
                        }),
                    )
                    .when_some(run_label, |d, label| {
                        d.child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-run")),
                                if enabling { "Starting…" } else { label },
                                ActionTone::Primary,
                            )
                            .when(live && !enabling, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.enable_discord(cx)))),
                        )
                    })
                    .when_some(install, |d, url| {
                        d.child(
                            inline_action(SharedString::from(format!("{id_pfx}-add")), "Add to server", ActionTone::Primary).when(live, |d| {
                                d.on_click(cx.listener(move |_this, _ev, _w, cx| cx.open_url(&url)))
                            }),
                        )
                    })
            };
            let card = div()
                .id(SharedString::from(format!("{id_pfx}-card")))
                .w_full()
                .px(px(10.0))
                .py(px(8.0))
                .rounded(px(scale::RADIUS_CARD))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(if snap.confirm_disconnect { tint(colors::ACCENT_RED(), 0.35) } else { colors::BORDER_SUBTLE() })
                .flex()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .size(px(scale::CONTROL))
                        .flex_shrink_0()
                        .rounded(px(scale::RADIUS))
                        .bg(tint(colors::ACCENT_LEAF(), 0.12))
                        .border_1()
                        .border_color(tint(colors::ACCENT_LEAF(), 0.30))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(icon(Icon::ChatCircle, scale::ICON, colors::ACCENT_LEAF())),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(name),
                        )
                        .when_some(runs_on, |d, runs_on| {
                            d.child(div().min_w_0().truncate().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(runs_on))
                        }),
                )
                .child(actions)
                .into_any_element();
            let show_sandbox = connected && snap.host.is_none() && status.sandbox.is_some();
            if connected && (!snap.guest_models.is_empty() || show_sandbox) {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(card)
                    .when(!snap.guest_models.is_empty(), |d| d.child(self.render_guest_models(snap, id_pfx, live, cx)))
                    .when(show_sandbox, |d| d.child(self.render_sandbox(snap, id_pfx, live, cx)))
                    .into_any_element()
            } else {
                card
            }
        } else if snap.loading && snap.status.is_none() {
            div().py(px(20.0)).flex().justify_center().text_size(px(12.0)).text_color(colors::TEXT_MUTED()).child("Loading…").into_any_element()
        } else {
            let can_connect = snap.token_ready && !snap.connecting;
            div()
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .px(px(2.0))
                        .text_size(px(12.5))
                        .line_height(px(18.0))
                        .text_color(colors::TEXT_SECONDARY())
                        .child("Chat with your agents from Discord, in DMs or in any server you add the bot to."),
                )
                .child(
                    div()
                        .w_full()
                        .p(px(10.0))
                        .rounded(px(scale::RADIUS_CARD))
                        .bg(colors::BG_SURFACE())
                        .border_1()
                        .border_color(tint(colors::ACCENT_LEAF(), 0.25))
                        .flex()
                        .flex_col()
                        .gap(px(8.0))
                        .child(self.discord_ui.token_input.clone())
                        .when_some(snap.error.clone(), |d, err| {
                            d.child(div().text_size(px(11.0)).text_color(colors::ACCENT_RED()).child(err))
                        })
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    inline_action(SharedString::from(format!("{id_pfx}-create")), "Create a bot", ActionTone::Quiet)
                                        .when(live, |d| d.on_click(cx.listener(|_this, _ev, _w, cx| cx.open_url(DEVELOPER_PORTAL)))),
                                )
                                .child(
                                    action_button(
                                        SharedString::from(format!("{id_pfx}-connect")),
                                        None,
                                        if snap.connecting { "Connecting…" } else { "Connect" },
                                        ActionTone::Primary,
                                        scale::CONTROL_SM,
                                        can_connect && live,
                                    )
                                    .when(live && can_connect, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.connect_discord(cx)))),
                                ),
                        ),
                )
                .into_any_element()
        };

        self.sheet_frame(id_pfx, live, presence, cx.listener(|this, _ev, _w, cx| this.close_discord_sheet(cx)), vec![header, body])
    }
}

impl TeaCodeApp {
    /// Models for friends: the owner may use any; friends get these, the first being their default.
    fn render_guest_models(&self, snap: &DiscordSnapshot, id_pfx: &str, live: bool, cx: &mut Context<Self>) -> AnyElement {
        let rows = snap.guest_models.iter().enumerate().map(|(i, m)| {
            let toggled = m.toggled.clone();
            let as_default = m.as_default.clone();
            div()
                .flex()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .min_w_0()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(px(12.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child(m.label.clone()),
                                )
                                .when(m.first, |d| d.child(pill("Default".into(), colors::ACCENT_LEAF()))),
                        )
                        .child(div().min_w_0().truncate().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(m.sub.clone())),
                )
                .when_some(as_default, |d, keys| {
                    d.child(
                        inline_action(SharedString::from(format!("{id_pfx}-model-default-{i}")), "Make default", ActionTone::Quiet).when(live, |d| {
                            d.on_click(cx.listener(move |this, _ev, _w, cx| this.set_guest_models(keys.clone(), cx)))
                        }),
                    )
                })
                .child(toggle_switch(
                    SharedString::from(format!("{id_pfx}-model-toggle-{i}")),
                    m.on,
                    live,
                    None,
                    cx.listener(move |this, _ev, _w, cx| this.set_guest_models(toggled.clone(), cx)),
                ))
                .into_any_element()
        });
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(section_label("Models for friends").px(px(2.0)))
            .child(
                div()
                    .px(px(2.0))
                    .text_size(px(12.0))
                    .line_height(px(17.0))
                    .text_color(colors::TEXT_SECONDARY())
                    .child("You can use any model. Friends get these, and the first answers unless they pick another."),
            )
            .child(
                div()
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .children(rows),
            )
            .into_any_element()
    }
}

impl TeaCodeApp {
    /// The sandbox Discord sessions run in: ready or not (with why, and the command that sets it up), and the hosts allowed for folders.
    fn render_sandbox(&self, snap: &DiscordSnapshot, id_pfx: &str, live: bool, cx: &mut Context<Self>) -> AnyElement {
        let Some(sb) = snap.status.as_ref().and_then(|s| s.sandbox.as_ref()) else {
            return div().into_any_element();
        };
        let (title, tone) = if sb.available {
            ("Ready on this device", colors::ACCENT_GREEN())
        } else {
            ("Not ready on this device", colors::ACCENT_AMBER())
        };
        let sub = if sb.available {
            "Discord sessions run in it, and friends can't start one outside it.".to_string()
        } else {
            sb.reason.clone().unwrap_or_else(|| "It can't run here.".into())
        };
        let status_row = div()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::TEXT_PRIMARY())
                            .child(title),
                    )
                    .child(pill(if sb.available { "On" } else { "Off" }.into(), tone)),
            )
            .child(div().text_size(px(11.0)).line_height(px(15.0)).text_color(colors::TEXT_MUTED()).child(sub));
        let rows = snap.grants.iter().enumerate().map(|(i, g)| {
            let grant = g.clone();
            let host = match g.port {
                Some(p) => format!("{}:{}", g.host, p),
                None => g.host.clone(),
            };
            let parts: Vec<&str> = g.cwd.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
            let folder = if parts.len() > 2 { format!("\u{2026}/{}", parts[parts.len() - 2..].join("/")) } else { parts.join("/") };
            div()
                .flex()
                .items_center()
                .gap(px(10.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(host),
                        )
                        .child(div().min_w_0().truncate().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(folder)),
                )
                .child(
                    inline_action(SharedString::from(format!("{id_pfx}-grant-revoke-{i}")), "Revoke", ActionTone::Quiet).when(live, |d| {
                        d.on_click(cx.listener(move |this, _ev, _w, cx| this.revoke_sandbox_grant(&grant, cx)))
                    }),
                )
                .into_any_element()
        });
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(section_label("Sandbox").px(px(2.0)))
            .child(
                div()
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(status_row)
                    .children(rows),
            )
            .when(snap.grants.is_empty(), |d| {
                d.child(
                    div()
                        .px(px(2.0))
                        .text_size(px(12.0))
                        .line_height(px(17.0))
                        .text_color(colors::TEXT_SECONDARY())
                        .child("No hosts are allowed for folders yet. They appear when someone picks Allow for this folder."),
                )
            })
            .into_any_element()
    }
}
