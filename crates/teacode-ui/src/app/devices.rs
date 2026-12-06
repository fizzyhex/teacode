//! Devices sheet: pair new devices with a one-time code, view online/last-seen
//! status, rename inline, and revoke access.

use std::time::{SystemTime, UNIX_EPOCH};

use super::*;
use crate::protocol::{AuthorKind, ClientKind, DeviceInfo, PairingCode};

#[derive(Clone, Default)]
pub(super) enum PairingUiState {
    #[default]
    Idle,
    Requesting,
    Active(PairingCode),
    Completed(DeviceInfo),
}

pub(super) struct DevicesUiState {
    pub open: bool,
    pub opened_at: Instant,
    pub devices: Vec<DeviceInfo>,
    pub loading: bool,
    pub pairing: PairingUiState,
    pub renaming_id: Option<String>,
    pub rename_input: Entity<TextInput>,
    pub confirm_revoke_id: Option<String>,
    pub copied_at: Option<Instant>,
}

impl DevicesUiState {
    pub fn new(rename_input: Entity<TextInput>) -> Self {
        Self {
            open: false,
            opened_at: Instant::now(),
            devices: Vec::new(),
            loading: false,
            pairing: PairingUiState::Idle,
            renaming_id: None,
            rename_input,
            confirm_revoke_id: None,
            copied_at: None,
        }
    }
}

#[derive(Clone)]
pub(super) struct DevicesSheetSnapshot {
    pub devices: Vec<DeviceInfo>,
    pub pairing: PairingUiState,
}

fn device_icon(kind: ClientKind) -> Icon {
    match kind {
        ClientKind::Phone => Icon::DeviceMobile,
        ClientKind::Desktop => Icon::Desktop,
        ClientKind::Browser => Icon::Globe,
        ClientKind::Cli => Icon::Terminal,
    }
}

/// Seconds remaining until an RFC-3339 expiry timestamp.
pub(super) fn remaining_secs_until(iso: &str) -> Option<i64> {
    let target = parse_rfc3339(iso)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
    Some(target - now)
}

fn format_countdown(secs: i64) -> String {
    let s = secs.max(0);
    format!("{}:{:02}", s / 60, s % 60)
}

/// Normalizes a pairing code into `XXXX-XXXX` with no spaces around the dash.
fn normalize_pairing_code(code: &str) -> String {
    let clean: String = code.chars().filter(|c| *c != '-' && !c.is_whitespace()).collect();
    if clean.len() == 8 {
        format!("{}-{}", &clean[..4], &clean[4..])
    } else {
        code.trim().to_string()
    }
}

/// Renders the pairing code as `XXXX-XXXX` with airy letter-spacing and a
/// slightly dimmed dash (no spaces around the dash).
fn render_pairing_code_glyphs(code: &str, expired: bool) -> AnyElement {
    let normalized = normalize_pairing_code(code);
    let fg = if expired { colors::TEXT_MUTED() } else { colors::TEXT_PRIMARY() };
    let dash_fg = if expired { tint(colors::TEXT_MUTED(), 0.6) } else { colors::TEXT_MUTED() };
    div()
        .py(px(6.0))
        .flex()
        .items_center()
        .gap(px(2.5))
        .font_family(MONO_FONT)
        .text_size(px(26.0))
        .font_weight(FontWeight::SEMIBOLD)
        .children(normalized.chars().map(|ch| {
            let color = if ch == '-' { dash_fg } else { fg };
            div().text_color(color).child(ch.to_string())
        }))
        .into_any_element()
}

impl TeaCodeApp {
    pub(super) fn is_owner(&self) -> bool {
        self.principal
            .as_ref()
            .map_or(true, |p| p.kind == AuthorKind::Owner)
    }

    pub(super) fn online_device_count(&self) -> usize {
        self.devices_ui.devices.iter().filter(|d| d.online).count()
    }

    pub(super) fn open_devices_sheet(&mut self, cx: &mut Context<Self>) {
        if !self.is_owner() {
            return;
        }
        self.context_menu = None;
        self.picker = None;
        self.macro_picker = None;
        self.cwd_picker = None;
        self.git_picker = None;
        self.devices_ui.open = true;
        self.devices_ui.opened_at = Instant::now();
        self.devices_ui.loading = true;
        self.devices_ui.renaming_id = None;
        self.devices_ui.confirm_revoke_id = None;
        if matches!(self.devices_ui.pairing, PairingUiState::Completed(_)) {
            self.devices_ui.pairing = PairingUiState::Idle;
        }
        self.client.call("devices.list", "devices.list", json!({}));
        cx.notify();
    }

    pub(super) fn close_devices_sheet(&mut self, cx: &mut Context<Self>) {
        self.devices_ui.open = false;
        self.devices_ui.renaming_id = None;
        self.devices_ui.confirm_revoke_id = None;
        cx.notify();
    }

    pub(super) fn begin_pairing(&mut self, cx: &mut Context<Self>) {
        self.devices_ui.pairing = PairingUiState::Requesting;
        self.devices_ui.copied_at = None;
        self.client.call("pair.begin", "pair.begin", json!({}));
        cx.notify();
    }

    pub(super) fn cancel_pairing(&mut self, cx: &mut Context<Self>) {
        self.devices_ui.pairing = PairingUiState::Idle;
        self.devices_ui.copied_at = None;
        self.client.call("pair.cancel", "pair.cancel", json!({}));
        cx.notify();
    }

    fn start_pairing_countdown(&self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                let keep_going = this
                    .update(cx, |app, cx| {
                        let active = matches!(app.devices_ui.pairing, PairingUiState::Active(_));
                        if active && app.devices_ui.open {
                            cx.notify();
                            true
                        } else {
                            active
                        }
                    })
                    .unwrap_or(false);
                if !keep_going {
                    break;
                }
            }
        })
        .detach();
    }

    pub(super) fn start_rename_device(
        &mut self,
        id: String,
        current_name: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.devices_ui.confirm_revoke_id = None;
        self.devices_ui.renaming_id = Some(id);
        self.devices_ui.rename_input.update(cx, |i, cx| {
            i.set_value(&current_name, cx);
            i.select_all(cx);
        });
        let h = self.devices_ui.rename_input.read(cx).focus_handle.clone();
        h.focus(window, cx);
        cx.notify();
    }

    pub(super) fn commit_rename_device(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.devices_ui.renaming_id.take() else {
            return;
        };
        let name = self.devices_ui.rename_input.read(cx).value().trim().to_string();
        if name.is_empty() {
            cx.notify();
            return;
        }
        if let Some(dev) = self.devices_ui.devices.iter_mut().find(|d| d.id == id) {
            dev.name = name.clone();
        }
        self.client.call(
            "devices.rename",
            "devices.rename",
            json!({ "id": id, "name": name }),
        );
        cx.notify();
    }

    pub(super) fn cancel_rename_device(&mut self, cx: &mut Context<Self>) {
        self.devices_ui.renaming_id = None;
        cx.notify();
    }

    pub(super) fn revoke_device(&mut self, id: String, cx: &mut Context<Self>) {
        self.devices_ui.confirm_revoke_id = None;
        self.devices_ui.devices.retain(|d| d.id != id);
        self.client.call("devices.revoke", "devices.revoke", json!({ "id": id }));
        cx.notify();
    }

    pub(super) fn handle_devices_response(
        &mut self,
        tag: &str,
        result: Result<Value, String>,
        cx: &mut Context<Self>,
    ) {
        match result {
            Ok(val) => match tag {
                "devices.list" => {
                    self.devices_ui.loading = false;
                    if let Ok(list) = serde_json::from_value::<Vec<DeviceInfo>>(val) {
                        self.devices_ui.devices = list;
                    }
                }
                "pair.begin" => {
                    if let Ok(code) = serde_json::from_value::<PairingCode>(val) {
                        self.devices_ui.pairing = PairingUiState::Active(code);
                        self.start_pairing_countdown(cx);
                    } else {
                        self.devices_ui.pairing = PairingUiState::Idle;
                    }
                }
                "pair.cancel" => {
                    self.devices_ui.pairing = PairingUiState::Idle;
                }
                "devices.rename" | "devices.revoke" => {}
                _ => {}
            },
            Err(err) => {
                if tag == "devices.list" {
                    self.devices_ui.loading = false;
                } else if tag == "pair.begin" {
                    self.devices_ui.pairing = PairingUiState::Idle;
                }
                self.toast(err, true, cx);
            }
        }
    }

    pub(super) fn render_devices_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.devices_ui.open {
            return None;
        }
        let presence = popover_open_presence(self.devices_ui.opened_at, &self.motion_live);
        let snap = DevicesSheetSnapshot {
            devices: self.devices_ui.devices.clone(),
            pairing: self.devices_ui.pairing.clone(),
        };
        Some(self.render_devices_sheet_panel(&snap, true, presence, cx))
    }

    pub(super) fn render_closing_devices_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.devices_track.closing(&self.motion_live)?;
        Some(self.render_devices_sheet_panel(&snap, false, presence, cx))
    }

    fn render_devices_sheet_panel(
        &self,
        snap: &DevicesSheetSnapshot,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let scrim_alpha = (0xa0 as f32 * presence).round().clamp(0.0, 255.0) as u32;
        let id_pfx = if live { "devices" } else { "devices-closing" };
        let copied_recently = self
            .devices_ui
            .copied_at
            .is_some_and(|t| t.elapsed() < Duration::from_secs(2));

        let pairing_section: AnyElement = match &snap.pairing {
            PairingUiState::Idle => div()
                .w_full()
                .p(px(12.0))
                .rounded(px(9.0))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .items_center()
                .justify_between()
                .gap(px(12.0))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(2.0))
                        .child(
                            div()
                                .text_size(px(13.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child("Add a device"),
                        )
                        .child(
                            div()
                                .text_size(px(11.5))
                                .text_color(colors::TEXT_MUTED())
                                .child("Connect a phone, browser, or CLI"),
                        ),
                )
                .child(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-pair-btn")))
                        .flex_shrink_0()
                        .px(px(12.0))
                        .py(px(6.0))
                        .rounded(px(7.0))
                        .bg(tint(colors::ACCENT_LEAF(), 0.16))
                        .border_1()
                        .border_color(tint(colors::ACCENT_LEAF(), 0.42))
                        .text_size(px(12.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(colors::ACCENT_LEAF())
                        .when(live, |d| {
                            d.cursor_pointer()
                                .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.25)))
                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.begin_pairing(cx);
                                }))
                        })
                        .child("Pair a device"),
                )
                .into_any_element(),

            PairingUiState::Requesting => div()
                .w_full()
                .p(px(14.0))
                .rounded(px(9.0))
                .bg(colors::BG_SURFACE())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(pulse_dot(SharedString::from(format!("{id_pfx}-pair-req")), colors::ACCENT_LEAF()))
                .child(
                    div()
                        .text_size(px(12.5))
                        .text_color(colors::TEXT_SECONDARY())
                        .child("Generating pairing code…"),
                )
                .into_any_element(),

            PairingUiState::Active(code) => {
                let remaining = remaining_secs_until(&code.expires_at).unwrap_or(0);
                let expired = remaining <= 0;
                let raw_code = normalize_pairing_code(&code.code);
                let address = code.addresses.first().cloned();

                div()
                    .w_full()
                    .p(px(14.0))
                    .rounded(px(9.0))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if expired {
                        tint(colors::ACCENT_AMBER(), 0.35)
                    } else {
                        tint(colors::ACCENT_LEAF(), 0.28)
                    })
                    .flex()
                    .items_stretch()
                    .gap(px(14.0))
                    // Left column: code, countdown, address, actions.
                    // Right slot stays naturally open for a future QR code.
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
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(colors::TEXT_SECONDARY())
                                            .child("Pairing code"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(11.5))
                                            .font_family(MONO_FONT)
                                            .text_color(if expired {
                                                colors::ACCENT_AMBER()
                                            } else {
                                                colors::TEXT_MUTED()
                                            })
                                            .child(if expired {
                                                "Expired".to_string()
                                            } else {
                                                format!("Expires in {}", format_countdown(remaining))
                                            }),
                                    ),
                            )
                            .child(render_pairing_code_glyphs(&code.code, expired))
                            .when_some(address, |d, addr| {
                                d.child(
                                    div()
                                        .w_full()
                                        .min_w_0()
                                        .truncate()
                                        .font_family(MONO_FONT)
                                        .text_size(px(11.5))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(addr),
                                )
                            })
                            .child(
                                div()
                                    .mt(px(4.0))
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .when(!expired, |d| {
                                        d.child(
                                            div()
                                                .id(SharedString::from(format!("{id_pfx}-copy-code")))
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
                                                            this.devices_ui.copied_at = Some(Instant::now());
                                                            this.copy_with_toast(raw_code.clone(), "pairing code", cx);
                                                        }))
                                                })
                                                .child(icon(
                                                    if copied_recently { Icon::Check } else { Icon::Copy },
                                                    12.5,
                                                    if copied_recently {
                                                        colors::ACCENT_GREEN()
                                                    } else {
                                                        colors::TEXT_SECONDARY()
                                                    },
                                                ))
                                                .child(if copied_recently { "Copied" } else { "Copy" }),
                                        )
                                    })
                                    .when(expired, |d| {
                                        d.child(
                                            div()
                                                .id(SharedString::from(format!("{id_pfx}-new-code")))
                                                .px(px(10.0))
                                                .py(px(5.0))
                                                .rounded(px(6.0))
                                                .bg(tint(colors::ACCENT_LEAF(), 0.16))
                                                .border_1()
                                                .border_color(tint(colors::ACCENT_LEAF(), 0.42))
                                                .text_size(px(12.0))
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(colors::ACCENT_LEAF())
                                                .when(live, |d| {
                                                    d.cursor_pointer()
                                                        .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.25)))
                                                        .on_click(cx.listener(|this, _ev, _w, cx| {
                                                            this.begin_pairing(cx);
                                                        }))
                                                })
                                                .child("New code"),
                                        )
                                    })
                                    .child(
                                        toolbar_button(
                                            if live { "devices-pair-cancel" } else { "devices-closing-pair-cancel" },
                                            "Cancel",
                                        )
                                        .when(live, |d| {
                                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.cancel_pairing(cx);
                                            }))
                                        }),
                                    ),
                            ),
                    )
                    // Reserved QR slot (populated once the web client is served).
                    .into_any_element()
            }

            PairingUiState::Completed(dev) => div()
                .w_full()
                .p(px(12.0))
                .rounded(px(9.0))
                .bg(tint(colors::ACCENT_GREEN(), 0.08))
                .border_1()
                .border_color(tint(colors::ACCENT_GREEN(), 0.35))
                .flex()
                .items_center()
                .justify_between()
                .gap(px(10.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .min_w_0()
                        .child(icon(Icon::Check, 15.0, colors::ACCENT_GREEN()))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(13.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(format!("Paired {}", dev.name)),
                        ),
                )
                .child(
                    toolbar_button(
                        if live { "devices-pair-done" } else { "devices-closing-pair-done" },
                        "Done",
                    )
                    .when(live, |d| {
                        d.on_click(cx.listener(|this, _ev, _w, cx| {
                            this.devices_ui.pairing = PairingUiState::Idle;
                            cx.notify();
                        }))
                    }),
                )
                .into_any_element(),
        };

        let device_rows: Vec<AnyElement> = snap
            .devices
            .iter()
            .map(|dev| {
                let is_renaming = live && self.devices_ui.renaming_id.as_deref() == Some(dev.id.as_str());
                let is_confirming = live && self.devices_ui.confirm_revoke_id.as_deref() == Some(dev.id.as_str());
                let dev_id_rename = dev.id.clone();
                let dev_name_rename = dev.name.clone();
                let dev_id_revoke = dev.id.clone();
                let dev_id_confirm = dev.id.clone();
                let row_group = SharedString::from(format!("{id_pfx}-dev-g-{}", dev.id));

                let status_line: AnyElement = if dev.online {
                    div()
                        .flex()
                        .items_center()
                        .gap(px(5.0))
                        .text_size(px(11.5))
                        .text_color(colors::ACCENT_GREEN())
                        .child(
                            div()
                                .size(px(6.0))
                                .rounded_full()
                                .bg(colors::ACCENT_GREEN()),
                        )
                        .child("Online")
                        .into_any_element()
                } else {
                    let seen = dev
                        .last_seen_at
                        .as_deref()
                        .map(relative_time)
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("Last seen {s}"))
                        .unwrap_or_else(|| "Never seen".to_string());
                    div()
                        .text_size(px(11.5))
                        .text_color(colors::TEXT_MUTED())
                        .child(seen)
                        .into_any_element()
                };

                div()
                    .id(SharedString::from(format!("{id_pfx}-dev-{}", dev.id)))
                    .group(row_group.clone())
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
                    .gap(px(10.0))
                    .child(
                        div()
                            .size(px(28.0))
                            .flex_shrink_0()
                            .rounded(px(6.0))
                            .bg(colors::BG_ELEVATED())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon(
                                device_icon(dev.kind),
                                14.0,
                                if dev.online { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() },
                            )),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(if is_renaming {
                                div()
                                    .w_full()
                                    .px(px(6.0))
                                    .py(px(2.0))
                                    .rounded(px(5.0))
                                    .bg(colors::BG_ELEVATED())
                                    .border_1()
                                    .border_color(colors::BORDER_STRONG())
                                    .child(self.devices_ui.rename_input.clone())
                                    .into_any_element()
                            } else {
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(dev.name.clone())
                                    .into_any_element()
                            })
                            .child(status_line),
                    )
                    .child(if is_renaming {
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-save-{}", dev.id)))
                                    .px(px(8.0))
                                    .py(px(4.0))
                                    .rounded(px(5.0))
                                    .bg(tint(colors::ACCENT_LEAF(), 0.16))
                                    .text_size(px(11.5))
                                    .text_color(colors::ACCENT_LEAF())
                                    .cursor_pointer()
                                    .hover(|s| s.bg(tint(colors::ACCENT_LEAF(), 0.26)))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.commit_rename_device(cx);
                                    }))
                                    .child("Save"),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-rcancel-{}", dev.id)))
                                    .px(px(7.0))
                                    .py(px(4.0))
                                    .rounded(px(5.0))
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .cursor_pointer()
                                    .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.cancel_rename_device(cx);
                                    }))
                                    .child("Cancel"),
                            )
                            .into_any_element()
                    } else if is_confirming {
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-rev-cancel-{}", dev.id)))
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
                                        this.devices_ui.confirm_revoke_id = None;
                                        cx.notify();
                                    }))
                                    .child("Cancel"),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-rev-confirm-{}", dev.id)))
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
                                        this.revoke_device(dev_id_confirm.clone(), cx);
                                    }))
                                    .child("Revoke"),
                            )
                            .into_any_element()
                    } else {
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-ren-{}", dev.id)))
                                    .size(px(26.0))
                                    .rounded(px(6.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .when(live, |d| {
                                        d.cursor_pointer()
                                            .hover(|s| s.bg(colors::BG_HOVER()))
                                            .tooltip(tooltip("Rename", None))
                                            .on_click(cx.listener(move |this, _ev, window, cx| {
                                                this.start_rename_device(
                                                    dev_id_rename.clone(),
                                                    dev_name_rename.clone(),
                                                    window,
                                                    cx,
                                                );
                                            }))
                                    })
                                    .child(icon(Icon::PencilSimple, 13.0, colors::TEXT_SECONDARY())),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_pfx}-rev-{}", dev.id)))
                                    .size(px(26.0))
                                    .rounded(px(6.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .when(live, |d| {
                                        d.cursor_pointer()
                                            .hover(|s| s.bg(tint(colors::ACCENT_RED(), 0.14)))
                                            .tooltip(tooltip("Revoke access", None))
                                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.devices_ui.renaming_id = None;
                                                this.devices_ui.confirm_revoke_id = Some(dev_id_revoke.clone());
                                                cx.notify();
                                            }))
                                    })
                                    .child(icon(Icon::Trash, 13.0, colors::TEXT_MUTED())),
                            )
                            .into_any_element()
                    })
                    .into_any_element()
            })
            .collect();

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
                        this.close_devices_sheet(cx);
                    }))
                })
                .child(
                    div()
                        .id(SharedString::from(format!("{id_pfx}-card")))
                        .relative()
                        .top(px((1.0 - presence) * -6.0))
                        .opacity(presence)
                        .w(px(460.0))
                        .max_h(px(560.0))
                        .p(px(18.0))
                        .rounded(px(12.0))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .gap(px(14.0))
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
                                        .child(icon(Icon::Laptop, 16.0, colors::TEXT_SECONDARY()))
                                        .child(
                                            div()
                                                .text_size(px(15.0))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(colors::TEXT_PRIMARY())
                                                .child("Devices"),
                                        ),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-close")))
                                        .size(px(26.0))
                                        .rounded(px(6.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .when(live, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| s.bg(colors::BG_HOVER()))
                                                .tooltip(tooltip("Close", Some("Esc")))
                                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                                    this.close_devices_sheet(cx);
                                                }))
                                        })
                                        .child(icon(Icon::X, 13.0, colors::TEXT_MUTED())),
                                ),
                        )
                        // Pair a device section
                        .child(pairing_section)
                        // Paired devices list
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .text_size(px(11.0))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::TEXT_MUTED())
                                        .child("Paired devices"),
                                )
                                .child(if device_rows.is_empty() {
                                    div()
                                        .py(px(16.0))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .text_size(px(12.5))
                                        .text_color(colors::TEXT_MUTED())
                                        .child(if self.devices_ui.loading {
                                            "Loading…"
                                        } else {
                                            "No paired devices"
                                        })
                                        .into_any_element()
                                } else {
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(6.0))
                                        .children(device_rows)
                                        .into_any_element()
                                }),
                        ),
                ),
        )
        .into_any_element()
    }
}
