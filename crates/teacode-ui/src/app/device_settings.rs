//! Devices sheet: the settings of the device being configured (this one, or a
//! linked one over the mesh, `peer.settings.get`/`.set`), and the mesh
//! visual's layout with that device in the centre.
//!
//! Same structure as the PWA (`packages/pwa/src/components/DeviceSettings.tsx`):
//! the device and its reach, then Agents (Memory, Web search, Magic images),
//! one row per setting with a short line, choices in dropdowns, and a
//! setting's details only while it's on.

use std::collections::HashMap;

use super::devices::MagicImagesUiMode;
use super::*;
use crate::protocol::{DaemonSettingsInfo, MagicImagesInfo, PeerInfo, PeerLinkState, WebSearchSettingsInfo};

/// How long the mesh takes to pan a new device into the centre.
const PAN: Duration = Duration::from_millis(420);
/// Orbit radii as fractions of the visual.
const RX: f32 = 0.36;
const RY: f32 = 0.35;
const MAX_ORBIT: usize = 6;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum RemoteStatus {
    Loading,
    Ready,
    Error(String),
}

/// A linked device being configured: what it last said about its settings.
#[derive(Clone, Debug)]
pub(super) struct RemoteSettings {
    pub device_id: String,
    pub status: RemoteStatus,
    pub settings: Option<DaemonSettingsInfo>,
    /// Its optional tools (`peer.dependencies.status`); None until in, or from an older teacode.
    pub dependencies: Option<crate::protocol::DeviceDependenciesInfo>,
    /// Its voice downloads are being installed or removed from here.
    pub installing: bool,
}

#[derive(Clone, Debug)]
pub(super) struct MeshNode {
    pub id: String,
    pub name: String,
    pub os: Option<String>,
    /// This device (the one the app talks to).
    pub is_self: bool,
    /// The device being configured: drawn in the centre.
    pub centre: bool,
    /// Its settings open on a click: this device, or a linked one that answers.
    pub selectable: bool,
    /// Position as a fraction of the visual's width and height.
    pub x: f32,
    pub y: f32,
    pub peer: Option<PeerInfo>,
}

/// A linked device that answers: the only kind whose settings can be read and changed from here.
pub(super) fn can_configure(peer: &PeerInfo) -> bool {
    peer.state == PeerLinkState::Linked
}

/// The Devices sheet opened from a device's pill (owner, 2026-12-18): that
/// device goes in the centre of the mesh (`.0`), and when it's a linked device
/// that's online its settings show below, over the mesh (`.1`). This device,
/// none, or one the list doesn't have (yet): the sheet as usual.
pub(super) fn pill_target(peers: &[PeerInfo], device_id: Option<&str>, self_id: &str) -> (Option<String>, bool) {
    let Some(id) = device_id.filter(|id| *id != self_id) else { return (None, false) };
    match peers.iter().find(|p| p.device_id == id) {
        Some(p) => (Some(p.device_id.clone()), can_configure(p)),
        None => (None, false),
    }
}

/// The mesh with `selected` (a peer's id; None: this device) in the centre and
/// every other device on the orbit, in a stable order so nodes slide from slot
/// to slot when the centre changes. Edges are the peers with a link to this
/// device (live or gone offline), so lines move with it.
pub(super) fn mesh_layout(
    self_id: &str,
    self_name: &str,
    self_os: Option<&str>,
    peers: &[PeerInfo],
    selected: Option<&str>,
) -> (Vec<MeshNode>, Vec<String>) {
    let mut shown: Vec<&PeerInfo> = peers.iter().take(MAX_ORBIT).collect();
    let picked = selected.and_then(|id| peers.iter().find(|p| p.device_id == id));
    if let Some(p) = picked {
        if !shown.iter().any(|s| s.device_id == p.device_id) {
            if let Some(last) = shown.last_mut() {
                *last = p;
            }
        }
    }
    let centre_id = picked.map(|p| p.device_id.clone()).unwrap_or_else(|| self_id.to_string());

    let mut all = vec![MeshNode {
        id: self_id.to_string(),
        name: self_name.to_string(),
        os: self_os.map(str::to_string),
        is_self: true,
        centre: false,
        selectable: true,
        x: 0.5,
        y: 0.5,
        peer: None,
    }];
    all.extend(shown.iter().map(|p| MeshNode {
        id: p.device_id.clone(),
        name: p.name.clone(),
        os: p.os.clone(),
        is_self: false,
        centre: false,
        selectable: can_configure(p),
        x: 0.5,
        y: 0.5,
        peer: Some((*p).clone()),
    }));
    let count = all.len().saturating_sub(1);
    let mut slot = 0usize;
    for n in all.iter_mut() {
        if n.id == centre_id {
            n.centre = true;
            continue;
        }
        let angle = -std::f32::consts::FRAC_PI_2
            + (slot as f32 / count.max(1) as f32) * std::f32::consts::TAU
            + if count == 2 { 0.45 } else { 0.25 };
        n.x = 0.5 + RX * angle.cos();
        n.y = 0.5 + RY * angle.sin();
        slot += 1;
    }
    let edges = shown
        .iter()
        .filter(|p| matches!(p.state, PeerLinkState::Linked | PeerLinkState::Offline))
        .map(|p| p.device_id.clone())
        .collect();
    (all, edges)
}

/// Web search's SearXNG details matter for these backends only.
pub(super) fn uses_searxng(backend: &str) -> bool {
    matches!(backend, "auto" | "searxng")
}

pub(super) const WEB_SEARCH_BACKENDS: &[(&str, &str)] =
    &[("auto", "Auto"), ("searxng", "SearXNG"), ("donsetch", "donsetch"), ("none", "Off")];

pub(super) const MAGIC_LICENCES: &[(&str, &str)] =
    &[("any", "Any open licence"), ("commercial", "Commercial use OK"), ("cc0", "No credit needed")];

pub(super) fn web_search_line(backend: &str) -> &'static str {
    match backend {
        "searxng" => "Agents search through SearXNG.",
        "donsetch" => "Agents search with donsetch.",
        "none" => "Agents can't search the web.",
        _ => "SearXNG when it's set up, else donsetch.",
    }
}

pub(super) fn magic_key_line(magic: &MagicImagesInfo) -> &'static str {
    if !magic.has_key {
        "No key: 10 searches a day."
    } else if magic.verified {
        "Openverse key active."
    } else {
        "Key waiting for its email confirmation: 10 searches a day until then."
    }
}

/// Where the SearXNG a device uses comes from: its own URL (""), or a linked
/// device's shared one. Over the mesh the one link known for sure is the one
/// to this device; what's chosen now always stays listed.
pub(super) fn searxng_sources(
    configuring: Option<(&str, &str)>,
    self_id: &str,
    self_name: &str,
    peers: &[PeerInfo],
    current: Option<&str>,
) -> Vec<(String, String)> {
    let mut out = vec![(
        String::new(),
        match configuring {
            Some((_, name)) => format!("{name}'s own URL"),
            None => "This device's URL".to_string(),
        },
    )];
    match configuring {
        None => out.extend(
            peers
                .iter()
                .filter(|p| p.state == PeerLinkState::Linked)
                .map(|p| (p.device_id.clone(), format!("{}'s SearXNG", p.name))),
        ),
        Some(_) => out.push((self_id.to_string(), format!("{self_name}'s SearXNG"))),
    }
    if let Some(cur) = current.filter(|c| !c.is_empty()) {
        if !out.iter().any(|(v, _)| v == cur) {
            let name = if cur == self_id {
                self_name.to_string()
            } else {
                peers.iter().find(|p| p.device_id == cur).map(|p| p.name.clone()).unwrap_or_else(|| cur.to_string())
            };
            out.push((cur.to_string(), format!("{name}'s SearXNG")));
        }
    }
    out
}

/// A choice in the Devices sheet's dropdowns.
#[derive(Clone, Debug)]
pub(super) enum DevicesMenuAction {
    WebSearchBackend(&'static str),
    SearxngSource(String),
    Licence(&'static str),
}

/// A dropdown's face: the current choice and a caret; it opens a menu of options.
fn menu_button(id: SharedString, label: impl Into<SharedString>, live: bool) -> StatefulHoverDiv {
    div()
        .id(id)
        .flex_shrink_0()
        .max_w(px(200.0))
        .h(px(scale::CONTROL_SM + 2.0))
        .px(px(9.0))
        .rounded(px(scale::RADIUS))
        .border_1()
        .border_color(colors::BORDER_STRONG())
        .flex()
        .items_center()
        .gap(px(5.0))
        .text_size(px(12.0))
        .text_color(colors::TEXT_PRIMARY())
        .when(live, |d| d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())))
        .child(div().min_w_0().truncate().child(label.into()))
        .child(icon(Icon::CaretDown, 10.0, colors::TEXT_MUTED()))
}

/// One setting: its name and short line at the left, its control at the right.
pub(super) fn setting_row(
    title: impl Into<SharedString>,
    sub: Option<SharedString>,
    control: Option<AnyElement>,
    nested: bool,
) -> crate::widgets::HoverDiv {
    div()
        .w_full()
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
                        .text_size(px(if nested { 11.5 } else { 12.5 }))
                        .text_color(if nested { colors::TEXT_SECONDARY() } else { colors::TEXT_PRIMARY() })
                        .child(title.into()),
                )
                .when_some(sub, |d, s| {
                    d.child(div().text_size(px(11.0)).line_height(px(15.0)).text_color(colors::TEXT_MUTED()).child(s))
                }),
        )
        .children(control)
}

/// A setting with its details under it (shown only while the setting is on).
fn setting_block(row: crate::widgets::HoverDiv, details: Option<AnyElement>, last: bool) -> AnyElement {
    div()
        .w_full()
        .py(px(10.0))
        .flex()
        .flex_col()
        .gap(px(10.0))
        .when(!last, |d| d.border_b_1().border_color(colors::BORDER_SUBTLE()))
        .child(row)
        .when_some(details, |d, det| {
            d.child(
                div()
                    .ml(px(2.0))
                    .pl(px(12.0))
                    .border_l_2()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(det),
            )
        })
        .into_any_element()
}

impl TeaCodeApp {
    /// The linked device being configured, when its settings are in.
    pub(super) fn remote_ready(&self) -> Option<&RemoteSettings> {
        self.devices_ui.remote.as_ref().filter(|r| r.settings.is_some())
    }

    /// The settings the sheet shows and changes: the linked device's, else this one's.
    pub(super) fn shown_settings_mut(&mut self) -> &mut DaemonSettingsInfo {
        if self.remote_ready().is_some() {
            return self.devices_ui.remote.as_mut().and_then(|r| r.settings.as_mut()).expect("checked above");
        }
        &mut self.devices_ui.settings
    }

    /// Send a settings patch to the device being configured: here, or over the mesh.
    pub(super) fn send_settings_patch(&mut self, patch: Value) {
        if mesh_demo::is_demo_mesh() {
            return;
        }
        match &self.devices_ui.remote {
            Some(r) => {
                let tag = format!("peer.settings.set:{}", r.device_id);
                self.client.call(&tag, "peer.settings.set", json!({ "deviceId": r.device_id, "patch": patch }));
            }
            None => self.client.call("settings.set", "settings.set", patch),
        }
    }

    /// Where every node of the mesh visual is drawn now: gliding to the layout
    /// for the current centre for `PAN` after it changed.
    pub(super) fn mesh_positions(&self, nodes: &[MeshNode]) -> HashMap<String, (f32, f32)> {
        let target: HashMap<String, (f32, f32)> = nodes.iter().map(|n| (n.id.clone(), (n.x, n.y))).collect();
        let Some((started, from)) = &self.devices_ui.pan else {
            return target;
        };
        let t = (started.elapsed().as_secs_f32() / PAN.as_secs_f32()).min(1.0);
        if t >= 1.0 || crate::theme::reduce_motion() {
            return target;
        }
        self.motion_live.set(true);
        let e = 1.0 - (1.0 - t).powi(3);
        target
            .into_iter()
            .map(|(id, (tx, ty))| {
                let (fx, fy) = from.get(&id).copied().unwrap_or((tx, ty));
                (id, (fx + (tx - fx) * e, fy + (ty - fy) * e))
            })
            .collect()
    }

    /// The device in the centre of the mesh: the one being configured, else the
    /// one whose pill opened the sheet, else this device (None).
    pub(super) fn mesh_centre(&self) -> Option<String> {
        let self_id = self.local_device_id().unwrap_or_else(|| "self".into());
        let configured = self.devices_ui.remote.as_ref().and_then(|r| {
            self.devices_ui.peers.iter().find(|p| p.device_id == r.device_id && can_configure(p)).map(|p| p.device_id.clone())
        });
        configured.or_else(|| pill_target(&self.devices_ui.peers, self.devices_ui.focus_device.as_deref(), &self_id).0)
    }

    /// Opened from a linked, online device's pill: its settings, over the mesh
    /// (now, or once the peer list says it is).
    pub(super) fn configure_focused(&mut self, cx: &mut Context<Self>) {
        if !self.devices_ui.open {
            return;
        }
        let Some(id) = self.devices_ui.focus_device.clone() else { return };
        if self.devices_ui.remote.as_ref().is_some_and(|r| r.device_id == id) {
            return;
        }
        let self_id = self.local_device_id().unwrap_or_else(|| "self".into());
        if pill_target(&self.devices_ui.peers, Some(&id), &self_id).1 {
            self.select_devices_target(Some(id), cx);
        }
    }

    fn current_mesh_nodes(&self) -> Vec<MeshNode> {
        let self_id = self.local_device_id().unwrap_or_else(|| "self".into());
        let selected = self.mesh_centre();
        mesh_layout(
            &self_id,
            &self.local_device_name(),
            self.local_device_os().as_deref(),
            &self.devices_ui.peers,
            selected.as_deref(),
        )
        .0
    }

    /// Show `device_id`'s settings (None: this device's), panning it to the
    /// centre of the mesh. A linked device is asked over the mesh.
    pub(super) fn select_devices_target(&mut self, device_id: Option<String>, cx: &mut Context<Self>) {
        let current = self.devices_ui.remote.as_ref().map(|r| r.device_id.clone());
        if current == device_id {
            return;
        }
        // Another device chosen on the mesh: the pill's device no longer holds the centre.
        if self.devices_ui.focus_device.is_some() && self.devices_ui.focus_device != device_id {
            self.devices_ui.focus_device = None;
        }
        let from = self.mesh_positions(&self.current_mesh_nodes());
        self.devices_ui.pan = Some((Instant::now(), from));
        self.devices_ui.magic_mode = MagicImagesUiMode::None;
        self.devices_ui.magic_status = None;
        self.devices_ui.voice_key_open = false;
        self.devices_ui.remote = device_id.map(|id| {
            if mesh_demo::is_demo_mesh() {
                match mesh_demo::demo_remote_settings(&id) {
                    Some(s) => RemoteSettings { device_id: id, status: RemoteStatus::Ready, settings: Some(s), dependencies: None, installing: false },
                    None => RemoteSettings {
                        device_id: id,
                        status: RemoteStatus::Error("That device isn't linked.".into()),
                        settings: None,
                        dependencies: None,
                        installing: false,
                    },
                }
            } else {
                let tag = format!("peer.settings.get:{id}");
                self.client.call(&tag, "peer.settings.get", json!({ "deviceId": id }));
                let tag = format!("peer.dependencies.status:{id}");
                self.client.call(&tag, "peer.dependencies.status", json!({ "deviceId": id }));
                RemoteSettings { device_id: id, status: RemoteStatus::Loading, settings: None, dependencies: None, installing: false }
            }
        });
        self.sync_searxng_input(cx);
        cx.notify();
    }

    /// Ask the linked device being configured again (after a failure).
    pub(super) fn retry_remote_settings(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.devices_ui.remote.as_ref().map(|r| r.device_id.clone()) else { return };
        self.devices_ui.remote = None;
        self.devices_ui.pan = None;
        self.select_devices_target(Some(id), cx);
    }

    /// The SearXNG URL field shows the configured device's URL.
    pub(super) fn sync_searxng_input(&mut self, cx: &mut Context<Self>) {
        let shown = match self.remote_ready() {
            Some(r) => r.settings.as_ref(),
            None if self.devices_ui.remote.is_some() => None,
            None => Some(&self.devices_ui.settings),
        };
        let url = shown
            .and_then(|s| s.web_search.as_ref())
            .and_then(|w| w.searxng_url.clone())
            .unwrap_or_default();
        if self.devices_ui.searxng_url_input.read(cx).value() != url {
            self.devices_ui.searxng_url_input.update(cx, |i, cx| i.set_value(&url, cx));
        }
    }

    /// A device that went offline or was unlinked can't be configured from here any more.
    pub(super) fn drop_unreachable_target(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.devices_ui.remote.as_ref().map(|r| r.device_id.clone()) else { return };
        let reachable = self.devices_ui.peers.iter().any(|p| p.device_id == id && can_configure(p));
        if !reachable {
            let focus = self.devices_ui.focus_device.clone();
            self.select_devices_target(None, cx);
            // The pill's device stays in the centre, just not configured.
            self.devices_ui.focus_device = focus;
        }
    }

    /// `peer.settings.get:<id>` / `peer.settings.set:<id>` answers.
    pub(super) fn handle_remote_settings_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        let (method, id) = tag.split_once(':').unwrap_or((tag, ""));
        let current = self.devices_ui.remote.as_ref().is_some_and(|r| r.device_id == id);
        match result {
            Ok(val) => {
                if !current {
                    return;
                }
                if let Ok(settings) = serde_json::from_value::<DaemonSettingsInfo>(val) {
                    if let Some(r) = self.devices_ui.remote.as_mut() {
                        r.settings = Some(settings);
                        r.status = RemoteStatus::Ready;
                    }
                    self.sync_searxng_input(cx);
                }
            }
            Err(err) => {
                let message = if err.contains("-32601") || err.to_ascii_lowercase().contains("method not found") {
                    "This device's teacode can't change other devices' settings yet.".to_string()
                } else {
                    err
                };
                if method == "peer.settings.set" {
                    // Put back what the device really has.
                    self.toast(message, true, cx);
                    if current && !mesh_demo::is_demo_mesh() {
                        let tag = format!("peer.settings.get:{id}");
                        self.client.call(&tag, "peer.settings.get", json!({ "deviceId": id }));
                    }
                } else if current {
                    if let Some(r) = self.devices_ui.remote.as_mut() {
                        r.status = RemoteStatus::Error(message);
                    }
                }
            }
        }
        cx.notify();
    }

    /// `peer.dependencies.status:<id>` / `peer.dependencies.install:<id>` answers.
    pub(super) fn handle_remote_dependencies_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        let (method, id) = tag.split_once(':').unwrap_or((tag, ""));
        let current = self.devices_ui.remote.as_ref().is_some_and(|r| r.device_id == id);
        match result {
            Ok(val) => {
                if method == "peer.dependencies.install" {
                    if let Some(msg) = val.get("output").and_then(|v| v.as_str()) {
                        let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        self.toast(msg.to_string(), !ok, cx);
                    }
                    if let Some(r) = self.devices_ui.remote.as_mut().filter(|r| r.device_id == id) {
                        r.installing = false;
                    }
                    if current {
                        self.refresh_remote_dependencies(id.to_string());
                    }
                } else if current {
                    if let Ok(deps) = serde_json::from_value::<crate::protocol::DeviceDependenciesInfo>(val) {
                        let installing = deps.voice.as_ref().is_some_and(|v| v.state == "installing");
                        if let Some(r) = self.devices_ui.remote.as_mut() {
                            r.dependencies = Some(deps);
                        }
                        if installing {
                            self.poll_voice_install(cx);
                        }
                    }
                }
            }
            Err(err) => {
                if method == "peer.dependencies.install" {
                    if let Some(r) = self.devices_ui.remote.as_mut().filter(|r| r.device_id == id) {
                        r.installing = false;
                    }
                    self.toast(err, true, cx);
                }
                // An older teacode there: no optional tools shown.
            }
        }
        cx.notify();
    }

    fn refresh_remote_dependencies(&mut self, id: String) {
        if mesh_demo::is_demo_mesh() {
            return;
        }
        let tag = format!("peer.dependencies.status:{id}");
        self.client.call(&tag, "peer.dependencies.status", json!({ "deviceId": id }));
    }

    /// Install or remove the voice downloads of the device being configured.
    pub(super) fn install_voice(&mut self, target: &'static str, cx: &mut Context<Self>) {
        let Some(r) = self.devices_ui.remote.as_mut() else {
            self.install_dependency(target, cx);
            return;
        };
        if r.installing || mesh_demo::is_demo_mesh() {
            return;
        }
        r.installing = true;
        let id = r.device_id.clone();
        let tag = format!("peer.dependencies.install:{id}");
        self.client.call(&tag, "peer.dependencies.install", json!({ "deviceId": id, "target": target }));
        cx.notify();
    }

    /// The voice downloads report progress only to that device's own clients: look again shortly.
    pub(super) fn poll_voice_install(&mut self, cx: &mut Context<Self>) {
        if self.devices_ui.voice_poll_pending {
            return;
        }
        self.devices_ui.voice_poll_pending = true;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(2)).await;
            let _ = this.update(cx, |app, _cx| {
                app.devices_ui.voice_poll_pending = false;
                if !app.devices_ui.open || mesh_demo::is_demo_mesh() {
                    return;
                }
                match app.devices_ui.remote.as_ref().map(|r| r.device_id.clone()) {
                    Some(id) => app.refresh_remote_dependencies(id),
                    None => app.client.call("dependencies.status", "dependencies.status", json!({})),
                }
            });
        })
        .detach();
    }

    /// This device's ElevenLabs key (`""` removes it). Keys never travel the mesh.
    pub(super) fn save_voice_key(&mut self, clear: bool, cx: &mut Context<Self>) {
        let key = if clear { String::new() } else { self.devices_ui.voice_key_input.read(cx).value().trim().to_string() };
        if !clear && key.is_empty() {
            return;
        }
        self.devices_ui.voice_key_input.update(cx, |i, cx| i.clear(cx));
        self.devices_ui.voice_key_open = false;
        if !mesh_demo::is_demo_mesh() {
            self.client.call("settings.set", "settings.set", json!({ "voice": { "elevenLabsKey": key } }));
        }
        cx.notify();
    }

    pub(super) fn run_devices_menu_action(&mut self, action: DevicesMenuAction, cx: &mut Context<Self>) {
        match action {
            DevicesMenuAction::WebSearchBackend(b) => {
                let mut next = self.shown_settings_mut().web_search.clone().unwrap_or_default();
                next.backend = Some(b.to_string());
                self.set_web_search(next, cx);
            }
            DevicesMenuAction::SearxngSource(id) => {
                let mut next = self.shown_settings_mut().web_search.clone().unwrap_or_default();
                next.peer_id = (!id.is_empty()).then_some(id);
                self.set_web_search(next, cx);
            }
            DevicesMenuAction::Licence(l) => self.set_magic_images(json!({ "licence": l }), cx),
        }
    }

    fn devices_menu(&mut self, pos: Point<Pixels>, options: Vec<(String, bool, DevicesMenuAction)>, cx: &mut Context<Self>) {
        let entries = options
            .into_iter()
            .map(|(label, checked, action)| MenuEntry::Item {
                icon: None,
                label: label.into(),
                hint: None,
                disabled: false,
                action: MenuAction::Devices(action),
                danger: false,
                checked,
            })
            .collect();
        self.open_menu(pos, entries, None, cx);
    }

    /// A linked device's model servers, shown but not changed from here, and what else stays with it.
    pub(super) fn render_remote_endpoints(&self, name: &str, endpoints: &[crate::protocol::OpenAICompatEndpointInfo]) -> AnyElement {
        let rows: Vec<AnyElement> = endpoints
            .iter()
            .map(|ep| {
                div()
                    .w_full()
                    .p(px(10.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(icon(Icon::Sparkle, scale::ICON, colors::ACCENT_BLUE()))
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
                                    .child(div().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child(ep.name.clone()))
                                    .when(ep.has_api_key, |d| d.child(pill("API key".into(), colors::ACCENT_GREEN()))),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .font_family(MONO_FONT)
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(ep.base_url.clone()),
                            ),
                    )
                    .into_any_element()
            })
            .collect();
        div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(section_label("Local model servers").px(px(2.0)))
            .when(rows.is_empty(), |d| {
                d.child(div().px(px(4.0)).text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(format!("None on {name}.")))
            })
            .children(rows)
            .child(
                div()
                    .px(px(2.0))
                    .pt(px(4.0))
                    .text_size(px(11.0))
                    .line_height(px(15.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(format!("Keys, model servers, the app icon and Discord stay with {name}: change them there.")),
            )
            .into_any_element()
    }

    /// "Available to my devices": switched here; over the mesh only shown, since turning it off would cut the link.
    pub(super) fn render_availability_row(
        &self,
        settings: &DaemonSettingsInfo,
        remote_name: Option<&str>,
        id_pfx: &str,
        live: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let avail = settings.available_to_devices;
        let row = match remote_name {
            Some(name) => setting_row(
                "Available to my devices",
                Some(
                    format!(
                        "{}. Change on {name} itself: turning it off would cut this link.",
                        if avail { "On" } else { "Off" }
                    )
                    .into(),
                ),
                None,
                false,
            ),
            None => setting_row(
                "Available to my devices",
                Some("Linked devices and your phone reach it over Tailscale.".into()),
                Some(
                    toggle_switch(
                        SharedString::from(format!("{id_pfx}-avail-toggle")),
                        avail,
                        live,
                        Some("Keep tailscale serve on so linked devices can reach this one"),
                        cx.listener(move |this, _ev, _w, cx| this.set_available_to_devices(!avail, cx)),
                    )
                    .into_any_element(),
                ),
                false,
            ),
        };
        setting_block(row, None, true)
    }

    /// The Agents group for the device being configured.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn render_device_agents(
        &self,
        settings: &DaemonSettingsInfo,
        remote_name: Option<&str>,
        peers: &[PeerInfo],
        magic_mode: MagicImagesUiMode,
        magic_status: Option<String>,
        magic_busy: bool,
        id_pfx: &str,
        live: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let remote_id = self.devices_ui.remote.as_ref().map(|r| r.device_id.clone());
        let configuring = remote_id.as_deref().zip(remote_name);
        let self_id = self.local_device_id().unwrap_or_else(|| "self".into());
        let self_name = self.local_device_name();

        // Memory, and its folder when it is on this machine.
        let memory = settings.memory;
        let folder = settings
            .memory_dir
            .clone()
            .filter(|d| remote_name.is_none() && memory && std::path::Path::new(d).is_dir());
        let memory_row = setting_row(
            "Memory",
            Some("Remember your preferences and project facts across sessions.".into()),
            Some(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .when_some(folder, |d, dir| {
                        d.child(
                            row_icon_button(
                                SharedString::from(format!("{id_pfx}-memory-folder")),
                                Icon::Folder,
                                colors::TEXT_SECONDARY(),
                                false,
                            )
                            .when(live, |b| {
                                b.tooltip(tooltip("Open memory folder", None)).on_click(cx.listener(move |this, _ev, _w, cx| {
                                    if let Err(e) = open_path_external(std::path::Path::new(&dir)) {
                                        this.toast(format!("Couldn't open the memory folder: {e}"), true, cx);
                                    }
                                }))
                            }),
                        )
                    })
                    .child(toggle_switch(
                        SharedString::from(format!("{id_pfx}-memory-toggle")),
                        memory,
                        live,
                        Some("Agents remember your preferences and project facts across sessions"),
                        cx.listener(move |this, _ev, _w, cx| this.set_memory(!memory, cx)),
                    ))
                    .into_any_element(),
            ),
            false,
        );

        // Web search: a backend, and SearXNG's source, URL and sharing when it's used.
        let web_search: AnyElement = match (&settings.web_search, remote_name) {
            (None, Some(name)) => setting_block(
                setting_row("Web search", Some(format!("Needs a newer teacode on {name}.").into()), None, false),
                None,
                false,
            ),
            (ws, _) => {
                let ws: WebSearchSettingsInfo = ws.clone().unwrap_or_default();
                let backend = ws.backend.clone().unwrap_or_else(|| "auto".into());
                let backend_label = WEB_SEARCH_BACKENDS.iter().find(|(v, _)| *v == backend).map_or("Auto", |(_, l)| *l);
                let menu_backend = backend.clone();
                let row = setting_row(
                    "Web search",
                    Some(web_search_line(&backend).into()),
                    Some(
                        menu_button(SharedString::from(format!("{id_pfx}-ws-backend")), backend_label, live)
                            .when(live, |d| {
                                d.on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                    let options = WEB_SEARCH_BACKENDS
                                        .iter()
                                        .map(|(v, l)| (l.to_string(), *v == menu_backend, DevicesMenuAction::WebSearchBackend(v)))
                                        .collect();
                                    this.devices_menu(ev.position(), options, cx);
                                    cx.stop_propagation();
                                }))
                            })
                            .into_any_element(),
                    ),
                    false,
                );
                let open_sites = settings.open_search_results.or(remote_name.is_none().then_some(true));
                let searxng = uses_searxng(&backend).then(|| {
                    let sources = searxng_sources(configuring, &self_id, &self_name, peers, ws.peer_id.as_deref());
                    let current = ws.peer_id.clone().unwrap_or_default();
                    let source_label = sources.iter().find(|(v, _)| *v == current).map(|(_, l)| l.clone()).unwrap_or_default();
                    let share = ws.share_searxng == Some(true);
                    let ws_share = ws.clone();
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(10.0))
                        .when(sources.len() > 1, |col| {
                            let menu_sources = sources.clone();
                            let menu_current = current.clone();
                            col.child(setting_row(
                                "SearXNG",
                                None,
                                Some(
                                    menu_button(SharedString::from(format!("{id_pfx}-ws-source")), source_label, live)
                                        .when(live, |d| {
                                            d.on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                                let options = menu_sources
                                                    .iter()
                                                    .map(|(v, l)| (l.clone(), *v == menu_current, DevicesMenuAction::SearxngSource(v.clone())))
                                                    .collect();
                                                this.devices_menu(ev.position(), options, cx);
                                                cx.stop_propagation();
                                            }))
                                        })
                                        .into_any_element(),
                                ),
                                true,
                            ))
                        })
                        .when(ws.peer_id.is_none(), |col| {
                            col.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(div().flex_1().min_w_0().child(self.devices_ui.searxng_url_input.clone()))
                                    .child(
                                        sheet_button(
                                            SharedString::from(format!("{id_pfx}-ws-save-url")),
                                            None,
                                            "Save",
                                            ActionTone::Secondary,
                                            live,
                                        )
                                        .when(live, |b| b.on_click(cx.listener(|this, _ev, _w, cx| this.save_searxng_url(cx)))),
                                    ),
                            )
                        })
                        .when(ws.peer_id.is_none() && ws.searxng_url.is_some(), |col| {
                            col.child(setting_row(
                                "Share with linked devices",
                                Some("They can search through it.".into()),
                                Some(
                                    toggle_switch(
                                        SharedString::from(format!("{id_pfx}-ws-share-toggle")),
                                        share,
                                        live,
                                        Some("Allow linked mesh devices to search through this SearXNG"),
                                        cx.listener(move |this, _ev, _w, cx| {
                                            let mut next = ws_share.clone();
                                            next.share_searxng = if share { None } else { Some(true) };
                                            this.set_web_search(next, cx);
                                        }),
                                    )
                                    .into_any_element(),
                                ),
                                true,
                            ))
                        })
                        .into_any_element()
                });
                let open_sites_row = open_sites.filter(|_| backend != "none").map(|on| {
                    setting_row(
                        "Open sites from web results without asking",
                        Some("Sandboxed sessions open the sites a search found, until the turn ends.".into()),
                        Some(
                            toggle_switch(
                                SharedString::from(format!("{id_pfx}-ws-open-sites-toggle")),
                                on,
                                live,
                                Some("Sandboxed sessions open the sites a web search returned without asking"),
                                cx.listener(move |this, _ev, _w, cx| this.set_open_search_results(!on, cx)),
                            )
                            .into_any_element(),
                        ),
                        true,
                    )
                });
                let details = match (searxng, open_sites_row) {
                    (None, None) => None,
                    (s, o) => Some(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(10.0))
                            .children(s)
                            .children(o)
                            .into_any_element(),
                    ),
                };
                setting_block(row, details, false)
            }
        };

        // Magic images: a switch; licence, sensitivity and the key while it's on.
        let magic_images: AnyElement = match (&settings.magic_images, remote_name) {
            (None, Some(name)) => setting_block(
                setting_row("Magic images", Some(format!("Needs a newer teacode on {name}.").into()), None, false),
                None,
                true,
            ),
            (magic, _) => {
                let magic = magic.clone().unwrap_or_default();
                let enabled = magic.enabled;
                let row = setting_row(
                    "Magic images",
                    Some("Illustrate replies with openly licensed photos.".into()),
                    Some(
                        toggle_switch(
                            SharedString::from(format!("{id_pfx}-magic-toggle")),
                            enabled,
                            live,
                            Some("Agents can illustrate replies with openly licensed Openverse photos"),
                            cx.listener(move |this, _ev, _w, cx| this.set_magic_images(json!({ "enabled": !enabled }), cx)),
                        )
                        .into_any_element(),
                    ),
                    false,
                );
                let details = enabled.then(|| {
                    let licence = magic.licence.clone();
                    let licence_label = MAGIC_LICENCES.iter().find(|(v, _)| *v == licence).map_or("Any open licence", |(_, l)| *l);
                    let hide = magic.hide_sensitive;
                    let has_key = magic.has_key;
                    let key_line: SharedString = match remote_name {
                        Some(name) => format!("{} Keys are added on {name} itself.", magic_key_line(&magic)).into(),
                        None => magic_key_line(&magic).into(),
                    };
                    let key_controls = div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .when(has_key, |d| {
                            d.child(
                                inline_action(SharedString::from(format!("{id_pfx}-magic-remove-key")), "Remove", ActionTone::Quiet)
                                    .when(live, |b| b.on_click(cx.listener(|this, _ev, _w, cx| this.set_magic_images(json!({ "clearKey": true }), cx)))),
                            )
                        })
                        .when(remote_name.is_none(), |d| {
                            d.child(
                                inline_action(
                                    SharedString::from(format!("{id_pfx}-magic-key")),
                                    if magic_mode != MagicImagesUiMode::None {
                                        "Close"
                                    } else if has_key {
                                        "Replace"
                                    } else {
                                        "Add key"
                                    },
                                    ActionTone::Secondary,
                                )
                                .when(live, |b| {
                                    b.on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.devices_ui.magic_status = None;
                                        this.devices_ui.magic_mode = if magic_mode == MagicImagesUiMode::None {
                                            MagicImagesUiMode::EnterKey
                                        } else {
                                            MagicImagesUiMode::None
                                        };
                                        cx.notify();
                                    }))
                                }),
                            )
                        });
                    let form = |inputs: [AnyElement; 2], link_id: &str, link: &'static str, to: MagicImagesUiMode, submit_id: &str, submit: &'static str, enabled: bool, on_submit: fn(&mut TeaCodeApp, &mut Context<TeaCodeApp>)| {
                        let [a, b] = inputs;
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(a)
                            .child(b)
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(8.0))
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("{id_pfx}-{link_id}")))
                                            .text_size(px(11.5))
                                            .text_color(colors::TEXT_SECONDARY())
                                            .underline()
                                            .when(live, |d| {
                                                d.cursor_pointer().on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    this.devices_ui.magic_mode = to;
                                                    cx.notify();
                                                }))
                                            })
                                            .child(link),
                                    )
                                    .child(
                                        sheet_button(SharedString::from(format!("{id_pfx}-{submit_id}")), None, submit, ActionTone::Primary, live && enabled)
                                            .when(live && enabled, |b| b.on_click(cx.listener(move |this, _ev, _w, cx| on_submit(this, cx)))),
                                    ),
                            )
                            .into_any_element()
                    };
                    let licence_menu = licence.clone();
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(10.0))
                        .child(setting_row(
                            "Licence",
                            None,
                            Some(
                                menu_button(SharedString::from(format!("{id_pfx}-magic-licence")), licence_label, live)
                                    .when(live, |d| {
                                        d.on_click(cx.listener(move |this, ev: &ClickEvent, _w, cx| {
                                            let options = MAGIC_LICENCES
                                                .iter()
                                                .map(|(v, l)| (l.to_string(), *v == licence_menu, DevicesMenuAction::Licence(v)))
                                                .collect();
                                            this.devices_menu(ev.position(), options, cx);
                                            cx.stop_propagation();
                                        }))
                                    })
                                    .into_any_element(),
                            ),
                            true,
                        ))
                        .child(setting_row(
                            "Hide sensitive images",
                            None,
                            Some(
                                toggle_switch(
                                    SharedString::from(format!("{id_pfx}-magic-sensitive-toggle")),
                                    hide,
                                    live,
                                    Some("Send mature=false to Openverse"),
                                    cx.listener(move |this, _ev, _w, cx| this.set_magic_images(json!({ "hideSensitive": !hide }), cx)),
                                )
                                .into_any_element(),
                            ),
                            true,
                        ))
                        .child(setting_row("Openverse key", Some(key_line), Some(key_controls.into_any_element()), true))
                        .when(remote_name.is_none() && magic_mode == MagicImagesUiMode::EnterKey, |col| {
                            col.child(form(
                                [
                                    self.devices_ui.magic_client_id_input.clone().into_any_element(),
                                    self.devices_ui.magic_client_secret_input.clone().into_any_element(),
                                ],
                                "magic-to-register",
                                "No key? Get one free",
                                MagicImagesUiMode::RegisterKey,
                                "magic-save-key",
                                "Save key",
                                true,
                                |this, cx| this.save_magic_images_key(cx),
                            ))
                        })
                        .when(remote_name.is_none() && magic_mode == MagicImagesUiMode::RegisterKey, |col| {
                            col.child(form(
                                [
                                    self.devices_ui.magic_reg_name_input.clone().into_any_element(),
                                    self.devices_ui.magic_reg_email_input.clone().into_any_element(),
                                ],
                                "magic-to-enter",
                                "I have a key",
                                MagicImagesUiMode::EnterKey,
                                "magic-reg-submit",
                                if magic_busy { "Registering…" } else { "Register" },
                                !magic_busy,
                                |this, cx| this.register_magic_images_key(cx),
                            ))
                        })
                        .when_some(magic_status.clone(), |col, msg| {
                            col.child(div().text_size(px(11.0)).text_color(colors::TEXT_SECONDARY()).child(msg))
                        })
                        .into_any_element()
                });
                setting_block(row, details, true)
            }
        };

        div()
            .w_full()
            .px(px(12.0))
            .rounded(px(scale::RADIUS_CARD))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .flex_col()
            .child(setting_block(memory_row, None, false))
            .child(web_search)
            .child(magic_images)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(id: &str, name: &str, state: PeerLinkState) -> PeerInfo {
        serde_json::from_value(json!({
            "deviceId": id, "name": name, "tailscale": null, "teacode": null, "ssh": null,
            "state": match state { PeerLinkState::Linked => "linked", PeerLinkState::Offline => "offline", _ => "installable" },
            "sameUser": true,
        }))
        .unwrap()
    }

    fn peers() -> Vec<PeerInfo> {
        vec![
            peer("dev-coi", "coi-sim", PeerLinkState::Linked),
            peer("dev-mac", "studio-mac", PeerLinkState::Offline),
            peer("ts-nas", "nas", PeerLinkState::Installable),
        ]
    }

    #[test]
    fn a_device_pill_centres_its_device_and_configures_it_when_linked_and_online() {
        let ps = peers();
        assert_eq!(pill_target(&ps, Some("dev-coi"), "dev-self"), (Some("dev-coi".to_string()), true));
        let (nodes, _) = mesh_layout("dev-self", "cayd-pc", None, &ps, pill_target(&ps, Some("dev-coi"), "dev-self").0.as_deref());
        assert_eq!(nodes.iter().find(|n| n.centre).map(|n| n.id.as_str()), Some("dev-coi"));
        // Offline or not linked: centred, nothing to configure.
        assert_eq!(pill_target(&ps, Some("dev-mac"), "dev-self"), (Some("dev-mac".to_string()), false));
        assert_eq!(pill_target(&ps, Some("ts-nas"), "dev-self"), (Some("ts-nas".to_string()), false));
        // This device, none, or one the list doesn't have (yet): the sheet as usual.
        assert_eq!(pill_target(&ps, Some("dev-self"), "dev-self"), (None, false));
        assert_eq!(pill_target(&ps, None, "dev-self"), (None, false));
        assert_eq!(pill_target(&[], Some("dev-coi"), "dev-self"), (None, false));
    }

    #[test]
    fn this_device_in_the_centre_and_only_linked_devices_that_answer_can_be_picked() {
        let (nodes, edges) = mesh_layout("dev-self", "cayd-pc", Some("win32"), &peers(), None);
        let centre = nodes.iter().find(|n| n.centre).unwrap();
        assert_eq!((centre.id.as_str(), centre.x, centre.y), ("dev-self", 0.5, 0.5));
        let picks: Vec<&str> = nodes.iter().filter(|n| n.selectable).map(|n| n.id.as_str()).collect();
        assert_eq!(picks, vec!["dev-self", "dev-coi"]);
        assert_eq!(edges, vec!["dev-coi".to_string(), "dev-mac".to_string()]);
    }

    #[test]
    fn picking_a_linked_device_pans_it_to_the_centre_and_this_device_joins_the_orbit() {
        let (before, edges_before) = mesh_layout("dev-self", "cayd-pc", None, &peers(), None);
        let (after, edges_after) = mesh_layout("dev-self", "cayd-pc", None, &peers(), Some("dev-coi"));
        assert_eq!(after.iter().find(|n| n.centre).unwrap().id, "dev-coi");
        let me = after.iter().find(|n| n.is_self).unwrap();
        assert!(!me.centre && ((me.x - 0.5).powi(2) + (me.y - 0.5).powi(2)).sqrt() > 0.2);
        let mut a: Vec<_> = before.iter().map(|n| n.id.clone()).collect();
        let mut b: Vec<_> = after.iter().map(|n| n.id.clone()).collect();
        a.sort();
        b.sort();
        assert_eq!(a, b);
        assert_eq!(edges_before, edges_after);
    }

    #[test]
    fn a_picked_device_past_the_sixth_still_shows() {
        let many: Vec<PeerInfo> = (0..8).map(|i| peer(&format!("dev-{i}"), &format!("p{i}"), PeerLinkState::Linked)).collect();
        let (nodes, _) = mesh_layout("dev-self", "me", None, &many, Some("dev-7"));
        assert_eq!(nodes.len(), 7);
        assert_eq!(nodes.iter().find(|n| n.centre).unwrap().id, "dev-7");
    }

    #[test]
    fn searxng_sources_here_and_over_the_mesh() {
        let here = searxng_sources(None, "dev-self", "cayd-pc", &peers(), None);
        assert_eq!(
            here,
            vec![("".to_string(), "This device's URL".to_string()), ("dev-coi".to_string(), "coi-sim's SearXNG".to_string())]
        );
        let there = searxng_sources(Some(("dev-coi", "coi-sim")), "dev-self", "cayd-pc", &peers(), Some("dev-mac"));
        assert_eq!(
            there,
            vec![
                ("".to_string(), "coi-sim's own URL".to_string()),
                ("dev-self".to_string(), "cayd-pc's SearXNG".to_string()),
                ("dev-mac".to_string(), "studio-mac's SearXNG".to_string()),
            ]
        );
        assert!(uses_searxng("auto") && uses_searxng("searxng") && !uses_searxng("donsetch") && !uses_searxng("none"));
        assert_eq!(magic_key_line(&MagicImagesInfo::default()), "No key: 10 searches a day.");
    }
}
