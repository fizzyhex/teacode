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
    expiry_words(secs)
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
        let id_pfx = if live { "remote" } else { "remote-closing" };
        let ts = &snap.status.tailscale;
        let blocked = snap.has_status.then(|| tailscale_blocked_reason(ts)).flatten();

        let status_row = self.render_tailscale_status_row(snap, blocked, id_pfx);
        let tab_bar = self.render_remote_tabs(snap, live, id_pfx, cx);
        let body: AnyElement = match snap.focus {
            RemoteFocus::Serve => self.render_serve_section(snap, blocked.is_some(), live, id_pfx, cx),
            RemoteFocus::Share => self.render_share_section(snap, blocked.is_some(), live, id_pfx, cx),
        };
        let header = sheet_header(
            id_pfx,
            icon(
                Icon::Broadcast,
                scale::ICON_LG,
                if snap.status.serve.active || snap.status.share.active {
                    colors::ACCENT_GREEN()
                } else {
                    colors::TEXT_SECONDARY()
                },
            )
            .into_any_element(),
            "Remote",
            live,
            cx.listener(|this, _ev, _w, cx| this.close_remote_sheet(cx)),
        );
        let scroll = div()
            .id(SharedString::from(format!("{id_pfx}-scroll")))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .when(live, |d| d.scroll_with(&self.remote_ui.scroll, &crate::scroll::area("remote-sheet").ctl))
            .child(body);
        self.sheet_frame(
            id_pfx,
            live,
            presence,
            cx.listener(|this, _ev, _w, cx| this.close_remote_sheet(cx)),
            vec![header, status_row, tab_bar, scroll.into_any_element()],
        )
    }

    fn render_tailscale_status_row(
        &self,
        snap: &RemoteSheetSnapshot,
        blocked: Option<&str>,
        _id_pfx: &str,
    ) -> AnyElement {
        let row = || {
            div()
                .w_full()
                .min_h(px(36.0))
                .px(px(12.0))
                .py(px(8.0))
                .rounded(px(scale::RADIUS_CARD))
                .border_1()
                .flex()
                .items_center()
                .gap(px(8.0))
        };
        if snap.loading && !snap.has_status {
            return row()
                .bg(colors::BG_SURFACE())
                .border_color(colors::BORDER_SUBTLE())
                .child(icon(Icon::ArrowClockwise, scale::ICON_SM, colors::TEXT_MUTED()))
                .child(div().text_size(px(12.0)).text_color(colors::TEXT_SECONDARY()).child("Checking Tailscale…"))
                .into_any_element();
        }
        if let Some(problem) = blocked {
            return row()
                .items_start()
                .bg(tint(colors::ACCENT_AMBER(), 0.07))
                .border_color(tint(colors::ACCENT_AMBER(), 0.30))
                .child(div().mt(px(2.0)).flex_shrink_0().child(icon(Icon::Warning, scale::ICON, colors::ACCENT_AMBER())))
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
        row()
            .justify_between()
            .bg(colors::BG_SURFACE())
            .border_color(colors::BORDER_SUBTLE())
            .child(div().text_size(px(12.0)).text_color(colors::TEXT_SECONDARY()).child("Tailscale"))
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
            segment(SharedString::from(format!("{id_pfx}-{id}")), selected, live)
                .flex_1()
                .when(is_live && !selected, |d| d.text_color(colors::ACCENT_GREEN()))
                .when(live && !selected, |d| {
                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                        this.remote_ui.focus = which;
                        this.remote_ui.session_picker_open = false;
                        cx.notify();
                    }))
                })
                .when(is_live, |d| d.child(icon(Icon::Broadcast, scale::ICON_SM, colors::ACCENT_GREEN())))
                .child(if is_live { live_label } else { idle_label })
        };
        segmented_track()
            .w_full()
            .child(tab(RemoteFocus::Serve, "Serve", "Serving", snap.status.serve.active, "tab-serve"))
            .child(tab(RemoteFocus::Share, "Share", "Sharing", snap.status.share.active, "tab-share"))
            .into_any_element()
    }

    /// A read-only value in a 32px field (a URL), with a copy button beside it.
    fn copy_field(&self, id: String, value: String, key: &'static str, what: &'static str, live: bool, cx: &mut Context<Self>) -> AnyElement {
        let copied = self.copied_recently(key);
        let text = value.clone();
        div()
            .w_full()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .h(px(scale::CONTROL_LG))
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .rounded(px(scale::RADIUS))
                    .bg(colors::BG_ELEVATED())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .font_family(MONO_FONT)
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_PRIMARY())
                    .child(div().min_w_0().truncate().child(value)),
            )
            .child(
                sheet_button(
                    id,
                    Some(if copied { Icon::Check } else { Icon::Copy }),
                    if copied { "Copied" } else { "Copy" },
                    ActionTone::Secondary,
                    live,
                )
                .when(live, |d| {
                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                        this.remote_ui.copied_key = Some((key.to_string(), Instant::now()));
                        this.copy_with_toast(text.clone(), what, cx);
                    }))
                }),
            )
            .into_any_element()
    }

    /// A sheet card: surface, subtle border (leaf while live), 14px padding.
    fn sheet_card(active: bool) -> crate::widgets::HoverDiv {
        div()
            .w_full()
            .p(px(14.0))
            .rounded(px(scale::RADIUS_CARD))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(if active { tint(colors::ACCENT_GREEN(), 0.28) } else { colors::BORDER_SUBTLE() })
            .flex()
            .flex_col()
            .gap(px(10.0))
    }

    /// Title and one line of explanation, left of a card's action.
    fn card_heading(title: impl Into<SharedString>, detail: impl Into<SharedString>) -> crate::widgets::HoverDiv {
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(2.0))
            .child(div().text_size(px(13.0)).font_weight(FontWeight::MEDIUM).text_color(colors::TEXT_PRIMARY()).child(title.into()))
            .child(div().text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(detail.into()))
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
        let serve_url = snap.status.serve.url.clone().filter(|_| serving);

        let toggle_label = match (snap.serve_busy, serving) {
            (true, true) => "Stopping…",
            (true, false) => "Starting…",
            (false, true) => "Stop serving",
            (false, false) => "Start serving",
        };
        let toggle = sheet_button(
            SharedString::from(format!("{id_pfx}-serve-toggle")),
            None,
            toggle_label,
            if serving { ActionTone::Secondary } else { ActionTone::Primary },
            live && can_toggle,
        )
        .when(live && can_toggle, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.toggle_serve(cx))));

        let mut card = Self::sheet_card(serving).child(
            div()
                .flex()
                .items_center()
                .gap(px(12.0))
                .child(Self::card_heading("Serve on your tailnet", "Reach your sessions from your phone and other devices"))
                .child(toggle),
        );
        if let Some(url) = serve_url {
            let qr_el = qr::render_qr(&url, 132.0);
            card = card.child(div().h(px(1.0)).w_full().bg(colors::BORDER_SUBTLE())).child(
                div()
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
                            .child(section_label("Tailnet URL"))
                            .child(self.copy_field(format!("{id_pfx}-serve-copy"), url, "serve-url", "tailnet URL", live, cx))
                            .child(
                                // One click to the next step: pairing a phone happens in Devices.
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-to-devices")))
                                    .flex()
                                    .items_center()
                                    .gap(px(4.0))
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .when(live, |d| {
                                        d.cursor_pointer()
                                            .hover(|s| s.text_color(colors::TEXT_PRIMARY()))
                                            .on_click(cx.listener(|this, _ev, _w, cx| this.open_devices_sheet(cx)))
                                    })
                                    .child("Pair a phone in Devices")
                                    .child(icon(Icon::ArrowRight, scale::ICON_SM, colors::TEXT_MUTED())),
                            ),
                    )
                    .children(qr_el),
            );
        }
        card.into_any_element()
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
        let can_start = !snap.share_busy && !blocked && !funnel_blocked && snap.has_status && target_session_id.is_some();
        let share_url = snap.status.share.url.clone();

        let mut col = div().w_full().flex().flex_col().gap(px(12.0));

        if funnel_blocked && !sharing {
            col = col.child(
                div()
                    .w_full()
                    .px(px(12.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(tint(colors::ACCENT_AMBER(), 0.07))
                    .border_1()
                    .border_color(tint(colors::ACCENT_AMBER(), 0.28))
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_PRIMARY())
                    .child("Enable Tailscale Funnel to share a session publicly."),
            );
        }

        let toggle_label = match (snap.share_busy, sharing) {
            (true, true) => "Stopping…",
            (true, false) => "Starting…",
            (false, true) => "Stop sharing",
            (false, false) => "Start sharing",
        };
        let toggle_live = live && (sharing || can_start) && !snap.share_busy;
        let toggle = sheet_button(
            SharedString::from(format!("{id_pfx}-share-toggle")),
            None,
            toggle_label,
            if sharing { ActionTone::Secondary } else { ActionTone::Primary },
            toggle_live,
        )
        .when(toggle_live, |d| {
            d.on_click(cx.listener(move |this, _ev, _w, cx| {
                if sharing {
                    this.stop_share(cx);
                } else {
                    this.start_share(cx);
                }
            }))
        });

        let picker_open = live && !sharing && self.remote_ui.session_picker_open;
        let can_pick_session = live && !sharing && self.sessions.len() > 1;
        let mut card = Self::sheet_card(sharing);
        if sharing {
            // While sharing, the session is a fact, not a choice: say which one.
            card = card.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(12.0))
                    .child(Self::card_heading(target_title, "Shared publicly · guests join with an invite"))
                    .child(toggle),
            );
            if let Some(url) = share_url {
                card = card.child(self.copy_field(format!("{id_pfx}-share-copy"), url, "share-url", "public URL", live, cx));
            }
        } else {
            card = card.child(section_label("Session to share")).child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(
                        div()
                            .id(SharedString::from(format!("{id_pfx}-session-select")))
                            .flex_1()
                            .min_w_0()
                            .h(px(scale::CONTROL_LG))
                            .px(px(10.0))
                            .rounded(px(scale::RADIUS))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(if picker_open { colors::BORDER_STRONG() } else { colors::BORDER_SUBTLE() })
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .when(can_pick_session, |d| {
                                d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())).on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.remote_ui.session_picker_open = !this.remote_ui.session_picker_open;
                                    cx.notify();
                                }))
                            })
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(12.5))
                                    .text_color(if target_session_id.is_some() { colors::TEXT_PRIMARY() } else { colors::TEXT_MUTED() })
                                    .child(target_title),
                            )
                            .when(can_pick_session, |d| {
                                d.child(icon(if picker_open { Icon::CaretUp } else { Icon::CaretDown }, scale::ICON_SM, colors::TEXT_MUTED()))
                            }),
                    )
                    .child(toggle),
            );
            if picker_open {
                card = card.child(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-session-list")))
                        .w_full()
                        .max_h(px(140.0))
                        .overflow_y_scroll()
                        .scroll_area(format!("{id_pfx}-session-list"))
                        .p(px(4.0))
                        .rounded(px(scale::RADIUS_CARD))
                        .bg(colors::BG_ELEVATED())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .children(self.sessions.iter().map(|s| {
                            let sid = s.id.clone();
                            let is_selected = target_session_id.as_deref() == Some(s.id.as_str());
                            let title = if s.title.trim().is_empty() { s.id.clone() } else { s.title.clone() };
                            div()
                                .id(SharedString::from(format!("{id_pfx}-pick-{}", s.id)))
                                .w_full()
                                .h(px(scale::CONTROL))
                                .px(px(8.0))
                                .rounded(px(scale::RADIUS))
                                .when(is_selected, |d| d.bg(colors::BG_ACTIVE()))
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
                                .child(div().flex_1().min_w_0().truncate().text_size(px(12.0)).text_color(colors::TEXT_PRIMARY()).child(title))
                                .when(is_selected, |el| el.child(icon(Icon::Check, scale::ICON_SM, colors::ACCENT_LEAF())))
                        })),
                );
            }
        }
        col = col.child(card);

        if sharing {
            // A fresh invite takes the form's place until Done: one thing at a time.
            match &snap.created_link {
                Some(created) => col = col.child(self.render_created_invite_card(created, live, id_pfx, cx)),
                None => col = col.child(self.render_create_invite_card(snap, live, id_pfx, cx)),
            }
            col = col.child(self.render_invites_list(snap, target_session_id.as_deref(), live, id_pfx, cx));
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
        let qr_el = qr::render_qr(&created.url, 132.0);
        let label_text = created.invite.label.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or("New invite");

        div()
            .w_full()
            .p(px(14.0))
            .rounded(px(scale::RADIUS_CARD))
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
                    .child(Self::card_heading(
                        format!("{label_text} · {}", access_level_label(created.invite.level)),
                        format!("{} · shown once", format_invite_expiry(created.invite.expires_at.as_deref())),
                    ))
                    .child(
                        div()
                            .w_full()
                            .min_w_0()
                            .h(px(scale::CONTROL_LG))
                            .px(px(10.0))
                            .flex()
                            .items_center()
                            .rounded(px(scale::RADIUS))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .font_family(MONO_FONT)
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_PRIMARY())
                            .child(div().min_w_0().truncate().child(created.url.clone())),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                sheet_button(
                                    SharedString::from(format!("{id_pfx}-copy-invite")),
                                    Some(if copied { Icon::Check } else { Icon::Copy }),
                                    if copied { "Copied" } else { "Copy link" },
                                    ActionTone::Primary,
                                    live,
                                )
                                .when(live, |d| {
                                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.remote_ui.copied_key = Some(("created-invite".to_string(), Instant::now()));
                                        this.copy_with_toast(url_copy.clone(), "invite link", cx);
                                    }))
                                }),
                            )
                            .child(
                                sheet_button(SharedString::from(format!("{id_pfx}-invite-done")), None, "Done", ActionTone::Secondary, live)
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
        let can_create = live && !snap.creating_invite;

        Self::sheet_card(false)
            .child(section_label("Create an invite"))
            .child(self.remote_ui.label_input.clone())
            .child(
                segmented_track().w_full().children(levels.into_iter().map(|lvl| {
                    let selected = snap.level == lvl;
                    segment(SharedString::from(format!("{id_pfx}-lvl-{}", access_level_wire(lvl))), selected, live)
                        .flex_1()
                        .when(live && !selected, |d| {
                            d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.remote_ui.level = lvl;
                                cx.notify();
                            }))
                        })
                        .child(access_level_label(lvl))
                })),
            )
            // What the level allows and, for Chat and Drive, what that means.
            // Both lines' space is kept for every level, so switching levels
            // never moves the buttons below.
            .child(
                div()
                    .h(px(34.0))
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .text_size(px(11.5))
                    .line_height(px(16.0))
                    .child(div().text_color(colors::TEXT_MUTED()).child(access_level_description(snap.level)))
                    .when(show_agent_warning, |d| {
                        d.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .text_color(colors::ACCENT_AMBER())
                                .child(icon(Icon::Warning, scale::ICON_SM, colors::ACCENT_AMBER()))
                                .child(INVITE_AGENT_WARNING),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(segmented_track().children(InviteExpiry::ALL.into_iter().map(|exp| {
                        let selected = snap.expiry == exp;
                        segment(SharedString::from(format!("{id_pfx}-exp-{}", exp.label())), selected, live)
                            .px(px(8.0))
                            .when(live && !selected, |d| {
                                d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.remote_ui.expiry = exp;
                                    cx.notify();
                                }))
                            })
                            .child(exp.label())
                    })))
                    .child(
                        sheet_button(
                            SharedString::from(format!("{id_pfx}-create-invite")),
                            None,
                            if snap.creating_invite { "Creating…" } else { "Create invite" },
                            ActionTone::Primary,
                            can_create,
                        )
                        .when(can_create, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.create_invite(cx)))),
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
        let rows: Vec<AnyElement> = snap
            .invites
            .iter()
            .filter(|i| session_id.is_none_or(|sid| i.session_id == sid))
            .map(|inv| {
                let is_confirming = live && self.remote_ui.confirm_revoke_id.as_deref() == Some(inv.id.as_str());
                let inv_id_revoke = inv.id.clone();
                let inv_id_confirm = inv.id.clone();
                let title = inv.label.as_deref().filter(|s| !s.trim().is_empty()).unwrap_or("Invite").to_string();
                let expiry_text = format_invite_expiry(inv.expires_at.as_deref());

                // Who is here now: identity chips for connected guests, words otherwise.
                let guests_line = div()
                    .h(px(18.0))
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .children(inv.online.iter().map(|name| guest_chip(name)))
                    .child(div().ml(px(if inv.online.is_empty() { 0.0 } else { 2.0 })).truncate().child(if inv.online.is_empty() {
                        format!("No one connected · {expiry_text}")
                    } else {
                        expiry_text.clone()
                    }));

                let right_controls: AnyElement = if is_confirming {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            inline_action(SharedString::from(format!("{id_pfx}-inv-cancel-{}", inv.id)), "Cancel", ActionTone::Quiet)
                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.remote_ui.confirm_revoke_id = None;
                                    cx.notify();
                                })),
                        )
                        .child(
                            inline_action(SharedString::from(format!("{id_pfx}-inv-confirm-{}", inv.id)), "Revoke", ActionTone::Destructive)
                                .on_click(cx.listener(move |this, _ev, _w, cx| this.revoke_invite(inv_id_confirm.clone(), cx))),
                        )
                        .into_any_element()
                } else {
                    let levels = [AccessLevel::View, AccessLevel::Chat, AccessLevel::Drive];
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(segmented_track().children(levels.into_iter().map(|lvl| {
                            let active = inv.level == lvl;
                            let id_for_click = inv.id.clone();
                            segment(SharedString::from(format!("{id_pfx}-inv-{}-{}", inv.id, access_level_wire(lvl))), active, live)
                                .px(px(8.0))
                                .text_size(px(11.5))
                                .when(live && !active, |d| {
                                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.update_invite_level(id_for_click.clone(), lvl, cx);
                                    }))
                                })
                                .child(access_level_label(lvl))
                        })))
                        .child(
                            row_icon_button(SharedString::from(format!("{id_pfx}-inv-rev-{}", inv.id)), Icon::Trash, colors::TEXT_MUTED(), true)
                                .when(live, |d| {
                                    d.tooltip(tooltip("Revoke invite", None)).on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.remote_ui.confirm_revoke_id = Some(inv_id_revoke.clone());
                                        cx.notify();
                                    }))
                                }),
                        )
                        .into_any_element()
                };

                div()
                    .id(SharedString::from(format!("{id_pfx}-inv-{}", inv.id)))
                    .w_full()
                    .px(px(12.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if is_confirming { tint(colors::ACCENT_RED(), 0.35) } else { colors::BORDER_SUBTLE() })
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
            .child(section_label("Active invites").px(px(2.0)))
            .child(if rows.is_empty() {
                div()
                    .py(px(12.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(if snap.invites_loading { "Loading…" } else { "No active invites" })
                    .into_any_element()
            } else {
                div().flex().flex_col().gap(px(6.0)).children(rows).into_any_element()
            })
            .into_any_element()
    }
}

/// A connected guest: initial and name, the same identity chip as elsewhere.
fn guest_chip(name: &str) -> AnyElement {
    let initial = name.trim().chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_else(|| "?".to_string());
    div()
        .flex_shrink_0()
        .h(px(18.0))
        .pl(px(2.0))
        .pr(px(6.0))
        .flex()
        .items_center()
        .gap(px(4.0))
        .rounded(px(scale::RADIUS_SM))
        .bg(colors::BG_ELEVATED())
        .border_1()
        .border_color(colors::BORDER_SUBTLE())
        .child(
            div()
                .size(px(14.0))
                .rounded(px(3.0))
                .bg(tint(colors::ACCENT_LEAF(), 0.16))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(9.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(colors::ACCENT_LEAF())
                .child(initial),
        )
        .child(div().text_size(px(11.0)).font_weight(FontWeight::MEDIUM).text_color(colors::TEXT_PRIMARY()).child(name.to_string()))
        .into_any_element()
}

/// Words for the time left on an invite: "Expires in 45 minutes", "in 3 hours", "in 2 days".
fn expiry_words(secs: i64) -> String {
    if secs <= 0 {
        return "Expired".to_string();
    }
    let plural = |n: i64, unit: &str| if n == 1 { format!("Expires in 1 {unit}") } else { format!("Expires in {n} {unit}s") };
    let mins = (secs + 59) / 60;
    if mins < 60 {
        plural(mins, "minute")
    } else if mins < 60 * 24 - 30 {
        // Rounded to the nearest hour; 23.5 hours and up reads as a day.
        plural((mins + 30) / 60, "hour")
    } else {
        plural((mins + 60 * 12) / (60 * 24), "day")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::TailscaleStatus;

    #[test]
    fn invite_expiry_reads_in_words() {
        assert_eq!(expiry_words(0), "Expired");
        assert_eq!(expiry_words(30), "Expires in 1 minute");
        assert_eq!(expiry_words(45 * 60), "Expires in 45 minutes");
        assert_eq!(expiry_words(60 * 60), "Expires in 1 hour");
        assert_eq!(expiry_words(5 * 3600), "Expires in 5 hours");
        assert_eq!(expiry_words(24 * 3600), "Expires in 1 day");
        assert_eq!(expiry_words(23 * 3600 + 50 * 60), "Expires in 1 day");
        assert_eq!(expiry_words(23 * 3600 + 10 * 60), "Expires in 23 hours");
        assert_eq!(expiry_words(7 * 24 * 3600 - 30), "Expires in 7 days");
    }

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
