//! `/discord` sheet: connect the Discord bot (a token from Discord's developer
//! portal), add it to servers, turn it on again or run it here, or disconnect it
//! and forget the token. Owner only. The token goes to
//! the daemon and is never shown again.

use super::*;
use crate::protocol::{DiscordConfigureResult, DiscordStatus};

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

    /// Remove the stored token; the sheet goes back to the setup form.
    fn forget_discord(&mut self, cx: &mut Context<Self>) {
        self.discord_ui.confirm_disconnect = false;
        self.client.call("discord.forget", "discord.forget", json!({}));
        cx.notify();
    }

    pub(super) fn handle_discord_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        match (tag, result) {
            ("discord.status" | "discord.disable" | "discord.forget", Ok(val)) => {
                self.discord_ui.loading = false;
                if let Ok(status) = serde_json::from_value::<DiscordStatus>(val) {
                    self.discord_ui.status = Some(status);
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

    fn discord_snapshot(&self, cx: &App) -> DiscordSnapshot {
        let ui = &self.discord_ui;
        DiscordSnapshot {
            host: ui.status.as_ref().and_then(|s| self.discord_host_name(s)),
            status: ui.status.clone(),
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
            div()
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
                .into_any_element()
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
