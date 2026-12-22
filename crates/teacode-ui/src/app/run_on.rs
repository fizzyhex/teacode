//! "Run on" picker for creating a new session on this device or any linked peer,
//! choosing the target device and working folder before calling `session.create`.

use super::*;
use crate::protocol::{PeerInfo, PeerLinkState};

pub(super) struct RunOnUiState {
    pub open: bool,
    pub opened_at: Instant,
    /// `None` = this device; `Some(device_id)` = linked peer.
    pub selected_device: Option<String>,
    pub cwd_input: Entity<TextInput>,
    /// The New session row's button, there while the row is pointed at.
    pub button: Fade,
}

impl RunOnUiState {
    pub fn new(cwd_input: Entity<TextInput>) -> Self {
        Self {
            open: false,
            opened_at: Instant::now(),
            selected_device: None,
            cwd_input,
            button: Fade::new(Duration::from_millis(140), Duration::from_millis(180)),
        }
    }
}

#[derive(Clone)]
pub(super) struct RunOnSnapshot {
    pub selected_device: Option<String>,
    pub peers: Vec<PeerInfo>,
    pub recent_cwds: Vec<String>,
}

impl TeaCodeApp {
    pub(super) fn linked_peers(&self) -> Vec<PeerInfo> {
        self.devices_ui
            .peers
            .iter()
            .filter(|p| p.state == PeerLinkState::Linked)
            .cloned()
            .collect()
    }

    pub(super) fn open_run_on_picker(
        &mut self,
        preselect_device: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.context_menu = None;
        self.picker = None;
        self.macro_picker = None;
        self.cwd_picker = None;
        self.git_picker = None;
        self.devices_ui.open = false;
        self.remote_ui.open = false;
        self.mcp_ui.open = false;
        self.run_on_ui.open = true;
        self.run_on_ui.opened_at = Instant::now();
        self.run_on_ui.selected_device = preselect_device.clone();
        let initial_cwd = if preselect_device.is_none() {
            self.active_cwd.clone().unwrap_or_default()
        } else {
            String::new()
        };
        self.run_on_ui.cwd_input.update(cx, |i, cx| {
            i.set_value(&initial_cwd, cx);
        });
        let h = self.run_on_ui.cwd_input.read(cx).focus_handle.clone();
        h.focus(window, cx);
        cx.notify();
    }

    pub(super) fn close_run_on_picker(&mut self, cx: &mut Context<Self>) {
        self.run_on_ui.open = false;
        cx.notify();
    }

    pub(super) fn confirm_run_on_create(&mut self, cx: &mut Context<Self>) {
        let device = self.run_on_ui.selected_device.clone();
        let cwd = self.run_on_ui.cwd_input.read(cx).value().trim().to_string();
        let cwd_opt = (!cwd.is_empty()).then_some(cwd);
        self.run_on_ui.open = false;
        self.create_session_on(device, cwd_opt, cx);
        cx.notify();
    }

    pub(super) fn create_session_on(
        &mut self,
        device: Option<String>,
        cwd: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let mut params = serde_json::Map::new();
        if let Some(c) = cwd.as_deref().filter(|c| !c.is_empty()) {
            params.insert("cwd".into(), json!(c));
        }
        if let Some(d) = device.as_deref().filter(|d| !d.is_empty()) {
            params.insert("device".into(), json!(d));
        }
        if mesh_demo::is_demo_mesh() && device.is_some() {
            let dev_id = device.unwrap();
            let dev_name = self
                .devices_ui
                .peers
                .iter()
                .find(|p| p.device_id == dev_id)
                .map(|p| p.name.clone())
                .unwrap_or_else(|| dev_id.clone());
            self.toast(
                format!(
                    "Demo: would create session on {dev_name}{}",
                    cwd.as_deref()
                        .map(|c| format!(" in {c}"))
                        .unwrap_or_default()
                ),
                false,
                cx,
            );
            return;
        }
        self.client
            .call("session.create", "session.create", Value::Object(params));
    }

    pub(super) fn render_run_on_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.run_on_ui.open {
            return None;
        }
        let presence = popover_open_presence(self.run_on_ui.opened_at, &self.motion_live);
        let snap = RunOnSnapshot {
            selected_device: self.run_on_ui.selected_device.clone(),
            peers: self.linked_peers(),
            recent_cwds: self.cwd_history.recent.iter().take(5).cloned().collect(),
        };
        Some(self.render_run_on_panel(&snap, true, presence, cx))
    }

    pub(super) fn render_closing_run_on_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.run_on_track.closing(&self.motion_live)?;
        Some(self.render_run_on_panel(snap, false, presence, cx))
    }

    fn render_run_on_panel(
        &self,
        snap: &RunOnSnapshot,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id_pfx = if live { "runon" } else { "runon-closing" };
        let local_name = self.local_device_name();
        let is_local_selected = snap.selected_device.is_none();

        let header = sheet_header(
            id_pfx,
            icon(Icon::Plus, scale::ICON_LG, colors::ACCENT_LEAF()).into_any_element(),
            "New session",
            live,
            cx.listener(|this, _ev, _w, cx| this.close_run_on_picker(cx)),
        );

        // Device choices
        let mut device_cards: Vec<AnyElement> = Vec::new();
        device_cards.push(
            div()
                .id(SharedString::from(format!("{id_pfx}-dev-local")))
                .w_full()
                .px(px(10.0))
                .py(px(8.0))
                .rounded(px(scale::RADIUS_CARD))
                .bg(if is_local_selected {
                    tint(colors::ACCENT_LEAF(), 0.08)
                } else {
                    colors::BG_SURFACE()
                })
                .border_1()
                .border_color(if is_local_selected {
                    tint(colors::ACCENT_LEAF(), 0.35)
                } else {
                    colors::BORDER_SUBTLE()
                })
                .flex()
                .items_center()
                .gap(px(10.0))
                .when(live, |d| {
                    d.cursor_pointer()
                        .hover(|s| s.bg(colors::BG_HOVER()))
                        .on_click(cx.listener(|this, _ev, _w, cx| {
                            this.run_on_ui.selected_device = None;
                            let cwd = this.active_cwd.clone().unwrap_or_default();
                            this.run_on_ui.cwd_input.update(cx, |i, cx| i.set_value(&cwd, cx));
                            cx.notify();
                        }))
                })
                .child(icon(
                    devices::os_icon(self.local_device_os().as_deref()),
                    scale::ICON,
                    if is_local_selected {
                        colors::ACCENT_LEAF()
                    } else {
                        colors::TEXT_SECONDARY()
                    },
                ))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(local_name.clone()),
                        )
                        .child(
                            div()
                                .text_size(px(11.0))
                                .text_color(colors::TEXT_MUTED())
                                .child("This device"),
                        ),
                )
                .when(is_local_selected, |d| {
                    d.child(icon(Icon::Check, scale::ICON, colors::ACCENT_LEAF()))
                })
                .into_any_element(),
        );

        for peer in &snap.peers {
            let selected = snap.selected_device.as_deref() == Some(peer.device_id.as_str());
            let peer_id = peer.device_id.clone();
            let rtt = peer
                .rtt_ms
                .map(|r| format!("{} ms", r.round() as u32))
                .unwrap_or_else(|| "Linked".into());
            device_cards.push(
                div()
                    .id(SharedString::from(format!("{id_pfx}-dev-{}", peer.device_id)))
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(if selected {
                        tint(colors::ACCENT_LEAF(), 0.08)
                    } else {
                        colors::BG_SURFACE()
                    })
                    .border_1()
                    .border_color(if selected {
                        tint(colors::ACCENT_LEAF(), 0.35)
                    } else {
                        colors::BORDER_SUBTLE()
                    })
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .when(live, |d| {
                        d.cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.run_on_ui.selected_device = Some(peer_id.clone());
                                this.run_on_ui.cwd_input.update(cx, |i, cx| i.clear(cx));
                                cx.notify();
                            }))
                    })
                    .child(icon(
                        devices::os_icon(peer.os.as_deref()),
                        scale::ICON,
                        if selected {
                            colors::ACCENT_LEAF()
                        } else {
                            colors::TEXT_SECONDARY()
                        },
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        div()
                                            .text_size(px(12.5))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(colors::TEXT_PRIMARY())
                                            .child(peer.name.clone()),
                                    ),
                            )
                            .child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(rtt),
                            ),
                    )
                    .when(selected, |d| {
                        d.child(icon(Icon::Check, scale::ICON, colors::ACCENT_LEAF()))
                    })
                    .into_any_element(),
            );
        }

        let target_label = match &snap.selected_device {
            None => local_name,
            Some(id) => snap
                .peers
                .iter()
                .find(|p| &p.device_id == id)
                .map(|p| p.name.clone())
                .unwrap_or_else(|| id.clone()),
        };

        let body = div()
            .flex()
            .flex_col()
            .gap(px(12.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(section_label("Run on").px(px(2.0)))
                    .children(device_cards),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(section_label("Working folder").px(px(2.0)))
                    .child(self.run_on_ui.cwd_input.clone())
                    .when(is_local_selected && !snap.recent_cwds.is_empty(), |d| {
                        d.child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap(px(5.0))
                                .children(snap.recent_cwds.iter().enumerate().map(|(i, path)| {
                                    let p_clone = path.clone();
                                    let label = cwd_folder_label(path);
                                    div()
                                        .id(SharedString::from(format!("{id_pfx}-cwd-{i}")))
                                        .px(px(7.0))
                                        .py(px(3.0))
                                        .rounded(px(scale::RADIUS_SM))
                                        .bg(colors::BG_SURFACE())
                                        .border_1()
                                        .border_color(colors::BORDER_SUBTLE())
                                        .flex()
                                        .items_center()
                                        .gap(px(4.0))
                                        .text_size(px(11.0))
                                        .text_color(colors::TEXT_SECONDARY())
                                        .when(live, |d| {
                                            d.cursor_pointer()
                                                .hover(|s| {
                                                    s.bg(colors::BG_HOVER())
                                                        .text_color(colors::TEXT_PRIMARY())
                                                })
                                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    this.run_on_ui
                                                        .cwd_input
                                                        .update(cx, |inp, cx| {
                                                            inp.set_value(&p_clone, cx);
                                                        });
                                                    cx.notify();
                                                }))
                                        })
                                        .child(icon(Icon::Folder, 11.0, colors::TEXT_MUTED()))
                                        .child(label)
                                })),
                        )
                    }),
            )
            .child(
                div()
                    .pt(px(4.0))
                    .flex()
                    .items_center()
                    .justify_end()
                    .gap(px(8.0))
                    .child(
                        sheet_button(
                            SharedString::from(format!("{id_pfx}-cancel")),
                            None,
                            "Cancel",
                            ActionTone::Quiet,
                            live,
                        )
                        .when(live, |d| {
                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                this.close_run_on_picker(cx);
                            }))
                        }),
                    )
                    .child(
                        sheet_button(
                            SharedString::from(format!("{id_pfx}-create")),
                            Some(Icon::Plus),
                            SharedString::from(format!("Start on {target_label}")),
                            ActionTone::Primary,
                            live,
                        )
                        .when(live, |d| {
                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                this.confirm_run_on_create(cx);
                            }))
                        }),
                    ),
            );

        self.sheet_frame(
            id_pfx,
            live,
            presence,
            cx.listener(|this, _ev, _w, cx| this.close_run_on_picker(cx)),
            vec![header, body.into_any_element()],
        )
    }
}
