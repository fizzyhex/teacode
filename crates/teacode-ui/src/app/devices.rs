//! Devices sheet: pair new devices with a one-time code, view online/last-seen
//! status, rename inline, and revoke access.

use std::time::{SystemTime, UNIX_EPOCH};

use super::*;
use crate::protocol::{AuthorKind, ClientKind, DeviceInfo, PairingCode, RemoteServeStatus};

/// Verbatim warning shown before generating a pairing code.
pub(super) const PAIRING_WARNING_TEXT: &str =
    "Never pair untrusted devices! They can edit session file, and ask your agents to do anything.";

#[derive(Clone, Default)]
pub(super) enum PairingUiState {
    #[default]
    Idle,
    ConfirmWarning,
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
        ClientKind::Daemon => Icon::Link,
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

/// Picks the display address and optional QR payload for an active pairing code.
///
/// When serving over Tailscale HTTPS, returns the HTTPS URL and `<url>#pair=<CODE>`.
/// Otherwise returns only the loopback address and `None` for the QR payload.
fn pairing_address_and_qr(
    addresses: &[String],
    serve: &RemoteServeStatus,
    code: &str,
) -> (Option<String>, Option<String>) {
    let normalized = normalize_pairing_code(code);
    let https_url = addresses
        .iter()
        .find(|a| a.starts_with("https://"))
        .cloned()
        .or_else(|| {
            serve
                .active
                .then(|| serve.url.as_ref().filter(|u| u.starts_with("https://")).cloned())
                .flatten()
        });
    if let Some(url) = https_url {
        let qr = format!("{url}#pair={normalized}");
        return (Some(url), Some(qr));
    }
    let loopback = addresses
        .iter()
        .find(|a| a.contains("127.0.0.1") || a.contains("localhost") || a.contains("[::1]"))
        .or_else(|| addresses.first())
        .cloned();
    (loopback, None)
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
        self.remote_ui.open = false;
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
        if matches!(self.devices_ui.pairing, PairingUiState::ConfirmWarning) {
            self.devices_ui.pairing = PairingUiState::Idle;
        }
        cx.notify();
    }

    pub(super) fn prompt_pairing_warning(&mut self, cx: &mut Context<Self>) {
        self.devices_ui.pairing = PairingUiState::ConfirmWarning;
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
        let id_pfx = if live { "devices" } else { "devices-closing" };
        let copied_recently = self
            .devices_ui
            .copied_at
            .is_some_and(|t| t.elapsed() < Duration::from_secs(2));
        let card = |border: Rgba, bg: Rgba| {
            div()
                .w_full()
                .p(px(14.0))
                .rounded(px(scale::RADIUS_CARD))
                .bg(bg)
                .border_1()
                .border_color(border)
        };
        let heading = |title: SharedString, detail: &'static str| {
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.0))
                .child(div().min_w_0().truncate().text_size(px(13.0)).font_weight(FontWeight::MEDIUM).text_color(colors::TEXT_PRIMARY()).child(title))
                .child(div().text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(detail))
        };

        let pairing_section: AnyElement = match &snap.pairing {
            PairingUiState::Idle => card(colors::BORDER_SUBTLE(), colors::BG_SURFACE())
                .flex()
                .items_center()
                .gap(px(12.0))
                .child(heading("Add a device".into(), "Connect a phone, browser, or CLI"))
                .child(
                    sheet_button(SharedString::from(format!("{id_pfx}-pair-btn")), None, "Pair a device", ActionTone::Primary, live)
                        .when(live, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.prompt_pairing_warning(cx)))),
                )
                .into_any_element(),

            PairingUiState::ConfirmWarning => card(tint(colors::ACCENT_AMBER(), 0.38), tint(colors::ACCENT_AMBER(), 0.08))
                .flex()
                .flex_col()
                .gap(px(12.0))
                .child(
                    div()
                        .flex()
                        .items_start()
                        .gap(px(10.0))
                        .child(div().mt(px(1.0)).flex_shrink_0().child(icon(Icon::Warning, scale::ICON_LG, colors::ACCENT_AMBER())))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(px(12.5))
                                .line_height(px(18.0))
                                .text_color(colors::TEXT_PRIMARY())
                                .child(PAIRING_WARNING_TEXT),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_end()
                        .gap(px(8.0))
                        .child(
                            sheet_button(SharedString::from(format!("{id_pfx}-warn-cancel")), None, "Cancel", ActionTone::Secondary, live)
                                .when(live, |d| {
                                    d.on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.devices_ui.pairing = PairingUiState::Idle;
                                        cx.notify();
                                    }))
                                }),
                        )
                        .child(
                            sheet_button(SharedString::from(format!("{id_pfx}-warn-confirm")), None, "Pair a device", ActionTone::Primary, live)
                                .when(live, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.begin_pairing(cx)))),
                        ),
                )
                .into_any_element(),

            PairingUiState::Requesting => card(colors::BORDER_SUBTLE(), colors::BG_SURFACE())
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(icon(Icon::ArrowClockwise, scale::ICON, colors::TEXT_SECONDARY()))
                .child(div().text_size(px(12.5)).text_color(colors::TEXT_SECONDARY()).child("Generating pairing code…"))
                .into_any_element(),

            PairingUiState::Active(code) => {
                let remaining = remaining_secs_until(&code.expires_at).unwrap_or(0);
                let expired = remaining <= 0;
                let raw_code = normalize_pairing_code(&code.code);
                let (address, qr_payload) =
                    pairing_address_and_qr(&code.addresses, &self.remote_ui.status.serve, &code.code);
                let qr_el = (!expired)
                    .then(|| qr_payload.as_deref().and_then(|p| qr::render_qr(p, 132.0)))
                    .flatten();

                card(
                    if expired { tint(colors::ACCENT_AMBER(), 0.35) } else { tint(colors::ACCENT_LEAF(), 0.28) },
                    colors::BG_SURFACE(),
                )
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
                                .child(section_label("Pairing code"))
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .font_family(MONO_FONT)
                                        .text_color(if expired { colors::ACCENT_AMBER() } else { colors::TEXT_MUTED() })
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
                        // While the code is live, say what happens next; no
                        // pulse here, that dot means an agent is working.
                        .when(!expired, |d| {
                            d.child(
                                div()
                                    .text_size(px(11.5))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child("Waiting for a device…"),
                            )
                        })
                        .child(
                            div()
                                .mt(px(2.0))
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .when(!expired, |d| {
                                    d.child(
                                        sheet_button(
                                            SharedString::from(format!("{id_pfx}-copy-code")),
                                            Some(if copied_recently { Icon::Check } else { Icon::Copy }),
                                            if copied_recently { "Copied" } else { "Copy code" },
                                            ActionTone::Secondary,
                                            live,
                                        )
                                        .when(live, |d| {
                                            d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.devices_ui.copied_at = Some(Instant::now());
                                                this.copy_with_toast(raw_code.clone(), "pairing code", cx);
                                            }))
                                        }),
                                    )
                                })
                                .when(expired, |d| {
                                    d.child(
                                        sheet_button(SharedString::from(format!("{id_pfx}-new-code")), None, "New code", ActionTone::Primary, live)
                                            .when(live, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.begin_pairing(cx)))),
                                    )
                                })
                                .child(
                                    sheet_button(SharedString::from(format!("{id_pfx}-pair-cancel")), None, "Cancel", ActionTone::Quiet, live)
                                        .when(live, |d| d.on_click(cx.listener(|this, _ev, _w, cx| this.cancel_pairing(cx)))),
                                ),
                        ),
                )
                // QR code when serving over Tailscale HTTPS.
                .children(qr_el)
                .into_any_element()
            }

            PairingUiState::Completed(dev) => card(tint(colors::ACCENT_GREEN(), 0.35), tint(colors::ACCENT_GREEN(), 0.08))
                .flex()
                .items_center()
                .gap(px(10.0))
                .child(icon(Icon::Check, scale::ICON_LG, colors::ACCENT_GREEN()))
                .child(heading(format!("Paired {}", dev.name).into(), "It can connect from now on"))
                .child(
                    sheet_button(SharedString::from(format!("{id_pfx}-pair-done")), None, "Done", ActionTone::Secondary, live)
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

                let status_line = if dev.online {
                    div().text_size(px(11.5)).text_color(colors::ACCENT_LEAF()).child("Online")
                } else {
                    let seen = dev
                        .last_seen_at
                        .as_deref()
                        .map(relative_time)
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("Last seen {s}"))
                        .unwrap_or_else(|| "Not connected yet".to_string());
                    div().text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(seen)
                };

                let controls: AnyElement = if is_renaming {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            inline_action(SharedString::from(format!("{id_pfx}-rcancel-{}", dev.id)), "Cancel", ActionTone::Quiet)
                                .on_click(cx.listener(|this, _ev, _w, cx| this.cancel_rename_device(cx))),
                        )
                        .child(
                            inline_action(SharedString::from(format!("{id_pfx}-save-{}", dev.id)), "Save", ActionTone::Primary)
                                .on_click(cx.listener(|this, _ev, _w, cx| this.commit_rename_device(cx))),
                        )
                        .into_any_element()
                } else if is_confirming {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            inline_action(SharedString::from(format!("{id_pfx}-rev-cancel-{}", dev.id)), "Cancel", ActionTone::Quiet)
                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.devices_ui.confirm_revoke_id = None;
                                    cx.notify();
                                })),
                        )
                        .child(
                            inline_action(SharedString::from(format!("{id_pfx}-rev-confirm-{}", dev.id)), "Revoke", ActionTone::Destructive)
                                .on_click(cx.listener(move |this, _ev, _w, cx| this.revoke_device(dev_id_confirm.clone(), cx))),
                        )
                        .into_any_element()
                } else {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(2.0))
                        .when(live, |d| {
                            d.child(
                                row_icon_button(SharedString::from(format!("{id_pfx}-ren-{}", dev.id)), Icon::PencilSimple, colors::TEXT_SECONDARY(), false)
                                    .tooltip(tooltip("Rename", None))
                                    .on_click(cx.listener(move |this, _ev, window, cx| {
                                        this.start_rename_device(dev_id_rename.clone(), dev_name_rename.clone(), window, cx);
                                    })),
                            )
                            .child(
                                row_icon_button(SharedString::from(format!("{id_pfx}-rev-{}", dev.id)), Icon::Trash, colors::TEXT_MUTED(), true)
                                    .tooltip(tooltip("Revoke access", None))
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.devices_ui.renaming_id = None;
                                        this.devices_ui.confirm_revoke_id = Some(dev_id_revoke.clone());
                                        cx.notify();
                                    })),
                            )
                        })
                        .into_any_element()
                };

                div()
                    .id(SharedString::from(format!("{id_pfx}-dev-{}", dev.id)))
                    .w_full()
                    .h(px(52.0))
                    .px(px(10.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if is_confirming { tint(colors::ACCENT_RED(), 0.35) } else { colors::BORDER_SUBTLE() })
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        div()
                            .size(px(scale::CONTROL))
                            .flex_shrink_0()
                            .rounded(px(scale::RADIUS))
                            .bg(if dev.online { tint(colors::ACCENT_LEAF(), 0.10) } else { colors::BG_ELEVATED() })
                            .border_1()
                            .border_color(if dev.online { tint(colors::ACCENT_LEAF(), 0.28) } else { colors::BORDER_SUBTLE() })
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon(
                                device_icon(dev.kind),
                                scale::ICON,
                                if dev.online { colors::ACCENT_LEAF() } else { colors::TEXT_MUTED() },
                            )),
                    )
                    .child(if is_renaming {
                        // The field takes the name and status lines' place, so
                        // the row keeps its height while renaming.
                        div().flex_1().min_w_0().child(self.devices_ui.rename_input.clone()).into_any_element()
                    } else {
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
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(dev.name.clone()),
                            )
                            .child(status_line)
                            .into_any_element()
                    })
                    .child(controls)
                    .into_any_element()
            })
            .collect();

        let header = sheet_header(
            id_pfx,
            icon(Icon::Laptop, scale::ICON_LG, colors::TEXT_SECONDARY()).into_any_element(),
            "Devices",
            live,
            cx.listener(|this, _ev, _w, cx| this.close_devices_sheet(cx)),
        );
        let list = div()
            .id(SharedString::from(format!("{id_pfx}-scroll")))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .scroll_area(format!("{id_pfx}-scroll"))
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(section_label("Paired devices").px(px(2.0)))
            .child(if device_rows.is_empty() {
                div()
                    .py(px(16.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(12.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(if self.devices_ui.loading { "Loading…" } else { "No paired devices" })
                    .into_any_element()
            } else {
                div().flex().flex_col().gap(px(6.0)).children(device_rows).into_any_element()
            });
        self.sheet_frame(
            id_pfx,
            live,
            presence,
            cx.listener(|this, _ev, _w, cx| this.close_devices_sheet(cx)),
            vec![header, pairing_section, list.into_any_element()],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_warning_matches_spec_verbatim() {
        assert_eq!(
            PAIRING_WARNING_TEXT,
            "Never pair untrusted devices! They can edit session file, and ask your agents to do anything."
        );
    }

    #[test]
    fn pairing_address_prefers_https_and_builds_qr_when_serving() {
        let inactive = RemoteServeStatus::default();
        let (addr, qr) = pairing_address_and_qr(
            &["ws://127.0.0.1:4789".to_string()],
            &inactive,
            "ABCDEFGH",
        );
        assert_eq!(addr.as_deref(), Some("ws://127.0.0.1:4789"));
        assert_eq!(qr, None);

        let (addr, qr) = pairing_address_and_qr(
            &["https://box.tail1234.ts.net".to_string()],
            &inactive,
            "ABCDEFGH",
        );
        assert_eq!(addr.as_deref(), Some("https://box.tail1234.ts.net"));
        assert_eq!(qr.as_deref(), Some("https://box.tail1234.ts.net#pair=ABCD-EFGH"));

        let active = RemoteServeStatus {
            active: true,
            url: Some("https://box.tail1234.ts.net".to_string()),
        };
        let (addr, qr) = pairing_address_and_qr(
            &["ws://127.0.0.1:4789".to_string()],
            &active,
            "ABCD-EFGH",
        );
        assert_eq!(addr.as_deref(), Some("https://box.tail1234.ts.net"));
        assert_eq!(qr.as_deref(), Some("https://box.tail1234.ts.net#pair=ABCD-EFGH"));
    }
}
