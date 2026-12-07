//! Remote access (Tailscale serve/share) and invites.
//!
//! Seam shared by two workstreams: the composer's slash commands call
//! `open_remote_sheet`; the Remote sheet itself is built here.

use serde::Deserialize;

use super::*;
use crate::protocol::{AccessLevel, InviteInfo, RemoteStatus};

/// Warning shown when creating an invite with Chat or Drive access.
const INVITE_AGENT_WARNING: &str = "Chat and Drive can ask your agents to do anything.";

/// Which part of the Remote sheet to bring forward when it opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteFocus {
    /// Serve on the tailnet (`/ts-serve`).
    Serve,
    /// Share the open session publicly with invites (`/ts-share`).
    Share,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum InviteExpiry {
    Hour1,
    Day1,
    Days7,
    Never,
}

impl InviteExpiry {
    const ALL: [Self; 4] = [Self::Hour1, Self::Day1, Self::Days7, Self::Never];

    fn label(self) -> &'static str {
        match self {
            Self::Hour1 => "1 hour",
            Self::Day1 => "1 day",
            Self::Days7 => "7 days",
            Self::Never => "Never",
        }
    }

    fn minutes(self) -> Option<u32> {
        match self {
            Self::Hour1 => Some(60),
            Self::Day1 => Some(60 * 24),
            Self::Days7 => Some(60 * 24 * 7),
            Self::Never => None,
        }
    }
}

#[derive(Clone)]
pub(super) struct CreatedInviteLink {
    pub invite: InviteInfo,
    pub url: String,
}

pub(super) struct RemoteUiState {
    pub open: bool,
    pub opened_at: Instant,
    pub focus: RemoteFocus,
    pub status: RemoteStatus,
    pub has_status: bool,
    pub loading: bool,
    pub serve_busy: bool,
    pub share_busy: bool,
    pub selected_session_id: Option<String>,
    pub session_picker_open: bool,
    pub invites: Vec<InviteInfo>,
    pub invites_loading: bool,
    pub creating_invite: bool,
    pub label_input: Entity<TextInput>,
    pub level: AccessLevel,
    pub expiry: InviteExpiry,
    pub created_link: Option<CreatedInviteLink>,
    pub confirm_revoke_id: Option<String>,
    pub copied_key: Option<(String, Instant)>,
    pub scroll: ScrollHandle,
}

impl RemoteUiState {
    pub fn new(label_input: Entity<TextInput>) -> Self {
        Self {
            open: false,
            opened_at: Instant::now(),
            focus: RemoteFocus::Serve,
            status: RemoteStatus::default(),
            has_status: false,
            loading: false,
            serve_busy: false,
            share_busy: false,
            selected_session_id: None,
            session_picker_open: false,
            invites: Vec::new(),
            invites_loading: false,
            creating_invite: false,
            label_input,
            level: AccessLevel::View,
            expiry: InviteExpiry::Day1,
            created_link: None,
            confirm_revoke_id: None,
            copied_key: None,
            scroll: ScrollHandle::new(),
        }
    }
}

#[derive(Clone)]
pub(super) struct RemoteSheetSnapshot {
    pub focus: RemoteFocus,
    pub status: RemoteStatus,
    pub has_status: bool,
    pub loading: bool,
    pub serve_busy: bool,
    pub share_busy: bool,
    pub selected_session_id: Option<String>,
    pub invites: Vec<InviteInfo>,
    pub invites_loading: bool,
    pub creating_invite: bool,
    pub level: AccessLevel,
    pub expiry: InviteExpiry,
    pub created_link: Option<CreatedInviteLink>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InviteCreateResult {
    invite: InviteInfo,
    token: String,
}

fn access_level_label(level: AccessLevel) -> &'static str {
    match level {
        AccessLevel::View => "View",
        AccessLevel::Chat => "Chat",
        AccessLevel::Drive => "Drive",
    }
}

fn access_level_description(level: AccessLevel) -> &'static str {
    match level {
        AccessLevel::View => "Read the session as it unfolds.",
        AccessLevel::Chat => "Send, steer, and schedule messages.",
        AccessLevel::Drive => "Send messages, stop turns, and answer approvals.",
    }
}

fn access_level_wire(level: AccessLevel) -> &'static str {
    match level {
        AccessLevel::View => "view",
        AccessLevel::Chat => "chat",
        AccessLevel::Drive => "drive",
    }
}

fn format_invite_expiry(expires_at: Option<&str>) -> String {
    let Some(iso) = expires_at else {
        return "Never expires".to_string();
    };
    let Some(secs) = super::devices::remaining_secs_until(iso) else {
        return "Expires soon".to_string();
    };
    if secs <= 0 {
        return "Expired".to_string();
    }
    let mins = (secs + 59) / 60;
    if mins < 60 {
        format!("Expires in {mins}m")
    } else if mins < 60 * 24 {
        let hrs = (mins + 30) / 60;
        format!("Expires in {hrs}h")
    } else {
        let days = (mins + 60 * 12) / (60 * 24);
        if days == 1 {
            "Expires in 1 day".to_string()
        } else {
            format!("Expires in {days} days")
        }
    }
}

fn build_invite_url(share_url: &str, token: &str) -> String {
    let base = share_url.trim_end_matches('/');
    format!("{base}#invite={token}")
}

fn tailscale_blocked_reason(ts: &crate::protocol::TailscaleStatus) -> Option<&str> {
    if let Some(problem) = ts.problem.as_deref().filter(|s| !s.trim().is_empty()) {
        return Some(problem);
    }
    if !ts.installed {
        return Some("Install Tailscale to use remote access.");
    }
    if !ts.running {
        return Some("Start and sign in to Tailscale to use remote access.");
    }
    None
}

impl TeaCodeApp {
    pub(super) fn remote_snapshot(&self) -> RemoteSheetSnapshot {
        RemoteSheetSnapshot {
            focus: self.remote_ui.focus,
            status: self.remote_ui.status.clone(),
            has_status: self.remote_ui.has_status,
            loading: self.remote_ui.loading,
            serve_busy: self.remote_ui.serve_busy,
            share_busy: self.remote_ui.share_busy,
            selected_session_id: self.remote_ui.selected_session_id.clone(),
            invites: self.remote_ui.invites.clone(),
            invites_loading: self.remote_ui.invites_loading,
            creating_invite: self.remote_ui.creating_invite,
            level: self.remote_ui.level,
            expiry: self.remote_ui.expiry,
            created_link: self.remote_ui.created_link.clone(),
        }
    }

    /// Open the Remote sheet focused on `focus`.
    pub(crate) fn open_remote_sheet(&mut self, focus: RemoteFocus, cx: &mut Context<Self>) {
        if !self.is_owner() {
            return;
        }
        self.context_menu = None;
        self.picker = None;
        self.macro_picker = None;
        self.cwd_picker = None;
        self.git_picker = None;
        self.devices_ui.open = false;

        self.remote_ui.open = true;
        self.remote_ui.opened_at = Instant::now();
        self.remote_ui.focus = focus;
        self.remote_ui.loading = true;
        self.remote_ui.session_picker_open = false;
        self.remote_ui.confirm_revoke_id = None;
        self.remote_ui.selected_session_id = self
            .remote_ui
            .status
            .share
            .session_id
            .clone()
            .or_else(|| self.active_session_id.clone())
            .or_else(|| self.sessions.first().map(|s| s.id.clone()));

        self.client.call("remote.status", "remote.status", json!({}));
        self.refresh_invites(cx);
        cx.notify();
    }

    pub(super) fn close_remote_sheet(&mut self, cx: &mut Context<Self>) {
        self.remote_ui.open = false;
        self.remote_ui.session_picker_open = false;
        self.remote_ui.confirm_revoke_id = None;
        self.remote_ui.created_link = None;
        cx.notify();
    }

    fn refresh_invites(&mut self, _cx: &mut Context<Self>) {
        self.remote_ui.invites_loading = true;
        self.client.call("invite.list", "invite.list", json!({}));
    }

    fn toggle_serve(&mut self, cx: &mut Context<Self>) {
        if self.remote_ui.serve_busy {
            return;
        }
        self.remote_ui.serve_busy = true;
        if self.remote_ui.status.serve.active {
            self.client.call("remote.serve.stop", "remote.serve.stop", json!({}));
        } else {
            self.client.call("remote.serve.start", "remote.serve.start", json!({}));
        }
        cx.notify();
    }

    fn start_share(&mut self, cx: &mut Context<Self>) {
        if self.remote_ui.share_busy {
            return;
        }
        let Some(session_id) = self
            .remote_ui
            .selected_session_id
            .clone()
            .or_else(|| self.active_session_id.clone())
        else {
            return;
        };
        self.remote_ui.share_busy = true;
        self.remote_ui.session_picker_open = false;
        self.client.call(
            "remote.share.start",
            "remote.share.start",
            json!({ "sessionId": session_id }),
        );
        cx.notify();
    }

    fn stop_share(&mut self, cx: &mut Context<Self>) {
        if self.remote_ui.share_busy {
            return;
        }
        self.remote_ui.share_busy = true;
        self.remote_ui.created_link = None;
        self.client.call("remote.share.stop", "remote.share.stop", json!({}));
        cx.notify();
    }

    fn create_invite(&mut self, cx: &mut Context<Self>) {
        if self.remote_ui.creating_invite {
            return;
        }
        let Some(session_id) = self.remote_ui.status.share.session_id.clone() else {
            return;
        };
        let label = self.remote_ui.label_input.read(cx).value().trim().to_string();
        let mut params = serde_json::Map::new();
        params.insert("sessionId".into(), json!(session_id));
        params.insert("level".into(), json!(access_level_wire(self.remote_ui.level)));
        if !label.is_empty() {
            params.insert("label".into(), json!(label));
        }
        if let Some(mins) = self.remote_ui.expiry.minutes() {
            params.insert("expiresInMinutes".into(), json!(mins));
        }
        self.remote_ui.creating_invite = true;
        self.client.call("invite.create", "invite.create", Value::Object(params));
        cx.notify();
    }

    fn update_invite_level(&mut self, id: String, level: AccessLevel, cx: &mut Context<Self>) {
        if let Some(inv) = self.remote_ui.invites.iter_mut().find(|i| i.id == id) {
            inv.level = level;
        }
        self.client.call(
            "invite.update",
            "invite.update",
            json!({ "id": id, "level": access_level_wire(level) }),
        );
        cx.notify();
    }

    fn revoke_invite(&mut self, id: String, cx: &mut Context<Self>) {
        self.remote_ui.confirm_revoke_id = None;
        self.remote_ui.invites.retain(|i| i.id != id);
        if self
            .remote_ui
            .created_link
            .as_ref()
            .is_some_and(|l| l.invite.id == id)
        {
            self.remote_ui.created_link = None;
        }
        self.client.call("invite.revoke", "invite.revoke", json!({ "id": id }));
        cx.notify();
    }

    pub(super) fn apply_remote_status(&mut self, status: RemoteStatus) {
        if let Some(sid) = status.share.session_id.clone() {
            self.remote_ui.selected_session_id = Some(sid);
        }
        if !status.share.active {
            self.remote_ui.created_link = None;
        }
        self.remote_ui.status = status;
        self.remote_ui.has_status = true;
        self.remote_ui.loading = false;
        self.remote_ui.serve_busy = false;
        self.remote_ui.share_busy = false;
    }

    pub(super) fn handle_remote_response(
        &mut self,
        tag: &str,
        result: Result<Value, String>,
        cx: &mut Context<Self>,
    ) {
        match result {
            Ok(val) => match tag {
                "remote.status"
                | "remote.serve.start"
                | "remote.serve.stop"
                | "remote.share.start"
                | "remote.share.stop" => {
                    if let Ok(status) = serde_json::from_value::<RemoteStatus>(val) {
                        self.apply_remote_status(status);
                    } else {
                        self.remote_ui.loading = false;
                        self.remote_ui.serve_busy = false;
                        self.remote_ui.share_busy = false;
                    }
                }
                "invite.list" => {
                    self.remote_ui.invites_loading = false;
                    if let Ok(list) = serde_json::from_value::<Vec<InviteInfo>>(val) {
                        self.remote_ui.invites = list;
                    }
                }
                "invite.create" => {
                    self.remote_ui.creating_invite = false;
                    if let Ok(res) = serde_json::from_value::<InviteCreateResult>(val) {
                        if let Some(share_url) = self.remote_ui.status.share.url.as_deref() {
                            let url = build_invite_url(share_url, &res.token);
                            self.remote_ui.created_link = Some(CreatedInviteLink {
                                invite: res.invite.clone(),
                                url,
                            });
                        }
                        if !self.remote_ui.invites.iter().any(|i| i.id == res.invite.id) {
                            self.remote_ui.invites.push(res.invite);
                        }
                        self.remote_ui.label_input.update(cx, |i, cx| i.clear(cx));
                    }
                }
                "invite.update" => {
                    if let Ok(inv) = serde_json::from_value::<InviteInfo>(val) {
                        if let Some(existing) =
                            self.remote_ui.invites.iter_mut().find(|i| i.id == inv.id)
                        {
                            *existing = inv;
                        }
                    }
                }
                "invite.revoke" => {}
                _ => {}
            },
            Err(err) => {
                match tag {
                    "remote.status" => {
                        self.remote_ui.loading = false;
                        // Avoid noisy error toasts on background startup probe.
                        if self.remote_ui.open {
                            self.toast(err, true, cx);
                        }
                    }
                    "remote.serve.start" | "remote.serve.stop" => {
                        self.remote_ui.serve_busy = false;
                        self.toast(err, true, cx);
                    }
                    "remote.share.start" | "remote.share.stop" => {
                        self.remote_ui.share_busy = false;
                        self.toast(err, true, cx);
                    }
                    "invite.list" => {
                        self.remote_ui.invites_loading = false;
                        if self.remote_ui.open {
                            self.toast(err, true, cx);
                        }
                    }
                    "invite.create" => {
                        self.remote_ui.creating_invite = false;
                        self.toast(err, true, cx);
                    }
                    _ => self.toast(err, true, cx),
                }
            }
        }
    }

    fn copied_recently(&self, key: &str) -> bool {
        self.remote_ui
            .copied_key
            .as_ref()
            .is_some_and(|(k, t)| k == key && t.elapsed() < Duration::from_secs(2))
    }

    fn session_title_for(&self, id: &str) -> String {
        self.sessions
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.title.clone())
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| id.to_string())
    }

    pub(super) fn render_remote_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.remote_ui.open {
            return None;
        }
        let presence = popover_open_presence(self.remote_ui.opened_at, &self.motion_live);
        let snap = self.remote_snapshot();
        Some(self.render_remote_sheet_panel(&snap, true, presence, cx))
    }

    pub(super) fn render_closing_remote_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.remote_track.closing(&self.motion_live)?;
        Some(self.render_remote_sheet_panel(&snap, false, presence, cx))
    }

    fn render_remote_sheet_panel(
        &self,
        snap: &RemoteSheetSnapshot,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let scrim_alpha = (0xa0 as f32 * presence).round().clamp(0.0, 255.0) as u32;
        let id_pfx = if live { "remote" } else { "remote-closing" };
        let ts = &snap.status.tailscale;
        let blocked = snap.has_status.then(|| tailscale_blocked_reason(ts)).flatten();

        let status_row = self.render_tailscale_status_row(snap, blocked, id_pfx);
        let tab_bar = self.render_remote_tabs(snap, live, id_pfx, cx);
        let body: AnyElement = match snap.focus {
            RemoteFocus::Serve => self.render_serve_section(snap, blocked.is_some(), live, id_pfx, cx),
            RemoteFocus::Share => self.render_share_section(snap, blocked.is_some(), live, id_pfx, cx),
        };

        deferred(
            div()
                .id(SharedString::from(format!("{id_pfx}-overlay")))
                .when(live, |d| d.occlude())
                .absolute()
                .top_0()
                .left_0()
                .size_full()
                .bg(gpui::rgba(scrim_alpha))
                .flex()
                .items_center()
                .justify_center()
                .when(live, |d| {
                    d.on_click(cx.listener(|this, _ev, _w, cx| {
                        this.close_remote_sheet(cx);
                    }))
                })
                .child(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-card")))
                        .relative()
                        .top(px((1.0 - presence) * -6.0))
                        .opacity(presence)
                        .w(px(scale::SHEET_W))
                        .max_h(px(scale::SHEET_MAX_H))
                        .p(px(18.0))
                        .rounded(px(scale::RADIUS_LG))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .gap(px(12.0))
                        .child(rim_light(0.09))
                        .when(live, |d| d.on_click(|_, _, cx| cx.stop_propagation()))
                        // Header
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(8.0))
                                        .child(icon(
                                            Icon::Broadcast,
                                            16.0,
                                            if snap.status.serve.active || snap.status.share.active {
                                                colors::ACCENT_LEAF()
                                            } else {
                                                colors::TEXT_SECONDARY()
                                            },
                                        ))
                                        .child(
                                            div()
                                                .text_size(px(15.0))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(colors::TEXT_PRIMARY())
                                                .child("Remote"),
                                        ),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-close")))
                                        .size(px(scale::CONTROL))
                                        .rounded(px(6.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .when(live, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| s.bg(colors::BG_HOVER()))
                                                .tooltip(tooltip("Close", Some("Esc")))
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.close_remote_sheet(cx);
                                                }))
                                        })
                                        .child(icon(Icon::X, 13.0, colors::TEXT_MUTED())),
                                ),
                        )
                        // Tailscale status row
                        .child(status_row)
                        // Serve / Share switcher
                        .child(tab_bar)
                        // Scrollable content body
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-scroll")))
                                .flex_1()
                                .min_h_0()
                                .overflow_y_scroll()
                                .when(live, |d| d.track_scroll(&self.remote_ui.scroll))
                                .child(body),
                        ),
                ),
        )
        .into_any_element()
    }

    fn render_tailscale_status_row(
        &self,
        snap: &RemoteSheetSnapshot,
        blocked: Option<&str>,
        _id_pfx: &str,
    ) -> AnyElement {
        if snap.loading && !snap.has_status {
            return div()
                .w_full()
                .px(px(12.0))
                .py(px(9.0))
                .rounded(px(8.0))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(icon(Icon::ArrowClockwise, 13.0, colors::TEXT_MUTED()))
                .child(
                    div()
                        .text_size(px(12.0))
                        .text_color(colors::TEXT_SECONDARY())
                        .child("Checking Tailscale…"),
                )
                .into_any_element();
        }

        if let Some(problem) = blocked {
            return div()
                .w_full()
                .px(px(12.0))
                .py(px(9.0))
                .rounded(px(8.0))
                .bg(tint(colors::ACCENT_AMBER(), 0.07))
                .border_1()
                .border_color(tint(colors::ACCENT_AMBER(), 0.30))
                .flex()
                .items_start()
                .gap(px(8.0))
                .child(
                    div()
                        .mt(px(1.5))
                        .flex_shrink_0()
                        .child(icon(Icon::Warning, 14.0, colors::ACCENT_AMBER())),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_size(px(12.0))
                        .line_height(px(17.0))
                        .text_color(colors::TEXT_PRIMARY())
                        .child(problem.to_string()),
                )
                .into_any_element();
        }

        let dns = snap.status.tailscale.dns_name.clone();
        div()
            .w_full()
            .px(px(12.0))
            .py(px(8.0))
            .rounded(px(8.0))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .items_center()
            .justify_between()
            .gap(px(10.0))
            .child(
                div()
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_SECONDARY())
                    .child("Tailscale"),
            )
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .font_family(MONO_FONT)
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_PRIMARY())
                    .child(dns.unwrap_or_else(|| "Ready".to_string())),
            )
            .into_any_element()
    }

    fn render_remote_tabs(
        &self,
        snap: &RemoteSheetSnapshot,
        live: bool,
        id_pfx: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let tab = |which: RemoteFocus, idle_label: &'static str, live_label: &'static str, is_live: bool, id: &'static str| {
            let selected = snap.focus == which;
            div()
                .id(SharedString::from(format!("{id_pfx}-{id}")))
                .flex_1()
                .py(px(6.0))
                .px(px(10.0))
                .rounded(px(6.0))
                .bg(if selected {
                    colors::BG_ELEVATED()
                } else {
                    gpui::rgba(0x00000000)
                })
                .border_1()
                .border_color(if selected {
                    colors::BORDER_STRONG()
                } else {
                    gpui::rgba(0x00000000)
                })
                .flex()
                .items_center()
                .justify_center()
                .gap(px(6.0))
                .text_size(px(12.5))
                .font_weight(if selected || is_live {
                    FontWeight::MEDIUM
                } else {
                    FontWeight::NORMAL
                })
                .text_color(if selected {
                    colors::TEXT_PRIMARY()
                } else if is_live {
                    colors::ACCENT_LEAF()
                } else {
                    colors::TEXT_SECONDARY()
                })
                .when(live && !selected, |d| {
                    d.cursor_pointer()
                        .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.remote_ui.focus = which;
                            this.remote_ui.session_picker_open = false;
                            cx.notify();
                        }))
                })
                .when(is_live, |d| {
                    d.child(icon(Icon::Broadcast, 12.5, colors::ACCENT_LEAF()))
                })
                .child(if is_live { live_label } else { idle_label })
        };

        div()
            .w_full()
            .p(px(3.0))
            .rounded(px(8.0))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .items_center()
            .gap(px(3.0))
            .child(tab(RemoteFocus::Serve, "Serve", "Serving", snap.status.serve.active, "tab-serve"))
            .child(tab(RemoteFocus::Share, "Share", "Sharing", snap.status.share.active, "tab-share"))
            .into_any_element()
    }

    fn render_serve_section(
        &self,
        snap: &RemoteSheetSnapshot,
        blocked: bool,
        live: bool,
        id_pfx: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let serving = snap.status.serve.active;
        let https_blocked = snap.status.tailscale.https_enabled == Some(false);
        let can_toggle = !snap.serve_busy && (serving || (!blocked && !https_blocked && snap.has_status));
        let serve_url = snap.status.serve.url.clone();
        let copied_serve = self.copied_recently("serve-url");

        div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(12.0))
            // Toggle card
            .child(
                div()
                    .w_full()
                    .p(px(14.0))
                    .rounded(px(9.0))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if serving {
                        tint(colors::ACCENT_LEAF(), 0.28)
                    } else {
                        colors::BORDER_SUBTLE()
                    })
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(3.0))
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child("Serve on your tailnet"),
                            )
                            .child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child("Reach your sessions from your phone and other devices"),
                            ),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("{id_pfx}-serve-toggle")))
                            .flex_shrink_0()
                            .px(px(12.0))
                            .py(px(6.0))
                            .rounded(px(7.0))
                            .bg(if serving {
                                colors::BG_ELEVATED()
                            } else if can_toggle {
                                tint(colors::ACCENT_LEAF(), 0.16)
                            } else {
                                colors::BG_ELEVATED()
                            })
                            .border_1()
                            .border_color(if serving {
                                colors::BORDER_STRONG()
                            } else if can_toggle {
                                tint(colors::ACCENT_LEAF(), 0.42)
                            } else {
                                colors::BORDER_SUBTLE()
                            })
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(if serving {
                                colors::TEXT_PRIMARY()
                            } else if can_toggle {
                                colors::ACCENT_LEAF()
                            } else {
                                colors::TEXT_MUTED()
                            })
                            .when(live && can_toggle, |d| {
                                d.cursor_pointer()
                                    .hover(|s| {
                                        if serving {
                                            s.bg(colors::BG_HOVER())
                                        } else {
                                            s.bg(tint(colors::ACCENT_LEAF(), 0.25))
                                        }
                                    })
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.toggle_serve(cx);
                                    }))
                            })
                            .child(if snap.serve_busy {
                                if serving { "Stopping…" } else { "Starting…" }
                            } else if serving {
                                "Stop serving"
                            } else {
                                "Start serving"
                            }),
                    ),
            )
            // URL + QR card when active
            .when_some(
                serving.then_some(serve_url).flatten(),
                |d, url| {
                    let qr_el = qr::render_qr(&url, 152.0);
                    let url_copy = url.clone();
                    d.child(
                        div()
                            .w_full()
                            .p(px(14.0))
                            .rounded(px(9.0))
                            .bg(colors::BG_SURFACE())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .flex()
                            .items_center()
                            .gap(px(14.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .flex()
                                    .flex_col()
                                    .gap(px(8.0))
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(colors::TEXT_SECONDARY())
                                            .child("Tailnet URL"),
                                    )
                                    .child(
                                        div()
                                            .w_full()
                                            .min_w_0()
                                            .px(px(9.0))
                                            .py(px(6.0))
                                            .rounded(px(6.0))
                                            .bg(colors::BG_ELEVATED())
                                            .border_1()
                                            .border_color(colors::BORDER_SUBTLE())
                                            .font_family(MONO_FONT)
                                            .text_size(px(11.5))
                                            .text_color(colors::TEXT_PRIMARY())
                                            .truncate()
                                            .child(url),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(8.0))
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!("{id_pfx}-serve-copy")))
                                                    .px(px(10.0))
                                                    .py(px(5.0))
                                                    .rounded(px(6.0))
                                                    .bg(colors::BG_ELEVATED())
                                                    .border_1()
                                                    .border_color(colors::BORDER_STRONG())
                                                    .flex()
                                                    .items_center()
                                                    .gap(px(5.0))
                                                    .text_size(px(12.0))
                                                    .text_color(colors::TEXT_PRIMARY())
                                                    .when(live, |d| {
                                                        d.cursor_pointer()
                                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                                this.remote_ui.copied_key =
                                                                    Some(("serve-url".to_string(), Instant::now()));
                                                                this.copy_with_toast(
                                                                    url_copy.clone(),
                                                                    "tailnet URL",
                                                                    cx,
                                                                );
                                                            }))
                                                    })
                                                    .child(icon(
                                                        if copied_serve { Icon::Check } else { Icon::Copy },
                                                        12.5,
                                                        if copied_serve {
                                                            colors::ACCENT_GREEN()
                                                        } else {
                                                            colors::TEXT_SECONDARY()
                                                        },
                                                    ))
                                                    .child(if copied_serve { "Copied" } else { "Copy URL" }),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .text_color(colors::TEXT_MUTED())
                                            .child("Open Devices to pair a phone with a QR code"),
                                    ),
                            )
                            .children(qr_el),
                    )
                },
            )
            .into_any_element()
    }

    fn render_share_section(
        &self,
        snap: &RemoteSheetSnapshot,
        blocked: bool,
        live: bool,
        id_pfx: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let sharing = snap.status.share.active;
        let funnel_blocked = !blocked && snap.has_status && snap.status.tailscale.funnel_allowed == Some(false);
        let target_session_id = if sharing {
            snap.status.share.session_id.clone()
        } else {
            snap.selected_session_id
                .clone()
                .or_else(|| self.active_session_id.clone())
                .or_else(|| self.sessions.first().map(|s| s.id.clone()))
        };
        let target_title = target_session_id
            .as_deref()
            .map(|id| self.session_title_for(id))
            .unwrap_or_else(|| "No session selected".to_string());
        let can_start = !snap.share_busy
            && !blocked
            && !funnel_blocked
            && snap.has_status
            && target_session_id.is_some();
        let share_url = snap.status.share.url.clone();
        let copied_share = self.copied_recently("share-url");

        let mut col = div().w_full().flex().flex_col().gap(px(12.0));

        // Funnel warning if tailscale is otherwise ready
        if funnel_blocked && !sharing {
            col = col.child(
                div()
                    .w_full()
                    .px(px(12.0))
                    .py(px(8.0))
                    .rounded(px(8.0))
                    .bg(tint(colors::ACCENT_AMBER(), 0.07))
                    .border_1()
                    .border_color(tint(colors::ACCENT_AMBER(), 0.28))
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_PRIMARY())
                    .child("Enable Tailscale Funnel to share a session publicly."),
            );
        }

        // Session + Start/Stop card
        let picker_open = live && !sharing && self.remote_ui.session_picker_open;
        let can_pick_session = live && !sharing && self.sessions.len() > 1;
        col = col.child(
            div()
                .w_full()
                .p(px(14.0))
                .rounded(px(9.0))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(if sharing {
                    tint(colors::ACCENT_LEAF(), 0.28)
                } else {
                    colors::BORDER_SUBTLE()
                })
                .flex()
                .flex_col()
                .gap(px(10.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .flex()
                                .flex_col()
                                .gap(px(4.0))
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::TEXT_SECONDARY())
                                        .child(if sharing { "Sharing session" } else { "Session to share" }),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-session-select")))
                                        .w_full()
                                        .px(px(9.0))
                                        .py(px(5.5))
                                        .rounded(px(6.0))
                                        .bg(colors::BG_ELEVATED())
                                        .border_1()
                                        .border_color(if picker_open {
                                            colors::BORDER_STRONG()
                                        } else {
                                            colors::BORDER_SUBTLE()
                                        })
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .gap(px(6.0))
                                        .when(can_pick_session, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| s.bg(colors::BG_HOVER()))
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.remote_ui.session_picker_open =
                                                        !this.remote_ui.session_picker_open;
                                                    cx.notify();
                                                }))
                                        })
                                        .child(
                                            div()
                                                .flex_1()
                                                .min_w_0()
                                                .truncate()
                                                .text_size(px(12.5))
                                                .text_color(if target_session_id.is_some() {
                                                    colors::TEXT_PRIMARY()
                                                } else {
                                                    colors::TEXT_MUTED()
                                                })
                                                .child(target_title),
                                        )
                                        .when(can_pick_session, |d| {
                                            d.child(icon(
                                                if picker_open { Icon::CaretUp } else { Icon::CaretDown },
                                                12.0,
                                                colors::TEXT_MUTED(),
                                            ))
                                        }),
                                ),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-share-toggle")))
                                .flex_shrink_0()
                                .mt(px(16.0))
                                .px(px(12.0))
                                .py(px(6.0))
                                .rounded(px(7.0))
                                .bg(if sharing {
                                    colors::BG_ELEVATED()
                                } else if can_start {
                                    tint(colors::ACCENT_LEAF(), 0.16)
                                } else {
                                    colors::BG_ELEVATED()
                                })
                                .border_1()
                                .border_color(if sharing {
                                    colors::BORDER_STRONG()
                                } else if can_start {
                                    tint(colors::ACCENT_LEAF(), 0.42)
                                } else {
                                    colors::BORDER_SUBTLE()
                                })
                                .text_size(px(12.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(if sharing {
                                    colors::TEXT_PRIMARY()
                                } else if can_start {
                                    colors::ACCENT_LEAF()
                                } else {
                                    colors::TEXT_MUTED()
                                })
                                .when(live && (sharing || can_start) && !snap.share_busy, |d| {
                                    d.cursor_pointer()
                                        .hover(|s| {
                                            if sharing {
                                                s.bg(colors::BG_HOVER())
                                            } else {
                                                s.bg(tint(colors::ACCENT_LEAF(), 0.25))
                                            }
                                        })
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            if sharing {
                                                this.stop_share(cx);
                                            } else {
                                                this.start_share(cx);
                                            }
                                        }))
                                })
                                .child(if snap.share_busy {
                                    if sharing { "Stopping…" } else { "Starting…" }
                                } else if sharing {
                                    "Stop sharing"
                                } else {
                                    "Start sharing"
                                }),
                        ),
                )
                // Inline session picker dropdown
                .when(picker_open, |d| {
                    d.child(
                        div()
                            .id(SharedString::from(format!("{id_pfx}-session-list")))
                            .w_full()
                            .max_h(px(140.0))
                            .overflow_y_scroll()
                            .p(px(4.0))
                            .rounded(px(7.0))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_STRONG())
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .children(self.sessions.iter().map(|s| {
                                let sid = s.id.clone();
                                let is_selected = target_session_id.as_deref() == Some(s.id.as_str());
                                let title = if s.title.trim().is_empty() {
                                    s.id.clone()
                                } else {
                                    s.title.clone()
                                };
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-pick-{}", s.id)))
                                    .w_full()
                                    .px(px(8.0))
                                    .py(px(5.0))
                                    .rounded(px(5.0))
                                    .bg(if is_selected {
                                        colors::BG_ACTIVE()
                                    } else {
                                        gpui::rgba(0x00000000)
                                    })
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(8.0))
                                    .cursor_pointer()
                                    .hover(|st| st.bg(colors::BG_HOVER()))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.remote_ui.selected_session_id = Some(sid.clone());
                                        this.remote_ui.session_picker_open = false;
                                        cx.notify();
                                    }))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .truncate()
                                            .text_size(px(12.0))
                                            .text_color(colors::TEXT_PRIMARY())
                                            .child(title),
                                    )
                                    .when(is_selected, |el| {
                                        el.child(icon(Icon::Check, 12.0, colors::ACCENT_LEAF()))
                                    })
                            })),
                    )
                })
                // Public URL row when sharing
                .when_some(sharing.then_some(share_url).flatten(), |d, url| {
                    let url_copy = url.clone();
                    d.child(
                        div()
                            .pt(px(8.0))
                            .border_t_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .px(px(9.0))
                                    .py(px(5.5))
                                    .rounded(px(6.0))
                                    .bg(colors::BG_ELEVATED())
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .font_family(MONO_FONT)
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .truncate()
                                    .child(url),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-share-copy")))
                                    .flex_shrink_0()
                                    .px(px(9.0))
                                    .py(px(5.5))
                                    .rounded(px(6.0))
                                    .bg(colors::BG_ELEVATED())
                                    .border_1()
                                    .border_color(colors::BORDER_STRONG())
                                    .flex()
                                    .items_center()
                                    .gap(px(5.0))
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_PRIMARY())
                                    .when(live, |el| {
                                        el.cursor_pointer()
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.remote_ui.copied_key =
                                                    Some(("share-url".to_string(), Instant::now()));
                                                this.copy_with_toast(
                                                    url_copy.clone(),
                                                    "public URL",
                                                    cx,
                                                );
                                            }))
                                    })
                                    .child(icon(
                                        if copied_share { Icon::Check } else { Icon::Copy },
                                        12.0,
                                        if copied_share {
                                            colors::ACCENT_GREEN()
                                        } else {
                                            colors::TEXT_SECONDARY()
                                        },
                                    ))
                                    .child(if copied_share { "Copied" } else { "Copy" }),
                            ),
                    )
                }),
        );

        // Invite screen when sharing is active
        if sharing {
            if let Some(created) = &snap.created_link {
                col = col.child(self.render_created_invite_card(created, live, id_pfx, cx));
            }
            col = col.child(self.render_create_invite_card(snap, live, id_pfx, cx));
            col = col.child(self.render_invites_list(
                snap,
                target_session_id.as_deref(),
                live,
                id_pfx,
                cx,
            ));
        }

        col.into_any_element()
    }

    fn render_created_invite_card(
        &self,
        created: &CreatedInviteLink,
        live: bool,
        id_pfx: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let copied = self.copied_recently("created-invite");
        let url_copy = created.url.clone();
        let qr_el = qr::render_qr(&created.url, 152.0);
        let label_text = created
            .invite
            .label
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("New invite");

        div()
            .w_full()
            .p(px(14.0))
            .rounded(px(9.0))
            .bg(tint(colors::ACCENT_LEAF(), 0.05))
            .border_1()
            .border_color(tint(colors::ACCENT_LEAF(), 0.35))
            .flex()
            .items_center()
            .gap(px(14.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(12.5))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(format!(
                                        "{label_text} · {}",
                                        access_level_label(created.invite.level)
                                    )),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_MUTED())
                                    .child("Shown once"),
                            ),
                    )
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .px(px(9.0))
                            .py(px(6.0))
                            .rounded(px(6.0))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .font_family(MONO_FONT)
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_PRIMARY())
                            .truncate()
                            .child(created.url.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-copy-invite")))
                                    .px(px(10.0))
                                    .py(px(5.0))
                                    .rounded(px(6.0))
                                    .bg(tint(colors::ACCENT_LEAF(), 0.16))
                                    .border_1()
                                    .border_color(tint(colors::ACCENT_LEAF(), 0.42))
                                    .flex()
                                    .items_center()
                                    .gap(px(5.0))
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::ACCENT_LEAF())
                                    .when(live, |d| {
                                        d.cursor_pointer()
                                            .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.25)))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.remote_ui.copied_key = Some((
                                                    "created-invite".to_string(),
                                                    Instant::now(),
                                                ));
                                                this.copy_with_toast(
                                                    url_copy.clone(),
                                                    "invite link",
                                                    cx,
                                                );
                                            }))
                                    })
                                    .child(icon(
                                        if copied { Icon::Check } else { Icon::Copy },
                                        12.5,
                                        if copied {
                                            colors::ACCENT_GREEN()
                                        } else {
                                            colors::ACCENT_LEAF()
                                        },
                                    ))
                                    .child(if copied { "Copied" } else { "Copy link" }),
                            )
                            .child(
                                toolbar_button(
                                    if live {
                                        "remote-invite-done"
                                    } else {
                                        "remote-closing-invite-done"
                                    },
                                    "Done",
                                )
                                .when(live, |d| {
                                    d.on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.remote_ui.created_link = None;
                                        cx.notify();
                                    }))
                                }),
                            ),
                    ),
            )
            .children(qr_el)
            .into_any_element()
    }

    fn render_create_invite_card(
        &self,
        snap: &RemoteSheetSnapshot,
        live: bool,
        id_pfx: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let levels = [AccessLevel::View, AccessLevel::Chat, AccessLevel::Drive];
        let show_agent_warning = matches!(snap.level, AccessLevel::Chat | AccessLevel::Drive);

        div()
            .w_full()
            .p(px(14.0))
            .rounded(px(9.0))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .text_size(px(12.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(colors::TEXT_PRIMARY())
                    .child("Create an invite"),
            )
            // Optional label
            .child(
                div()
                    .w_full()
                    .px(px(9.0))
                    .py(px(5.0))
                    .rounded(px(6.0))
                    .bg(colors::BG_ELEVATED())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .child(self.remote_ui.label_input.clone()),
            )
            // Access level segmented control + description + warning
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .w_full()
                            .p(px(2.5))
                            .rounded(px(7.0))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .flex()
                            .items_center()
                            .gap(px(2.0))
                            .children(levels.into_iter().map(|lvl| {
                                let selected = snap.level == lvl;
                                div()
                                    .id(SharedString::from(format!(
                                        "{id_pfx}-lvl-{}",
                                        access_level_wire(lvl)
                                    )))
                                    .flex_1()
                                    .py(px(5.0))
                                    .rounded(px(5.0))
                                    .bg(if selected {
                                        colors::BG_ACTIVE()
                                    } else {
                                        gpui::rgba(0x00000000)
                                    })
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(12.0))
                                    .font_weight(if selected {
                                        FontWeight::MEDIUM
                                    } else {
                                        FontWeight::NORMAL
                                    })
                                    .text_color(if selected {
                                        colors::TEXT_PRIMARY()
                                    } else {
                                        colors::TEXT_SECONDARY()
                                    })
                                    .when(live && !selected, |d| {
                                        d.cursor_pointer()
                                            .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.remote_ui.level = lvl;
                                                cx.notify();
                                            }))
                                    })
                                    .child(access_level_label(lvl))
                            })),
                    )
                    .child(
                        div()
                            .text_size(px(11.5))
                            .text_color(colors::TEXT_MUTED())
                            .child(access_level_description(snap.level)),
                    )
                    .when(show_agent_warning, |d| {
                        d.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .text_size(px(11.5))
                                .text_color(colors::ACCENT_AMBER())
                                .child(icon(Icon::Warning, 12.5, colors::ACCENT_AMBER()))
                                .child(INVITE_AGENT_WARNING),
                        )
                    }),
            )
            // Expiry pills + Create button
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .children(InviteExpiry::ALL.into_iter().map(|exp| {
                                let selected = snap.expiry == exp;
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-exp-{}", exp.label())))
                                    .px(px(8.0))
                                    .py(px(4.5))
                                    .rounded(px(6.0))
                                    .bg(if selected {
                                        colors::BG_ACTIVE()
                                    } else {
                                        colors::BG_ELEVATED()
                                    })
                                    .border_1()
                                    .border_color(if selected {
                                        colors::BORDER_STRONG()
                                    } else {
                                        colors::BORDER_SUBTLE()
                                    })
                                    .text_size(px(11.5))
                                    .text_color(if selected {
                                        colors::TEXT_PRIMARY()
                                    } else {
                                        colors::TEXT_SECONDARY()
                                    })
                                    .when(live && !selected, |d| {
                                        d.cursor_pointer()
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.remote_ui.expiry = exp;
                                                cx.notify();
                                            }))
                                    })
                                    .child(exp.label())
                            })),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("{id_pfx}-create-invite")))
                            .flex_shrink_0()
                            .px(px(12.0))
                            .py(px(5.5))
                            .rounded(px(7.0))
                            .bg(tint(colors::ACCENT_LEAF(), 0.16))
                            .border_1()
                            .border_color(tint(colors::ACCENT_LEAF(), 0.42))
                            .text_size(px(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::ACCENT_LEAF())
                            .when(live && !snap.creating_invite, |d| {
                                d.cursor_pointer()
                                    .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.25)))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.create_invite(cx);
                                    }))
                            })
                            .child(if snap.creating_invite {
                                "Creating…"
                            } else {
                                "Create invite"
                            }),
                    ),
            )
            .into_any_element()
    }

    fn render_invites_list(
        &self,
        snap: &RemoteSheetSnapshot,
        session_id: Option<&str>,
        live: bool,
        id_pfx: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let filtered: Vec<&InviteInfo> = snap
            .invites
            .iter()
            .filter(|i| session_id.is_none_or(|sid| i.session_id == sid))
            .collect();

        let rows: Vec<AnyElement> = filtered
            .into_iter()
            .map(|inv| {
                let is_confirming =
                    live && self.remote_ui.confirm_revoke_id.as_deref() == Some(inv.id.as_str());
                let inv_id_revoke = inv.id.clone();
                let inv_id_confirm = inv.id.clone();
                let title = inv
                    .label
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Invite")
                    .to_string();
                let expiry_text = format_invite_expiry(inv.expires_at.as_deref());

                let guests_line: AnyElement = if inv.online.is_empty() {
                    div()
                        .text_size(px(11.5))
                        .text_color(colors::TEXT_MUTED())
                        .child(format!("No guests connected · {expiry_text}"))
                        .into_any_element()
                } else {
                    let chips: Vec<AnyElement> = inv
                        .online
                        .iter()
                        .map(|name| {
                            let initial = name
                                .trim()
                                .chars()
                                .next()
                                .map(|c| c.to_uppercase().to_string())
                                .unwrap_or_else(|| "?".to_string());
                            div()
                                .flex()
                                .items_center()
                                .gap(px(4.5))
                                .pl(px(2.0))
                                .pr(px(6.5))
                                .py(px(1.5))
                                .rounded(px(5.0))
                                .bg(colors::BG_ELEVATED())
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .child(
                                    div()
                                        .size(px(15.0))
                                        .rounded(px(3.5))
                                        .bg(tint(colors::ACCENT_LEAF(), 0.16))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .text_size(px(9.5))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(colors::ACCENT_LEAF())
                                        .child(initial),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.0))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child(name.clone()),
                                )
                                .into_any_element()
                        })
                        .collect();
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap(px(5.0))
                        .min_w_0()
                        .children(chips)
                        .child(
                            div()
                                .flex_shrink_0()
                                .text_size(px(11.5))
                                .text_color(colors::TEXT_MUTED())
                                .child(format!("Connected · {expiry_text}")),
                        )
                        .into_any_element()
                };

                let right_controls: AnyElement = if is_confirming {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-inv-cancel-{}", inv.id)))
                                .px(px(8.0))
                                .py(px(4.0))
                                .rounded(px(5.0))
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .text_size(px(11.5))
                                .text_color(colors::TEXT_SECONDARY())
                                .cursor_pointer()
                                .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.remote_ui.confirm_revoke_id = None;
                                    cx.notify();
                                }))
                                .child("Cancel"),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-inv-confirm-{}", inv.id)))
                                .px(px(9.0))
                                .py(px(4.0))
                                .rounded(px(5.0))
                                .bg(colors::ACCENT_RED())
                                .text_size(px(11.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::BG_VOID())
                                .cursor_pointer()
                                .hover(|s| s.bg(gpui::rgb(0xef4444)))
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.revoke_invite(inv_id_confirm.clone(), cx);
                                }))
                                .child("Revoke"),
                        )
                        .into_any_element()
                } else {
                    let levels = [AccessLevel::View, AccessLevel::Chat, AccessLevel::Drive];
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(
                            div()
                                .p(px(2.0))
                                .rounded(px(6.0))
                                .bg(colors::BG_ELEVATED())
                                .border_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .flex()
                                .items_center()
                                .gap(px(1.5))
                                .children(levels.into_iter().map(|lvl| {
                                    let active = inv.level == lvl;
                                    let id_for_click = inv.id.clone();
                                    div()
                                        .id(SharedString::from(format!(
                                            "{id_pfx}-inv-{}-{}",
                                            inv.id,
                                            access_level_wire(lvl)
                                        )))
                                        .px(px(6.5))
                                        .py(px(3.0))
                                        .rounded(px(4.0))
                                        .bg(if active {
                                            colors::BG_ACTIVE()
                                        } else {
                                            gpui::rgba(0x00000000)
                                        })
                                        .text_size(px(11.0))
                                        .font_weight(if active {
                                            FontWeight::MEDIUM
                                        } else {
                                            FontWeight::NORMAL
                                        })
                                        .text_color(if active {
                                            colors::TEXT_PRIMARY()
                                        } else {
                                            colors::TEXT_MUTED()
                                        })
                                        .when(live && !active, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    this.update_invite_level(
                                                        id_for_click.clone(),
                                                        lvl,
                                                        cx,
                                                    );
                                                }))
                                        })
                                        .child(access_level_label(lvl))
                                })),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-inv-rev-{}", inv.id)))
                                .size(px(26.0))
                                .rounded(px(6.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .when(live, |d| {
                                    d.cursor_pointer()
                                        .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.14)))
                                        .tooltip(tooltip("Revoke invite", None))
                                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                                            this.remote_ui.confirm_revoke_id =
                                                Some(inv_id_revoke.clone());
                                            cx.notify();
                                        }))
                                })
                                .child(icon(Icon::Trash, 13.0, colors::TEXT_MUTED())),
                        )
                        .into_any_element()
                };

                div()
                    .id(SharedString::from(format!("{id_pfx}-inv-{}", inv.id)))
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(8.0))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if is_confirming {
                        tint(colors::ACCENT_RED(), 0.35)
                    } else {
                        colors::BORDER_SUBTLE()
                    })
                    .flex()
                    .items_center()
                    .justify_between()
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
                                    .child(title),
                            )
                            .child(guests_line),
                    )
                    .child(right_controls)
                    .into_any_element()
            })
            .collect();

        div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .text_size(px(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(colors::TEXT_MUTED())
                    .child("Active invites"),
            )
            .child(if rows.is_empty() {
                div()
                    .py(px(12.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(if snap.invites_loading {
                        "Loading…"
                    } else {
                        "No active invites"
                    })
                    .into_any_element()
            } else {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .children(rows)
                    .into_any_element()
            })
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::TailscaleStatus;

    #[test]
    fn invite_url_strips_trailing_slash() {
        assert_eq!(
            build_invite_url("https://box.tail1234.ts.net:8443/", "tok123"),
            "https://box.tail1234.ts.net:8443#invite=tok123"
        );
        assert_eq!(
            build_invite_url("https://box.tail1234.ts.net:8443", "tok123"),
            "https://box.tail1234.ts.net:8443#invite=tok123"
        );
    }

    #[test]
    fn tailscale_blocked_reason_prefers_daemon_problem_line() {
        let ts = TailscaleStatus {
            installed: true,
            running: true,
            dns_name: Some("box.ts.net".into()),
            https_enabled: Some(false),
            funnel_allowed: Some(false),
            problem: Some("Turn on HTTPS certificates in the Tailscale admin console.".into()),
        };
        assert_eq!(
            tailscale_blocked_reason(&ts),
            Some("Turn on HTTPS certificates in the Tailscale admin console.")
        );

        let ready = TailscaleStatus {
            installed: true,
            running: true,
            dns_name: Some("box.ts.net".into()),
            https_enabled: Some(true),
            funnel_allowed: Some(true),
            problem: None,
        };
        assert_eq!(tailscale_blocked_reason(&ready), None);
    }

    #[test]
    fn invite_expiry_minutes_match_options() {
        assert_eq!(InviteExpiry::Hour1.minutes(), Some(60));
        assert_eq!(InviteExpiry::Day1.minutes(), Some(1440));
        assert_eq!(InviteExpiry::Days7.minutes(), Some(10080));
        assert_eq!(InviteExpiry::Never.minutes(), None);
    }
}
