//! Devices sheet (`/devices`): teacode Mesh constellation, "This device" &
//! "Available to my devices", linked peers & paired clients, tailnet discovery
//! (Link / SSH Install / Upgrade / Unlink), and local OpenAI-compatible model servers.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use gpui::{canvas, hsla, linear_color_stop, linear_gradient, point, px, size, Bounds, PaintQuad};

use super::*;
use crate::protocol::{
    AuthorKind, ClientKind, DaemonSettingsInfo, DeviceInfo, MagicImagesInfo,
    OpenAICompatEndpointInfo, PairingCode, PeerInfo, PeerInstallProgress, PeerLinkState,
    RemoteServeStatus, WebSearchSettingsInfo,
};

/// Verbatim warning shown before generating a pairing code or linking a peer.
pub(super) const PAIRING_WARNING_TEXT: &str =
    "Never pair untrusted devices! They can edit session file, and ask your agents to do anything.";

pub(super) const INSTALL_STEPS: &[(&str, &str)] = &[
    ("connect", "SSH connect"),
    ("detect", "Detect OS"),
    ("build", "Prepare binary"),
    ("upload", "Upload"),
    ("configure", "Configure"),
    ("autostart", "Autostart"),
    ("start", "Start daemon"),
    ("serve", "Tailscale serve"),
    ("link", "Link peer"),
    ("done", "Ready"),
];

#[derive(Clone, Default)]
pub(super) enum PairingUiState {
    #[default]
    Idle,
    ConfirmWarning,
    Requesting,
    Active(PairingCode),
    Completed(DeviceInfo),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MagicImagesUiMode {
    #[default]
    None,
    EnterKey,
    RegisterKey,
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

    // teacode Mesh state
    pub peers: Vec<PeerInfo>,
    pub peers_loading: bool,
    /// The peer list was asked for once (the `@` picker's Devices need it).
    pub peers_requested: bool,
    /// The device a device pill opened the sheet for: its row is marked.
    pub focus_device: Option<String>,
    pub mesh_not_implemented: bool,
    pub settings: DaemonSettingsInfo,
    pub settings_not_implemented: bool,
    pub linking_peer_id: Option<String>,
    pub link_code_input: Entity<TextInput>,
    pub confirm_unlink_id: Option<String>,
    pub install_progress: HashMap<String, Vec<PeerInstallProgress>>,
    /// Also set up the Discord sandbox on a device being installed or upgraded (off by default).
    pub install_sandbox: bool,
    pub adding_endpoint: bool,
    pub endpoint_name_input: Entity<TextInput>,
    pub endpoint_url_input: Entity<TextInput>,
    pub endpoint_key_input: Entity<TextInput>,
    pub endpoint_error: Option<String>,
    /// The endpoint being renamed (its id), in `rename_input`, and what's wrong with the name typed.
    pub renaming_endpoint: Option<String>,
    pub endpoint_rename_error: Option<String>,
    /// The App icon picker is expanded.
    pub app_icon_open: bool,
    /// The form its grid shows, once picked (else the icon's own): a form the icon lacks only shows the variants that have it.
    pub app_icon_view: Option<crate::protocol::AppIconForm>,
    /// Web search local SearXNG URL input.
    pub searxng_url_input: Entity<TextInput>,
    /// Magic images key setup UI state.
    pub magic_mode: MagicImagesUiMode,
    pub magic_client_id_input: Entity<TextInput>,
    pub magic_client_secret_input: Entity<TextInput>,
    pub magic_reg_name_input: Entity<TextInput>,
    pub magic_reg_email_input: Entity<TextInput>,
    pub magic_status: Option<String>,
    pub magic_busy: bool,
}

impl DevicesUiState {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        rename_input: Entity<TextInput>,
        link_code_input: Entity<TextInput>,
        endpoint_name_input: Entity<TextInput>,
        endpoint_url_input: Entity<TextInput>,
        endpoint_key_input: Entity<TextInput>,
        searxng_url_input: Entity<TextInput>,
        magic_client_id_input: Entity<TextInput>,
        magic_client_secret_input: Entity<TextInput>,
        magic_reg_name_input: Entity<TextInput>,
        magic_reg_email_input: Entity<TextInput>,
    ) -> Self {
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
            peers: Vec::new(),
            peers_loading: false,
            peers_requested: false,
            focus_device: None,
            mesh_not_implemented: false,
            settings: DaemonSettingsInfo {
                approvals: false,
                approval_mode: None,
                licensing: None,
                available_to_devices: false,
                endpoints: Vec::new(),
                push_idle_minutes: None,
                app_icon: None,
                memory: false,
                memory_dir: None,
                web_search: None,
                magic_images: None,
            },
            settings_not_implemented: false,
            linking_peer_id: None,
            link_code_input,
            confirm_unlink_id: None,
            install_progress: HashMap::new(),
            install_sandbox: false,
            adding_endpoint: false,
            endpoint_name_input,
            endpoint_url_input,
            endpoint_key_input,
            endpoint_error: None,
            renaming_endpoint: None,
            endpoint_rename_error: None,
            app_icon_open: false,
            app_icon_view: None,
            searxng_url_input,
            magic_mode: MagicImagesUiMode::None,
            magic_client_id_input,
            magic_client_secret_input,
            magic_reg_name_input,
            magic_reg_email_input,
            magic_status: None,
            magic_busy: false,
        }
    }
}

#[derive(Clone)]
pub(super) struct DevicesSheetSnapshot {
    pub devices: Vec<DeviceInfo>,
    pub pairing: PairingUiState,
    pub peers: Vec<PeerInfo>,
    pub peers_loading: bool,
    pub mesh_not_implemented: bool,
    pub settings: DaemonSettingsInfo,
    pub linking_peer_id: Option<String>,
    pub confirm_unlink_id: Option<String>,
    pub install_progress: HashMap<String, Vec<PeerInstallProgress>>,
    pub adding_endpoint: bool,
    pub endpoint_error: Option<String>,
    /// The App icon picker is expanded.
    pub app_icon_open: bool,
    pub magic_mode: MagicImagesUiMode,
    pub magic_status: Option<String>,
    pub magic_busy: bool,
}

/// An endpoint's display name as the daemon keeps it: trimmed, 1-40 characters, no control characters.
pub(super) fn check_endpoint_name(raw: &str) -> Result<String, &'static str> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("Enter a name.");
    }
    if name.chars().count() > 40 {
        return Err("Keep the name to 40 characters.");
    }
    if name.chars().any(char::is_control) {
        return Err("The name can't have control characters.");
    }
    Ok(name.to_string())
}

/// The endpoints as `settings.set` entries: by id (an older daemon's, by name), without keys,
/// so each keeps its saved key and autostart. A row not saved yet goes without an id.
pub(super) fn endpoint_entries(list: &[OpenAICompatEndpointInfo]) -> Vec<Value> {
    list.iter()
        .map(|e| {
            let mut v = json!({ "name": e.name, "baseUrl": e.base_url });
            if !e.id.is_empty() {
                v["id"] = json!(e.id);
            }
            v
        })
        .collect()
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

/// The OS mark for a device: Windows' four panes, Apple, Tux, Android;
/// anything else a plain desktop.
pub(super) fn os_icon(os: Option<&str>) -> Icon {
    match os.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("win32" | "windows") => Icon::WindowsLogo,
        Some("darwin" | "macos" | "ios") => Icon::AppleLogo,
        Some("linux") => Icon::LinuxLogo,
        Some("android") => Icon::AndroidLogo,
        _ => Icon::Desktop,
    }
}

fn peer_health_color(peer: &PeerInfo) -> Rgba {
    match peer.state {
        PeerLinkState::Linked => {
            if peer.rtt_ms.unwrap_or(0.0) > 120.0 {
                colors::ACCENT_AMBER()
            } else {
                colors::ACCENT_GREEN()
            }
        }
        PeerLinkState::Linkable | PeerLinkState::Installable | PeerLinkState::Incompatible => {
            colors::ACCENT_AMBER()
        }
        PeerLinkState::Offline | PeerLinkState::Unknown => colors::ACCENT_RED(),
    }
}

fn peer_install_target(peer: &PeerInfo) -> String {
    peer.ssh
        .as_ref()
        .and_then(|s| s.alias.clone().or_else(|| Some(s.host.clone())))
        .unwrap_or_else(|| peer.device_id.clone())
}

fn is_not_implemented(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("not implemented") || lower.contains("-32010")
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

/// Draws a live constellation graph of this device at center and tailnet peers
/// around it. Link lines pulse at a rate tied to each peer's `rtt_ms`.
fn render_mesh_constellation(
    local_name: String,
    local_os: Option<String>,
    peers: Vec<PeerInfo>,
    opened_at: Instant,
    motion_live: &std::cell::Cell<bool>,
) -> AnyElement {
    let reduce = crate::theme::reduce_motion();
    let has_linked = peers.iter().any(|p| p.state == PeerLinkState::Linked);
    if !reduce && has_linked {
        motion_live.set(true);
    }
    let elapsed_ms = if reduce {
        0.0_f32
    } else {
        opened_at.elapsed().as_secs_f32() * 1000.0
    };

    let shown_peers: Vec<PeerInfo> = peers.into_iter().take(6).collect();
    let count = shown_peers.len();

    // Compute normalized node positions (0..1) on an elliptical orbit around (0.5, 0.5).
    let positions: Vec<(f32, f32)> = (0..count)
        .map(|i| {
            let angle = -std::f32::consts::FRAC_PI_2
                + (i as f32 / count.max(1) as f32) * std::f32::consts::TAU
                + if count == 2 { 0.45 } else { 0.25 };
            let rx = 0.36;
            let ry = 0.35;
            (0.5 + rx * angle.cos(), 0.5 + ry * angle.sin())
        })
        .collect();

    let peers_for_canvas = shown_peers.clone();
    let pos_for_canvas = positions.clone();

    let bg_canvas = canvas(
        |_bounds, _window, _cx| {},
        move |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            if w <= 1.0 || h <= 1.0 {
                return;
            }
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);
            let cx_pt = ox + w * 0.5;
            let cy_pt = oy + h * 0.5;

            // Subtle top-down ambient sheen
            window.paint_quad(PaintQuad {
                bounds,
                corner_radii: px(scale::RADIUS_CARD).into(),
                background: linear_gradient(
                    180.0,
                    linear_color_stop(tint(colors::ACCENT_LEAF(), 0.045), 0.0),
                    linear_color_stop(tint(colors::BG_VOID(), 0.0), 1.0),
                ),
                border_widths: Default::default(),
                border_color: gpui::transparent_black(),
                border_style: Default::default(),
            });

            // Faint constellation starfield dots
            let mut seed: u32 = 0x4d65_7368;
            for _ in 0..28 {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let sx = ((seed >> 8) & 0xffff) as f32 / 65535.0 * w;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let sy = ((seed >> 8) & 0xffff) as f32 / 65535.0 * h;
                window.paint_quad(PaintQuad {
                    bounds: Bounds::new(point(px(ox + sx), px(oy + sy)), size(px(1.5), px(1.5))),
                    corner_radii: px(1.0).into(),
                    background: hsla(0.0, 0.0, 1.0, 0.08).into(),
                    border_widths: Default::default(),
                    border_color: gpui::transparent_black(),
                    border_style: Default::default(),
                });
            }

            // A line is a link: only linked devices get one, its pulse paced by
            // the round trip. Devices merely on the tailnet float unconnected.
            for (peer, &(nx, ny)) in peers_for_canvas.iter().zip(pos_for_canvas.iter()) {
                if peer.state != PeerLinkState::Linked {
                    continue;
                }
                let px_end = ox + nx * w;
                let py_end = oy + ny * h;
                let dx = px_end - cx_pt;
                let dy = py_end - cy_pt;
                let dist = (dx * dx + dy * dy).sqrt().max(1.0);
                let is_linked = peer.state == PeerLinkState::Linked;
                let health = peer_health_color(peer);
                let step_px = if is_linked { 3.0 } else { 7.0 };
                let steps = (dist / step_px) as usize;

                // Pulse speed tied directly to RTT (faster for lower latency)
                let period_ms = peer
                    .rtt_ms
                    .map(|r| (r as f32 * 22.0).clamp(700.0, 2800.0))
                    .unwrap_or(1800.0);
                let phase = (elapsed_ms / period_ms) % 1.0;

                for s in 3..steps.saturating_sub(3) {
                    let frac = s as f32 / steps.max(1) as f32;
                    let x = cx_pt + dx * frac;
                    let y = cy_pt + dy * frac;

                    let base_alpha = if is_linked {
                        0.26
                    } else if peer.state == PeerLinkState::Offline {
                        0.09
                    } else {
                        0.16
                    };

                    let pulse_boost = if is_linked && !reduce {
                        let d1 = (frac - phase).abs();
                        let wrap_d = d1.min(1.0 - d1);
                        ((-((wrap_d / 0.11).powi(2))).exp()) * 0.72
                    } else {
                        0.0
                    };

                    let dot_r = if pulse_boost > 0.25 { 2.0 } else { 1.25 };
                    let color = if is_linked {
                        mix(colors::ACCENT_LEAF(), health, 0.35)
                    } else {
                        health
                    };

                    window.paint_quad(PaintQuad {
                        bounds: Bounds::new(
                            point(px(x - dot_r), px(y - dot_r)),
                            size(px(dot_r * 2.0), px(dot_r * 2.0)),
                        ),
                        corner_radii: px(dot_r).into(),
                        background: tint(color, (base_alpha + pulse_boost).min(0.95)).into(),
                        border_widths: Default::default(),
                        border_color: gpui::transparent_black(),
                        border_style: Default::default(),
                    });
                }
            }
        },
    )
    .absolute()
    .inset_0();

    // Node overlays positioned using relative fractions inside a 464x144 viewport
    let cw = 464.0_f32;
    let ch = 144.0_f32;

    let center_node = div()
        .absolute()
        .left(px(cw * 0.5 - 52.0))
        .top(px(ch * 0.5 - 15.0))
        .w(px(104.0))
        .h(px(30.0))
        .px(px(8.0))
        .rounded(px(999.0))
        .bg(colors::BG_ELEVATED())
        .border_1()
        .border_color(tint(colors::ACCENT_LEAF(), 0.55))
        .shadow(vec![leaf_glow(0.32, 12.0, 0.0)])
        .flex()
        .items_center()
        .justify_center()
        .gap(px(6.0))
        .child(icon(os_icon(local_os.as_deref()), 12.0, colors::ACCENT_LEAF()))
        .child(
            div()
                .min_w_0()
                .truncate()
                .text_size(px(11.0))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(colors::TEXT_PRIMARY())
                .child(local_name),
        );

    let peer_nodes: Vec<AnyElement> = shown_peers
        .iter()
        .zip(positions.iter())
        .map(|(peer, &(nx, ny))| {
            let health = peer_health_color(peer);
            let is_linked = peer.state == PeerLinkState::Linked;
            // Sized to the name (and round trip) so short names don't float in a wide pill.
            let rtt_w = if peer.rtt_ms.is_some() { 30.0 } else { 0.0 };
            let node_w = (peer.name.chars().count() as f32 * 6.2 + 36.0 + rtt_w).clamp(72.0, 150.0);
            let node_h = 26.0_f32;
            let left = (nx * cw - node_w * 0.5).clamp(6.0, cw - node_w - 6.0);
            let top = (ny * ch - node_h * 0.5).clamp(6.0, ch - node_h - 6.0);
            let rtt_str = peer.rtt_ms.map(|r| format!("{}ms", r.round() as u32));
            div()
                .absolute()
                .left(px(left))
                .top(px(top))
                .w(px(node_w))
                .h(px(node_h))
                .px(px(7.0))
                .rounded(px(999.0))
                .bg(if is_linked {
                    colors::BG_ELEVATED()
                } else {
                    tint(colors::BG_SURFACE(), 0.92)
                })
                .border_1()
                .border_color(if is_linked {
                    tint(health, 0.42)
                } else {
                    colors::BORDER_SUBTLE()
                })
                .when(peer.state == PeerLinkState::Offline, |d| d.opacity(0.6))
                .flex()
                .items_center()
                .gap(px(5.0))
                // Linked: the mark takes the link's health; the rest stay grey.
                .child(icon(
                    os_icon(peer.os.as_deref()),
                    11.0,
                    if is_linked { health } else { colors::TEXT_MUTED() },
                ))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_size(px(10.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(if is_linked {
                            colors::TEXT_PRIMARY()
                        } else {
                            colors::TEXT_SECONDARY()
                        })
                        .child(peer.name.clone()),
                )
                .when_some(rtt_str, |d, r| {
                    d.child(
                        div()
                            .flex_shrink_0()
                            .font_family(MONO_FONT)
                            .text_size(px(9.0))
                            .text_color(colors::TEXT_MUTED())
                            .child(r),
                    )
                })
                .into_any_element()
        })
        .collect();

    div()
        .relative()
        .flex_shrink_0()
        .w_full()
        .h(px(ch))
        .rounded(px(scale::RADIUS_CARD))
        .bg(colors::BG_VOID())
        .border_1()
        .border_color(colors::BORDER_SUBTLE())
        .overflow_hidden()
        .child(bg_canvas)
        .child(rim_light(0.06))
        .children(peer_nodes)
        .child(center_node)
        .into_any_element()
}

impl TeaCodeApp {
    pub(super) fn is_owner(&self) -> bool {
        self.principal
            .as_ref()
            .map_or(true, |p| p.kind == AuthorKind::Owner)
    }

    pub(super) fn local_device_id(&self) -> Option<String> {
        self.daemon_identity
            .as_ref()
            .map(|i| i.device_id.clone())
            .or_else(|| mesh_demo::is_demo_mesh().then(|| mesh_demo::demo_identity().device_id))
    }

    pub(super) fn local_device_name(&self) -> String {
        self.daemon_identity
            .as_ref()
            .map(|i| i.device_name.clone())
            .or_else(|| self.daemon_host.clone())
            .unwrap_or_else(|| {
                if mesh_demo::is_demo_mesh() {
                    mesh_demo::demo_identity().device_name
                } else {
                    "This device".into()
                }
            })
    }

    pub(super) fn local_device_os(&self) -> Option<String> {
        self.daemon_identity
            .as_ref()
            .map(|i| i.os.clone())
            .or_else(|| Some(std::env::consts::OS.to_string()))
    }

    pub(super) fn online_device_count(&self) -> usize {
        let paired = self.devices_ui.devices.iter().filter(|d| d.online).count();
        let linked = self
            .devices_ui
            .peers
            .iter()
            .filter(|p| p.state == PeerLinkState::Linked)
            .count();
        paired + linked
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
        self.mcp_ui.open = false;
        self.run_on_ui.open = false;
        self.devices_ui.open = true;
        self.devices_ui.opened_at = Instant::now();
        self.devices_ui.focus_device = None;
        self.devices_ui.peers_requested = true;
        self.devices_ui.loading = true;
        self.devices_ui.renaming_id = None;
        self.devices_ui.confirm_revoke_id = None;
        self.devices_ui.linking_peer_id = None;
        self.devices_ui.confirm_unlink_id = None;
        self.devices_ui.endpoint_error = None;
        if matches!(self.devices_ui.pairing, PairingUiState::Completed(_)) {
            self.devices_ui.pairing = PairingUiState::Idle;
        }
        self.client.call("devices.list", "devices.list", json!({}));
        if mesh_demo::is_demo_mesh() {
            if self.devices_ui.peers.is_empty() {
                self.devices_ui.peers = mesh_demo::demo_peers();
            }
            if self.devices_ui.settings.endpoints.is_empty() {
                self.devices_ui.settings = mesh_demo::demo_settings();
            }
            self.devices_ui.peers_loading = false;
            self.devices_ui.mesh_not_implemented = false;
        } else {
            self.devices_ui.peers_loading = true;
            self.client.call("peers.list", "peers.list", json!({}));
            self.client.call("settings.get", "settings.get", json!({}));
        }
        cx.notify();
    }

    pub(super) fn close_devices_sheet(&mut self, cx: &mut Context<Self>) {
        self.devices_ui.open = false;
        self.devices_ui.renaming_id = None;
        self.devices_ui.confirm_revoke_id = None;
        self.devices_ui.linking_peer_id = None;
        self.devices_ui.confirm_unlink_id = None;
        self.devices_ui.adding_endpoint = false;
        if matches!(self.devices_ui.pairing, PairingUiState::ConfirmWarning) {
            self.devices_ui.pairing = PairingUiState::Idle;
        }
        cx.notify();
    }

    pub(super) fn discover_peers(&mut self, cx: &mut Context<Self>) {
        if mesh_demo::is_demo_mesh() {
            self.devices_ui.peers = mesh_demo::demo_peers();
            self.toast("Tailnet refreshed", false, cx);
            cx.notify();
            return;
        }
        self.devices_ui.peers_loading = true;
        self.client
            .call("peers.discover", "peers.discover", json!({}));
        cx.notify();
    }

    pub(super) fn set_memory(&mut self, enabled: bool, cx: &mut Context<Self>) {
        self.devices_ui.settings.memory = enabled;
        if !mesh_demo::is_demo_mesh() {
            self.client.call("settings.set", "settings.set", json!({ "memory": enabled }));
        }
        cx.notify();
    }

    pub(super) fn set_magic_images(&mut self, patch: serde_json::Value, cx: &mut Context<Self>) {
        let cur = self.devices_ui.settings.magic_images.get_or_insert_with(MagicImagesInfo::default);
        if let Some(enabled) = patch.get("enabled").and_then(|v| v.as_bool()) {
            cur.enabled = enabled;
        }
        if let Some(licence) = patch.get("licence").and_then(|v| v.as_str()) {
            cur.licence = licence.to_string();
        }
        if let Some(hide) = patch.get("hideSensitive").and_then(|v| v.as_bool()) {
            cur.hide_sensitive = hide;
        }
        if patch.get("clearKey").and_then(|v| v.as_bool()) == Some(true) {
            cur.has_key = false;
            cur.verified = false;
        }
        if !mesh_demo::is_demo_mesh() {
            self.client.call("settings.set", "settings.set", json!({ "magicImages": patch }));
        }
        cx.notify();
    }

    pub(super) fn save_magic_images_key(&mut self, cx: &mut Context<Self>) {
        let client_id = self.devices_ui.magic_client_id_input.read(cx).value().trim().to_string();
        let client_secret = self.devices_ui.magic_client_secret_input.read(cx).value().trim().to_string();
        if client_id.is_empty() || client_secret.is_empty() {
            self.devices_ui.magic_status = Some("Enter both client ID and client secret.".into());
            cx.notify();
            return;
        }
        self.devices_ui.magic_status = None;
        self.devices_ui.magic_mode = MagicImagesUiMode::None;
        self.devices_ui.magic_client_id_input.update(cx, |i, cx| i.clear(cx));
        self.devices_ui.magic_client_secret_input.update(cx, |i, cx| i.clear(cx));
        self.set_magic_images(
            json!({ "clientId": client_id, "clientSecret": client_secret }),
            cx,
        );
    }

    pub(super) fn register_magic_images_key(&mut self, cx: &mut Context<Self>) {
        let name = self.devices_ui.magic_reg_name_input.read(cx).value().trim().to_string();
        let email = self.devices_ui.magic_reg_email_input.read(cx).value().trim().to_string();
        if name.is_empty() || email.is_empty() {
            self.devices_ui.magic_status = Some("Enter an app name and email address.".into());
            cx.notify();
            return;
        }
        self.devices_ui.magic_status = None;
        self.devices_ui.magic_busy = true;
        if !mesh_demo::is_demo_mesh() {
            self.client.call(
                "magicImages.register",
                "magicImages.register",
                json!({ "name": name, "email": email }),
            );
        } else {
            self.devices_ui.magic_busy = false;
            self.devices_ui.magic_mode = MagicImagesUiMode::None;
            self.devices_ui.magic_status = Some("Check your email and click the link from Openverse.".into());
        }
        cx.notify();
    }

    pub(super) fn set_web_search(&mut self, next: WebSearchSettingsInfo, cx: &mut Context<Self>) {
        self.devices_ui.settings.web_search = Some(next.clone());
        if !mesh_demo::is_demo_mesh() {
            self.client.call("settings.set", "settings.set", json!({ "webSearch": next }));
        }
        cx.notify();
    }

    pub(super) fn save_searxng_url(&mut self, cx: &mut Context<Self>) {
        let raw = self.devices_ui.searxng_url_input.read(cx).value().trim().to_string();
        let mut next = self.devices_ui.settings.web_search.clone().unwrap_or_default();
        next.searxng_url = if raw.is_empty() { None } else { Some(raw) };
        self.set_web_search(next, cx);
    }

    pub(super) fn set_available_to_devices(&mut self, enabled: bool, cx: &mut Context<Self>) {
        self.devices_ui.settings.available_to_devices = enabled;
        if !mesh_demo::is_demo_mesh() {
            self.client.call(
                "settings.set",
                "settings.set",
                json!({ "availableToDevices": enabled }),
            );
        }
        cx.notify();
    }

    pub(super) fn start_link_peer(
        &mut self,
        peer_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.devices_ui.linking_peer_id = Some(peer_id.clone());
        self.devices_ui.confirm_unlink_id = None;
        self.devices_ui.link_code_input.update(cx, |i, cx| i.clear(cx));
        let needs_code = self
            .devices_ui
            .peers
            .iter()
            .find(|p| p.device_id == peer_id)
            .is_some_and(|p| !p.same_user);
        if needs_code {
            let h = self.devices_ui.link_code_input.read(cx).focus_handle.clone();
            h.focus(window, cx);
        }
        cx.notify();
    }

    pub(super) fn confirm_link_peer(&mut self, peer_id: String, cx: &mut Context<Self>) {
        let Some(peer) = self
            .devices_ui
            .peers
            .iter()
            .find(|p| p.device_id == peer_id)
            .cloned()
        else {
            return;
        };
        let code = self
            .devices_ui
            .link_code_input
            .read(cx)
            .value()
            .trim()
            .to_string();
        if !peer.same_user && code.is_empty() {
            self.toast("Enter the pairing code shown on that device", true, cx);
            return;
        }
        self.devices_ui.linking_peer_id = None;
        if mesh_demo::is_demo_mesh() {
            if let Some(p) = self
                .devices_ui
                .peers
                .iter_mut()
                .find(|p| p.device_id == peer_id)
            {
                p.state = PeerLinkState::Linked;
                p.rtt_ms = Some(19.0);
            }
            self.toast(format!("Linked {}", peer.name), false, cx);
            cx.notify();
            return;
        }
        let mut params = json!({ "deviceId": peer.device_id });
        if let Some(ts) = &peer.tailscale {
            params["dnsName"] = json!(ts.dns_name);
        }
        if !code.is_empty() {
            params["code"] = json!(code);
        }
        self.client.call("peer.link", "peer.link", params);
        cx.notify();
    }

    pub(super) fn unlink_peer(&mut self, device_id: String, cx: &mut Context<Self>) {
        self.devices_ui.confirm_unlink_id = None;
        if mesh_demo::is_demo_mesh() {
            if let Some(p) = self
                .devices_ui
                .peers
                .iter_mut()
                .find(|p| p.device_id == device_id)
            {
                p.state = PeerLinkState::Linkable;
                p.rtt_ms = None;
            }
            self.toast("Device unlinked", false, cx);
            cx.notify();
            return;
        }
        self.client
            .call("peer.unlink", "peer.unlink", json!({ "deviceId": device_id }));
        cx.notify();
    }

    pub(super) fn install_or_upgrade_peer(
        &mut self,
        peer_id: String,
        upgrade: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(peer) = self
            .devices_ui
            .peers
            .iter()
            .find(|p| p.device_id == peer_id)
            .cloned()
        else {
            return;
        };
        let target = peer_install_target(&peer);
        self.devices_ui.install_progress.insert(
            target.clone(),
            vec![PeerInstallProgress {
                target: target.clone(),
                step: "connect".into(),
                status: "running".into(),
                message: Some(format!("Connecting to {target}…")),
            }],
        );
        if mesh_demo::is_demo_mesh() {
            let seq = mesh_demo::demo_install_sequence(&target);
            let target_bg = target.clone();
            let pid_bg = peer_id.clone();
            cx.spawn(async move |this, cx| {
                for step in seq {
                    cx.background_executor()
                        .timer(Duration::from_millis(260))
                        .await;
                    let _ = this.update(cx, |app, cx| {
                        app.apply_peer_install_progress(step);
                        cx.notify();
                    });
                }
                let _ = this.update(cx, |app, cx| {
                    if let Some(p) = app
                        .devices_ui
                        .peers
                        .iter_mut()
                        .find(|p| p.device_id == pid_bg)
                    {
                        p.state = PeerLinkState::Linked;
                        p.rtt_ms = Some(18.0);
                    }
                    app.toast(format!("Installed and linked {target_bg}"), false, cx);
                    cx.notify();
                });
            })
            .detach();
            cx.notify();
            return;
        }
        let mut params = json!({ "target": target });
        if upgrade {
            params["upgrade"] = json!(true);
        }
        if self.devices_ui.install_sandbox {
            params["sandbox"] = json!(true);
        }
        self.client.call("peer.install", "peer.install", params);
        cx.notify();
    }

    pub(super) fn apply_peer_install_progress(&mut self, ev: PeerInstallProgress) {
        let list = self
            .devices_ui
            .install_progress
            .entry(ev.target.clone())
            .or_default();
        if let Some(existing) = list.iter_mut().find(|x| x.step == ev.step) {
            *existing = ev;
        } else {
            list.push(ev);
        }
    }

    pub(super) fn submit_add_endpoint(&mut self, cx: &mut Context<Self>) {
        let raw_name = self.devices_ui.endpoint_name_input.read(cx).value().to_string();
        let base_url = self
            .devices_ui
            .endpoint_url_input
            .read(cx)
            .value()
            .trim()
            .to_string();
        let api_key = self
            .devices_ui
            .endpoint_key_input
            .read(cx)
            .value()
            .trim()
            .to_string();

        let name = match check_endpoint_name(&raw_name) {
            Ok(name) => name,
            Err(err) => {
                self.devices_ui.endpoint_error = Some(err.into());
                cx.notify();
                return;
            }
        };
        if !base_url.starts_with("http://") && !base_url.starts_with("https://") {
            self.devices_ui.endpoint_error = Some("Enter a valid http:// or https:// URL.".into());
            cx.notify();
            return;
        }
        self.devices_ui.endpoint_error = None;

        // The whole list, the saved ones by id (their keys stay); the new one without an id: the daemon makes one from its name.
        let mut payload = endpoint_entries(&self.devices_ui.settings.endpoints);
        let mut added = json!({ "name": name, "baseUrl": base_url });
        if !api_key.is_empty() {
            added["apiKey"] = json!(api_key);
        }
        payload.push(added);

        self.devices_ui.settings.endpoints.push(OpenAICompatEndpointInfo {
            id: String::new(),
            name,
            base_url,
            has_api_key: !api_key.is_empty(),
            autostart: None,
        });
        self.save_endpoints(payload);

        self.devices_ui
            .endpoint_name_input
            .update(cx, |i, cx| i.clear(cx));
        self.devices_ui
            .endpoint_url_input
            .update(cx, |i, cx| i.clear(cx));
        self.devices_ui
            .endpoint_key_input
            .update(cx, |i, cx| i.clear(cx));
        self.devices_ui.adding_endpoint = false;
        cx.notify();
    }

    /// `settings.set` replaces the whole list; the answer (and `settings.updated`) brings the saved one.
    fn save_endpoints(&mut self, payload: Vec<Value>) {
        if !mesh_demo::is_demo_mesh() {
            self.client.call(
                "settings.set",
                "settings.set",
                json!({ "endpoints": payload }),
            );
        }
    }

    pub(super) fn remove_endpoint(&mut self, id: String, cx: &mut Context<Self>) {
        self.devices_ui.settings.endpoints.retain(|e| e.key() != id);
        let payload = endpoint_entries(&self.devices_ui.settings.endpoints);
        self.save_endpoints(payload);
        cx.notify();
    }

    pub(super) fn start_rename_endpoint(
        &mut self,
        id: String,
        current_name: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // One rename at a time: the device rename shares the input.
        self.devices_ui.renaming_id = None;
        self.devices_ui.confirm_revoke_id = None;
        self.devices_ui.renaming_endpoint = Some(id);
        self.devices_ui.endpoint_rename_error = None;
        self.devices_ui.rename_input.update(cx, |i, cx| {
            i.set_value(&current_name, cx);
            i.select_all(cx);
        });
        let h = self.devices_ui.rename_input.read(cx).focus_handle.clone();
        h.focus(window, cx);
        cx.notify();
    }

    /// Only the name people see changes: the id, and so its models and sessions, stay.
    pub(super) fn commit_rename_endpoint(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.devices_ui.renaming_endpoint.clone() else {
            return;
        };
        let raw = self.devices_ui.rename_input.read(cx).value().to_string();
        let name = match check_endpoint_name(&raw) {
            Ok(name) => name,
            Err(err) => {
                self.devices_ui.endpoint_rename_error = Some(err.into());
                cx.notify();
                return;
            }
        };
        self.devices_ui.renaming_endpoint = None;
        self.devices_ui.endpoint_rename_error = None;
        let Some(ep) = self.devices_ui.settings.endpoints.iter_mut().find(|e| e.key() == id) else {
            cx.notify();
            return;
        };
        if ep.name != name {
            ep.name = name;
            let payload = endpoint_entries(&self.devices_ui.settings.endpoints);
            self.save_endpoints(payload);
        }
        cx.notify();
    }

    pub(super) fn cancel_rename_endpoint(&mut self, cx: &mut Context<Self>) {
        self.devices_ui.renaming_endpoint = None;
        self.devices_ui.endpoint_rename_error = None;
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
        self.devices_ui.renaming_endpoint = None;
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
        let name = self
            .devices_ui
            .rename_input
            .read(cx)
            .value()
            .trim()
            .to_string();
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
        self.client
            .call("devices.revoke", "devices.revoke", json!({ "id": id }));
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
                "peers.list" | "peers.discover" => {
                    self.devices_ui.peers_loading = false;
                    self.devices_ui.mesh_not_implemented = false;
                    if let Ok(list) = serde_json::from_value::<Vec<PeerInfo>>(val) {
                        self.devices_ui.peers = list;
                    }
                }
                "peer.link" => {
                    if let Ok(peer) = serde_json::from_value::<PeerInfo>(val) {
                        if let Some(existing) = self
                            .devices_ui
                            .peers
                            .iter_mut()
                            .find(|p| p.device_id == peer.device_id)
                        {
                            *existing = peer;
                        } else {
                            self.devices_ui.peers.push(peer);
                        }
                    }
                }
                "peer.unlink" => {
                    self.client.call("peers.list", "peers.list", json!({}));
                }
                "peer.install" => {}
                "settings.get" | "settings.set" => {
                    self.devices_ui.settings_not_implemented = false;
                    if let Ok(settings) = serde_json::from_value::<DaemonSettingsInfo>(val) {
                        self.adopt_settings(settings, cx);
                    }
                }
                "magicImages.register" => {
                    self.devices_ui.magic_busy = false;
                    self.devices_ui.magic_mode = MagicImagesUiMode::None;
                    self.devices_ui.magic_reg_email_input.update(cx, |i, cx| i.clear(cx));
                    self.devices_ui.magic_status =
                        Some("Check your email and click the link from Openverse.".into());
                    if let Some(settings_val) = val.get("settings").cloned() {
                        if let Ok(settings) = serde_json::from_value::<DaemonSettingsInfo>(settings_val) {
                            self.adopt_settings(settings, cx);
                        }
                    }
                    cx.notify();
                }
                "devices.rename" | "devices.revoke" => {}
                _ => {}
            },
            Err(err) => {
                if tag == "devices.list" {
                    self.devices_ui.loading = false;
                } else if tag == "pair.begin" {
                    self.devices_ui.pairing = PairingUiState::Idle;
                } else if tag == "peers.list" || tag == "peers.discover" {
                    self.devices_ui.peers_loading = false;
                } else if tag == "magicImages.register" {
                    self.devices_ui.magic_busy = false;
                    self.devices_ui.magic_status = Some(err.clone());
                }
                if is_not_implemented(&err) {
                    if tag.starts_with("peer") {
                        self.devices_ui.mesh_not_implemented = true;
                    } else if tag.starts_with("settings.") {
                        self.devices_ui.settings_not_implemented = true;
                    }
                } else {
                    self.toast(err, true, cx);
                }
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
            peers: self.devices_ui.peers.clone(),
            peers_loading: self.devices_ui.peers_loading,
            mesh_not_implemented: self.devices_ui.mesh_not_implemented,
            settings: self.devices_ui.settings.clone(),
            linking_peer_id: self.devices_ui.linking_peer_id.clone(),
            confirm_unlink_id: self.devices_ui.confirm_unlink_id.clone(),
            install_progress: self.devices_ui.install_progress.clone(),
            adding_endpoint: self.devices_ui.adding_endpoint,
            endpoint_error: self.devices_ui.endpoint_error.clone(),
            app_icon_open: self.devices_ui.app_icon_open,
            magic_mode: self.devices_ui.magic_mode,
            magic_status: self.devices_ui.magic_status.clone(),
            magic_busy: self.devices_ui.magic_busy,
        };
        Some(self.render_devices_sheet_panel(&snap, true, presence, cx))
    }

    pub(super) fn render_closing_devices_sheet(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (snap, presence) = self.devices_track.closing(&self.motion_live)?;
        Some(self.render_devices_sheet_panel(snap, false, presence, cx))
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
        let local_name = self.local_device_name();
        let local_os = self.local_device_os();

        let card = |border: Rgba, bg: Rgba| {
            div()
                .w_full()
                .p(px(12.0))
                .rounded(px(scale::RADIUS_CARD))
                .bg(bg)
                .border_1()
                .border_color(border)
        };
        let heading = |title: SharedString, detail: SharedString| {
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
                .child(
                    div()
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .child(detail),
                )
        };

        // 1. Constellation visual
        let constellation = render_mesh_constellation(
            local_name.clone(),
            local_os.clone(),
            snap.peers.clone(),
            self.devices_ui.opened_at,
            &self.motion_live,
        );

        // 2. "This device" section + Available to my devices toggle + Phone/Browser pairing
        let avail = snap.settings.available_to_devices;
        let this_device_card = card(colors::BORDER_SUBTLE(), colors::BG_SURFACE())
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        div()
                            .size(px(scale::CONTROL))
                            .flex_shrink_0()
                            .rounded(px(scale::RADIUS))
                            .bg(tint(colors::ACCENT_LEAF(), 0.10))
                            .border_1()
                            .border_color(tint(colors::ACCENT_LEAF(), 0.30))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon(os_icon(local_os.as_deref()), scale::ICON, colors::ACCENT_LEAF())),
                    )
                    .child(heading(local_name.clone().into(), format!("This device · teacode {}", env!("CARGO_PKG_VERSION")).into()))
            )
            .child({
                // This machine's switches, one per line: reach from other devices,
                // and (desktop shell) the tray's background and startup options.
                let setting = |label: &'static str, toggle: AnyElement| {
                    div()
                        .h(px(scale::CONTROL))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .child(div().text_size(px(12.0)).text_color(colors::TEXT_SECONDARY()).child(label))
                        .child(toggle)
                };
                let prefs = cx.global::<crate::Shell>().prefs;
                let (background, startup) = (prefs.run_in_background, prefs.launch_at_startup);
                let (notifs, sound, flash) = (prefs.notifications, prefs.notification_sound, prefs.flash_on_done);
                // A shell pref toggle: saved at once, the tray menu follows.
                let pref_toggle = |id: &str, on: bool, enabled: bool, tip: &'static str, set: fn(&mut App, bool), cx: &mut Context<Self>| {
                    toggle_switch(
                        SharedString::from(format!("{id_pfx}-{id}")),
                        on,
                        enabled,
                        Some(tip),
                        cx.listener(move |_this, _ev, _w, cx| {
                            let me = cx.entity();
                            cx.defer(move |cx| {
                                set(cx, !on);
                                me.update(cx, |_, cx| cx.notify());
                            });
                        }),
                    )
                    .into_any_element()
                };
                div()
                    .pt(px(6.0))
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .flex_col()
                    .child(setting(
                        "Available to my devices",
                        toggle_switch(
                            SharedString::from(format!("{id_pfx}-avail-toggle")),
                            avail,
                            live,
                            Some("Keep tailscale serve on so linked devices can reach this one"),
                            cx.listener(move |this, _ev, _w, cx| {
                                this.set_available_to_devices(!avail, cx);
                            }),
                        )
                        .into_any_element(),
                    ))
                    .child({
                        // Memory: the daemon's switch, and its folder when it is on this machine.
                        let memory = snap.settings.memory;
                        let folder = snap
                            .settings
                            .memory_dir
                            .clone()
                            .filter(|d| memory && std::path::Path::new(d).is_dir());
                        setting(
                            "Memory",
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
                                            b.tooltip(tooltip("Open memory folder", None)).on_click(cx.listener(
                                                move |this, _ev, _w, cx| {
                                                    if let Err(e) = open_path_external(std::path::Path::new(&dir)) {
                                                        this.toast(format!("Couldn't open the memory folder: {e}"), true, cx);
                                                    }
                                                },
                                            ))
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
                        )
                    })
                    .child({
                        // Magic images: Openverse stock photos via ![caption](✨words).
                        let magic = snap.settings.magic_images.clone().unwrap_or_default();
                        let enabled = magic.enabled;
                        let has_key = magic.has_key;
                        let verified = magic.verified;
                        let licence = magic.licence.clone();
                        let hide_sensitive = magic.hide_sensitive;
                        let mode = snap.magic_mode;
                        let status_line = if has_key {
                            if verified {
                                "Openverse key active."
                            } else {
                                "Waiting for email confirmation — anonymous limit (10 searches/day) applies until confirmed."
                            }
                        } else {
                            "No Openverse key yet (anonymous limit is 10 searches/day)."
                        };
                        let pill = |id: String, label: &'static str, selected: bool| {
                            div()
                                .id(SharedString::from(id))
                                .px(px(8.0))
                                .py(px(3.0))
                                .rounded(px(6.0))
                                .text_size(px(11.0))
                                .border_1()
                                .border_color(if selected {
                                    colors::ACCENT_LEAF()
                                } else {
                                    colors::BORDER_SUBTLE()
                                })
                                .bg(if selected {
                                    tint(colors::ACCENT_LEAF(), 0.16)
                                } else {
                                    colors::BG_ELEVATED()
                                })
                                .text_color(if selected {
                                    colors::TEXT_PRIMARY()
                                } else {
                                    colors::TEXT_SECONDARY()
                                })
                                .cursor_pointer()
                                .child(label)
                        };
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(setting(
                                "Magic images",
                                toggle_switch(
                                    SharedString::from(format!("{id_pfx}-magic-toggle")),
                                    enabled,
                                    live,
                                    Some("Agents can illustrate replies with openly licensed Openverse photos"),
                                    cx.listener(move |this, _ev, _w, cx| {
                                        this.set_magic_images(json!({ "enabled": !enabled }), cx);
                                    }),
                                )
                                .into_any_element(),
                            ))
                            .when(enabled, |d| {
                                d.pb(px(6.0))
                                    .pl(px(4.0))
                                    .child(
                                        div()
                                            .text_size(px(11.0))
                                            .text_color(colors::TEXT_MUTED())
                                            .child(status_line),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .flex_wrap()
                                            .items_center()
                                            .gap(px(6.0))
                                            .child(
                                                sheet_button(
                                                    SharedString::from(format!("{id_pfx}-magic-enter-key")),
                                                    None,
                                                    if has_key { "Replace key" } else { "I have a key" },
                                                    ActionTone::Secondary,
                                                    live,
                                                )
                                                .when(live, |b| {
                                                    b.on_click(cx.listener(move |this, _ev, _w, cx| {
                                                        this.devices_ui.magic_status = None;
                                                        this.devices_ui.magic_mode = if mode == MagicImagesUiMode::EnterKey {
                                                            MagicImagesUiMode::None
                                                        } else {
                                                            MagicImagesUiMode::EnterKey
                                                        };
                                                        cx.notify();
                                                    }))
                                                }),
                                            )
                                            .child(
                                                sheet_button(
                                                    SharedString::from(format!("{id_pfx}-magic-get-key")),
                                                    None,
                                                    "Get a key",
                                                    ActionTone::Secondary,
                                                    live,
                                                )
                                                .when(live, |b| {
                                                    b.on_click(cx.listener(move |this, _ev, _w, cx| {
                                                        this.devices_ui.magic_status = None;
                                                        this.devices_ui.magic_mode = if mode == MagicImagesUiMode::RegisterKey {
                                                            MagicImagesUiMode::None
                                                        } else {
                                                            MagicImagesUiMode::RegisterKey
                                                        };
                                                        cx.notify();
                                                    }))
                                                }),
                                            )
                                            .when(has_key, |row| {
                                                row.child(
                                                    sheet_button(
                                                        SharedString::from(format!("{id_pfx}-magic-remove-key")),
                                                        None,
                                                        "Remove key",
                                                        ActionTone::Secondary,
                                                        live,
                                                    )
                                                    .when(live, |b| {
                                                        b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                            this.set_magic_images(json!({ "clearKey": true }), cx);
                                                        }))
                                                    }),
                                                )
                                            }),
                                    )
                                    .when(mode == MagicImagesUiMode::EnterKey, |col| {
                                        col.child(
                                            div()
                                                .flex()
                                                .flex_col()
                                                .gap(px(6.0))
                                                .child(self.devices_ui.magic_client_id_input.clone())
                                                .child(self.devices_ui.magic_client_secret_input.clone())
                                                .child(
                                                    div()
                                                        .flex()
                                                        .items_center()
                                                        .gap(px(6.0))
                                                        .child(
                                                            sheet_button(
                                                                SharedString::from(format!("{id_pfx}-magic-save-key")),
                                                                None,
                                                                "Save key",
                                                                ActionTone::Primary,
                                                                live,
                                                            )
                                                            .when(live, |b| {
                                                                b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                                    this.save_magic_images_key(cx);
                                                                }))
                                                            }),
                                                        )
                                                        .child(
                                                            sheet_button(
                                                                SharedString::from(format!("{id_pfx}-magic-cancel-key")),
                                                                None,
                                                                "Cancel",
                                                                ActionTone::Secondary,
                                                                live,
                                                            )
                                                            .when(live, |b| {
                                                                b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                                    this.devices_ui.magic_mode = MagicImagesUiMode::None;
                                                                    cx.notify();
                                                                }))
                                                            }),
                                                        ),
                                                ),
                                        )
                                    })
                                    .when(mode == MagicImagesUiMode::RegisterKey, |col| {
                                        col.child(
                                            div()
                                                .flex()
                                                .flex_col()
                                                .gap(px(6.0))
                                                .child(self.devices_ui.magic_reg_name_input.clone())
                                                .child(self.devices_ui.magic_reg_email_input.clone())
                                                .child(
                                                    div()
                                                        .flex()
                                                        .items_center()
                                                        .gap(px(6.0))
                                                        .child(
                                                            sheet_button(
                                                                SharedString::from(format!("{id_pfx}-magic-reg-submit")),
                                                                None,
                                                                if snap.magic_busy { "Registering…" } else { "Register" },
                                                                ActionTone::Primary,
                                                                live && !snap.magic_busy,
                                                            )
                                                            .when(live && !snap.magic_busy, |b| {
                                                                b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                                    this.register_magic_images_key(cx);
                                                                }))
                                                            }),
                                                        )
                                                        .child(
                                                            sheet_button(
                                                                SharedString::from(format!("{id_pfx}-magic-reg-cancel")),
                                                                None,
                                                                "Cancel",
                                                                ActionTone::Secondary,
                                                                live,
                                                            )
                                                            .when(live, |b| {
                                                                b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                                    this.devices_ui.magic_mode = MagicImagesUiMode::None;
                                                                    cx.notify();
                                                                }))
                                                            }),
                                                        ),
                                                ),
                                        )
                                    })
                                    .when_some(snap.magic_status.clone(), |col, msg| {
                                        col.child(
                                            div()
                                                .text_size(px(11.0))
                                                .text_color(colors::TEXT_SECONDARY())
                                                .child(msg),
                                        )
                                    })
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .justify_between()
                                            .gap(px(8.0))
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(colors::TEXT_SECONDARY())
                                                    .child("Licence"),
                                            )
                                            .child(
                                                div()
                                                    .flex()
                                                    .items_center()
                                                    .gap(px(4.0))
                                                    .child(
                                                        pill(
                                                            format!("{id_pfx}-magic-lic-any"),
                                                            "Any open",
                                                            licence == "any",
                                                        )
                                                        .when(live, |b| {
                                                            b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                                this.set_magic_images(json!({ "licence": "any" }), cx);
                                                            }))
                                                        }),
                                                    )
                                                    .child(
                                                        pill(
                                                            format!("{id_pfx}-magic-lic-comm"),
                                                            "Commercial",
                                                            licence == "commercial",
                                                        )
                                                        .when(live, |b| {
                                                            b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                                this.set_magic_images(json!({ "licence": "commercial" }), cx);
                                                            }))
                                                        }),
                                                    )
                                                    .child(
                                                        pill(
                                                            format!("{id_pfx}-magic-lic-cc0"),
                                                            "No credit",
                                                            licence == "cc0",
                                                        )
                                                        .when(live, |b| {
                                                            b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                                this.set_magic_images(json!({ "licence": "cc0" }), cx);
                                                            }))
                                                        }),
                                                    ),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .justify_between()
                                            .gap(px(8.0))
                                            .child(
                                                div()
                                                    .text_size(px(11.5))
                                                    .text_color(colors::TEXT_SECONDARY())
                                                    .child("Hide sensitive images"),
                                            )
                                            .child(toggle_switch(
                                                SharedString::from(format!("{id_pfx}-magic-sensitive-toggle")),
                                                hide_sensitive,
                                                live,
                                                Some("Send mature=false to Openverse"),
                                                cx.listener(move |this, _ev, _w, cx| {
                                                    this.set_magic_images(
                                                        json!({ "hideSensitive": !hide_sensitive }),
                                                        cx,
                                                    );
                                                }),
                                            )),
                                    )
                            })
                    })
                    .child({
                        // Web search: backend (Auto / SearXNG / donsetch / None), SearXNG URL or peer, share toggle.
                        let ws = snap.settings.web_search.clone().unwrap_or_default();
                        let backend = ws.backend.clone().unwrap_or_else(|| "auto".to_string());
                        let peer_id = ws.peer_id.clone();
                        let searxng_url = ws.searxng_url.clone();
                        let share_searxng = ws.share_searxng == Some(true);
                        let linked_peers: Vec<(String, String)> = snap
                            .peers
                            .iter()
                            .filter(|p| p.state == PeerLinkState::Linked)
                            .map(|p| (p.device_id.clone(), p.name.clone()))
                            .collect();
                        let show_searxng = backend != "donsetch" && backend != "none";
                        let ws_pill = |id: String, label: String, selected: bool| {
                            div()
                                .id(SharedString::from(id))
                                .px(px(8.0))
                                .py(px(3.0))
                                .rounded(px(6.0))
                                .text_size(px(11.0))
                                .border_1()
                                .border_color(if selected {
                                    colors::ACCENT_LEAF()
                                } else {
                                    colors::BORDER_SUBTLE()
                                })
                                .bg(if selected {
                                    tint(colors::ACCENT_LEAF(), 0.16)
                                } else {
                                    colors::BG_ELEVATED()
                                })
                                .text_color(if selected {
                                    colors::TEXT_PRIMARY()
                                } else {
                                    colors::TEXT_SECONDARY()
                                })
                                .cursor_pointer()
                                .child(label)
                        };
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(setting(
                                "Web search",
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(4.0))
                                    .children(
                                        [
                                            ("auto", "Auto"),
                                            ("searxng", "SearXNG"),
                                            ("donsetch", "donsetch"),
                                            ("none", "None"),
                                        ]
                                        .into_iter()
                                        .map(|(val, label)| {
                                            let ws_clone = ws.clone();
                                            ws_pill(
                                                format!("{id_pfx}-ws-backend-{val}"),
                                                label.to_string(),
                                                backend == val,
                                            )
                                            .when(live, |b| {
                                                b.on_click(cx.listener(move |this, _ev, _w, cx| {
                                                    let mut next = ws_clone.clone();
                                                    next.backend = Some(val.to_string());
                                                    this.set_web_search(next, cx);
                                                }))
                                            })
                                        }),
                                    )
                                    .into_any_element(),
                            ))
                            .when(show_searxng, |d| {
                                let ws_for_local = ws.clone();
                                let ws_for_share = ws.clone();
                                d.pb(px(6.0))
                                    .pl(px(4.0))
                                    .when(!linked_peers.is_empty(), |col| {
                                        col.child(
                                            div()
                                                .flex()
                                                .flex_wrap()
                                                .items_center()
                                                .justify_between()
                                                .gap(px(6.0))
                                                .child(
                                                    div()
                                                        .text_size(px(11.5))
                                                        .text_color(colors::TEXT_SECONDARY())
                                                        .child("SearXNG source"),
                                                )
                                                .child(
                                                    div()
                                                        .flex()
                                                        .flex_wrap()
                                                        .items_center()
                                                        .gap(px(4.0))
                                                        .child(
                                                            ws_pill(
                                                                format!("{id_pfx}-ws-src-local"),
                                                                "Local URL".to_string(),
                                                                peer_id.is_none(),
                                                            )
                                                            .when(live, |b| {
                                                                b.on_click(cx.listener(move |this, _ev, _w, cx| {
                                                                    let mut next = ws_for_local.clone();
                                                                    next.peer_id = None;
                                                                    this.set_web_search(next, cx);
                                                                }))
                                                            }),
                                                        )
                                                        .children(linked_peers.iter().map(|(pid, pname)| {
                                                            let pid_c = pid.clone();
                                                            let ws_c = ws.clone();
                                                            ws_pill(
                                                                format!("{id_pfx}-ws-src-{pid}"),
                                                                pname.clone(),
                                                                peer_id.as_deref() == Some(pid.as_str()),
                                                            )
                                                            .when(live, |b| {
                                                                b.on_click(cx.listener(move |this, _ev, _w, cx| {
                                                                    let mut next = ws_c.clone();
                                                                    next.peer_id = Some(pid_c.clone());
                                                                    this.set_web_search(next, cx);
                                                                }))
                                                            })
                                                        })),
                                                ),
                                        )
                                    })
                                    .when(peer_id.is_none(), |col| {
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
                                                    .when(live, |b| {
                                                        b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                            this.save_searxng_url(cx);
                                                        }))
                                                    }),
                                                ),
                                        )
                                    })
                                    .when(peer_id.is_none() && searxng_url.is_some(), |col| {
                                        col.child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .justify_between()
                                                .gap(px(8.0))
                                                .child(
                                                    div()
                                                        .text_size(px(11.5))
                                                        .text_color(colors::TEXT_SECONDARY())
                                                        .child("Share SearXNG with linked devices"),
                                                )
                                                .child(toggle_switch(
                                                    SharedString::from(format!("{id_pfx}-ws-share-toggle")),
                                                    share_searxng,
                                                    live,
                                                    Some("Allow linked mesh devices to search through this device's SearXNG"),
                                                    cx.listener(move |this, _ev, _w, cx| {
                                                        let mut next = ws_for_share.clone();
                                                        next.share_searxng = if !share_searxng { Some(true) } else { None };
                                                        this.set_web_search(next, cx);
                                                    }),
                                                )),
                                        )
                                    })
                            })
                    })
                    .when(cfg!(target_os = "windows"), |d| {
                        d.child(setting(
                            "Run in background",
                            toggle_switch(
                                SharedString::from(format!("{id_pfx}-bg-toggle")),
                                background,
                                live,
                                Some("Closing the window keeps teacode in the tray"),
                                cx.listener(move |_this, _ev, _w, cx| {
                                    // After this update: the tray may need the window.
                                    let me = cx.entity();
                                    cx.defer(move |cx| {
                                        crate::tray::set_run_in_background(cx, !background);
                                        me.update(cx, |_, cx| cx.notify());
                                    });
                                }),
                            )
                            .into_any_element(),
                        ))
                        .child(setting(
                            "Launch at startup",
                            toggle_switch(
                                SharedString::from(format!("{id_pfx}-startup-toggle")),
                                startup,
                                live,
                                Some("Start in the tray when you sign in"),
                                cx.listener(move |_this, _ev, _w, cx| {
                                    // After this update: the tray may need the window.
                                    let me = cx.entity();
                                    cx.defer(move |cx| {
                                        crate::tray::set_launch_at_startup(cx, !startup);
                                        me.update(cx, |_, cx| cx.notify());
                                    });
                                }),
                            )
                            .into_any_element(),
                        ))
                        .child(setting(
                            "Notifications",
                            pref_toggle("notify-toggle", notifs, true, "Agent replies, questions and failures while teacode is in the background", crate::tray::set_notifications, cx),
                        ))
                        .child(setting(
                            "Notification sound",
                            pref_toggle("notify-sound-toggle", sound, notifs, "A short chime with each notification", crate::tray::set_notification_sound, cx),
                        ))
                        .child(setting(
                            "Flash when an agent finishes",
                            pref_toggle("notify-flash-toggle", flash, true, "The tray icon and taskbar button light up", crate::tray::set_flash_on_done, cx),
                        ))
                    })
            });

        // Pairing section (phone / browser / CLI)
        let pairing_section: AnyElement = match &snap.pairing {
            PairingUiState::Idle => div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(10.0))
                .pt(px(8.0))
                .border_t_1()
                .border_color(colors::BORDER_SUBTLE())
                .child(
                    div()
                        .text_size(px(11.5))
                        .text_color(colors::TEXT_MUTED())
                        .child("Connect a phone, browser, or CLI"),
                )
                .child(
                    sheet_button(
                        SharedString::from(format!("{id_pfx}-pair-btn")),
                        None,
                        "Pair a device",
                        ActionTone::Secondary,
                        live,
                    )
                    .when(live, |d| {
                        d.on_click(
                            cx.listener(|this, _ev, _w, cx| this.prompt_pairing_warning(cx)),
                        )
                    }),
                )
                .into_any_element(),

            PairingUiState::ConfirmWarning => card(
                tint(colors::ACCENT_AMBER(), 0.38),
                tint(colors::ACCENT_AMBER(), 0.08),
            )
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(px(10.0))
                    .child(
                        div()
                            .mt(px(1.0))
                            .flex_shrink_0()
                            .child(icon(Icon::Warning, scale::ICON_LG, colors::ACCENT_AMBER())),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(12.0))
                            .line_height(px(17.0))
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
                        sheet_button(
                            SharedString::from(format!("{id_pfx}-warn-cancel")),
                            None,
                            "Cancel",
                            ActionTone::Secondary,
                            live,
                        )
                        .when(live, |d| {
                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                this.devices_ui.pairing = PairingUiState::Idle;
                                cx.notify();
                            }))
                        }),
                    )
                    .child(
                        sheet_button(
                            SharedString::from(format!("{id_pfx}-warn-confirm")),
                            None,
                            "Pair a device",
                            ActionTone::Primary,
                            live,
                        )
                        .when(live, |d| {
                            d.on_click(cx.listener(|this, _ev, _w, cx| this.begin_pairing(cx)))
                        }),
                    ),
            )
            .into_any_element(),

            PairingUiState::Requesting => div()
                .pt(px(8.0))
                .border_t_1()
                .border_color(colors::BORDER_SUBTLE())
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(icon(
                    Icon::ArrowClockwise,
                    scale::ICON,
                    colors::TEXT_SECONDARY(),
                ))
                .child(
                    div()
                        .text_size(px(12.0))
                        .text_color(colors::TEXT_SECONDARY())
                        .child("Generating pairing code…"),
                )
                .into_any_element(),

            PairingUiState::Active(code) => {
                let remaining = remaining_secs_until(&code.expires_at).unwrap_or(0);
                let expired = remaining <= 0;
                let raw_code = normalize_pairing_code(&code.code);
                let (address, qr_payload) = pairing_address_and_qr(
                    &code.addresses,
                    &self.remote_ui.status.serve,
                    &code.code,
                );
                let qr_el = (!expired)
                    .then(|| qr_payload.as_deref().and_then(|p| qr::render_qr(p, 120.0)))
                    .flatten();

                card(
                    if expired {
                        tint(colors::ACCENT_AMBER(), 0.35)
                    } else {
                        tint(colors::ACCENT_LEAF(), 0.28)
                    },
                    colors::BG_ELEVATED(),
                )
                .flex()
                .items_center()
                .gap(px(12.0))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(section_label("Pairing code"))
                                .child(
                                    div()
                                        .text_size(px(11.0))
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
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(addr),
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
                                            Some(if copied_recently {
                                                Icon::Check
                                            } else {
                                                Icon::Copy
                                            }),
                                            if copied_recently {
                                                "Copied"
                                            } else {
                                                "Copy code"
                                            },
                                            ActionTone::Secondary,
                                            live,
                                        )
                                        .when(live, |d| {
                                            d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                                this.devices_ui.copied_at = Some(Instant::now());
                                                this.copy_with_toast(
                                                    raw_code.clone(),
                                                    "pairing code",
                                                    cx,
                                                );
                                            }))
                                        }),
                                    )
                                })
                                .when(expired, |d| {
                                    d.child(
                                        sheet_button(
                                            SharedString::from(format!("{id_pfx}-new-code")),
                                            None,
                                            "New code",
                                            ActionTone::Primary,
                                            live,
                                        )
                                        .when(live, |d| {
                                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.begin_pairing(cx)
                                            }))
                                        }),
                                    )
                                })
                                .child(
                                    sheet_button(
                                        SharedString::from(format!("{id_pfx}-pair-cancel")),
                                        None,
                                        "Cancel",
                                        ActionTone::Quiet,
                                        live,
                                    )
                                    .when(live, |d| {
                                        d.on_click(cx.listener(|this, _ev, _w, cx| {
                                            this.cancel_pairing(cx)
                                        }))
                                    }),
                                ),
                        ),
                )
                .children(qr_el)
                .into_any_element()
            }

            PairingUiState::Completed(dev) => card(
                tint(colors::ACCENT_GREEN(), 0.35),
                tint(colors::ACCENT_GREEN(), 0.08),
            )
            .flex()
            .items_center()
            .gap(px(10.0))
            .child(icon(Icon::Check, scale::ICON_LG, colors::ACCENT_GREEN()))
            .child(heading(
                format!("Paired {}", dev.name).into(),
                "It can connect from now on".into(),
            ))
            .child(
                sheet_button(
                    SharedString::from(format!("{id_pfx}-pair-done")),
                    None,
                    "Done",
                    ActionTone::Secondary,
                    live,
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

        let this_device_section = div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(section_label("This device").px(px(2.0)))
            .child(
                this_device_card
                    .child(self.render_app_icon_picker(&snap.settings, snap.app_icon_open, id_pfx, live, cx))
                    .child(pairing_section),
            );

        // 3. "Linked devices" (linked Mesh peers + paired clients)
        let linked_peers: Vec<&PeerInfo> = snap
            .peers
            .iter()
            .filter(|p| p.state == PeerLinkState::Linked)
            .collect();
        let tailnet_peers: Vec<&PeerInfo> = snap
            .peers
            .iter()
            .filter(|p| p.state != PeerLinkState::Linked)
            .collect();

        let linked_peer_rows: Vec<AnyElement> = linked_peers
            .iter()
            .map(|peer| {
                let is_confirming =
                    live && snap.confirm_unlink_id.as_deref() == Some(peer.device_id.as_str());
                let pid_confirm = peer.device_id.clone();
                let pid_arm = peer.device_id.clone();
                let health = peer_health_color(peer);
                let focused = live && self.devices_ui.focus_device.as_deref() == Some(peer.device_id.as_str());
                let rtt = peer
                    .rtt_ms
                    .map(|r| format!("{} ms", r.round() as u32))
                    .unwrap_or_else(|| "Connected".into());
                let dns = peer
                    .tailscale
                    .as_ref()
                    .map(|t| t.dns_name.as_str())
                    .unwrap_or("");
                let detail = [Some(rtt), peer.host_name.clone(), (!dns.is_empty()).then(|| dns.to_string())]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" · ");

                div()
                    .id(SharedString::from(format!("{id_pfx}-peer-{}", peer.device_id)))
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if is_confirming {
                        tint(colors::ACCENT_RED(), 0.35)
                    } else if focused {
                        tint(colors::ACCENT_LEAF(), 0.6)
                    } else {
                        colors::BORDER_SUBTLE()
                    })
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .child(
                        div()
                            .size(px(scale::CONTROL))
                            .flex_shrink_0()
                            .rounded(px(scale::RADIUS))
                            .bg(tint(health, 0.12))
                            .border_1()
                            .border_color(tint(health, 0.30))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon(os_icon(peer.os.as_deref()), scale::ICON, health)),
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
                                            .text_color(colors::TEXT_PRIMARY())
                                            .child(peer.name.clone()),
                                    ),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .font_family(MONO_FONT)
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(detail),
                            ),
                    )
                    .child(if is_confirming {
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(4.0))
                            .child(
                                inline_action(
                                    SharedString::from(format!(
                                        "{id_pfx}-unl-cancel-{}",
                                        peer.device_id
                                    )),
                                    "Cancel",
                                    ActionTone::Quiet,
                                )
                                .on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.devices_ui.confirm_unlink_id = None;
                                    cx.notify();
                                })),
                            )
                            .child(
                                inline_action(
                                    SharedString::from(format!(
                                        "{id_pfx}-unl-ok-{}",
                                        peer.device_id
                                    )),
                                    "Unlink",
                                    ActionTone::Destructive,
                                )
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.unlink_peer(pid_confirm.clone(), cx);
                                })),
                            )
                            .into_any_element()
                    } else {
                        inline_action(
                            SharedString::from(format!("{id_pfx}-unl-{}", peer.device_id)),
                            "Unlink",
                            ActionTone::Quiet,
                        )
                        .when(live, |d| {
                            d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.devices_ui.confirm_unlink_id = Some(pid_arm.clone());
                                this.devices_ui.linking_peer_id = None;
                                cx.notify();
                            }))
                        })
                        .into_any_element()
                    })
                    .into_any_element()
            })
            .collect();

        // Paired client devices (phones / browsers / CLIs)
        let paired_rows: Vec<AnyElement> = snap
            .devices
            .iter()
            .filter(|d| d.kind != ClientKind::Daemon)
            .map(|dev| {
                let is_renaming =
                    live && self.devices_ui.renaming_id.as_deref() == Some(dev.id.as_str());
                let is_confirming =
                    live && self.devices_ui.confirm_revoke_id.as_deref() == Some(dev.id.as_str());
                let dev_id_rename = dev.id.clone();
                let dev_name_rename = dev.name.clone();
                let dev_id_revoke = dev.id.clone();
                let dev_id_confirm = dev.id.clone();

                let status_line = if dev.online {
                    div()
                        .text_size(px(11.0))
                        .text_color(colors::ACCENT_LEAF())
                        .child("Online")
                } else {
                    let seen = dev
                        .last_seen_at
                        .as_deref()
                        .map(relative_time)
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("Last seen {s}"))
                        .unwrap_or_else(|| "Not connected yet".to_string());
                    div()
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .child(seen)
                };

                let controls: AnyElement = if is_renaming {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-rcancel-{}", dev.id)),
                                "Cancel",
                                ActionTone::Quiet,
                            )
                            .on_click(
                                cx.listener(|this, _ev, _w, cx| this.cancel_rename_device(cx)),
                            ),
                        )
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-save-{}", dev.id)),
                                "Save",
                                ActionTone::Primary,
                            )
                            .on_click(
                                cx.listener(|this, _ev, _w, cx| this.commit_rename_device(cx)),
                            ),
                        )
                        .into_any_element()
                } else if is_confirming {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-rev-cancel-{}", dev.id)),
                                "Cancel",
                                ActionTone::Quiet,
                            )
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                this.devices_ui.confirm_revoke_id = None;
                                cx.notify();
                            })),
                        )
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-rev-confirm-{}", dev.id)),
                                "Revoke",
                                ActionTone::Destructive,
                            )
                            .on_click(cx.listener(move |this, _ev, _w, cx| {
                                this.revoke_device(dev_id_confirm.clone(), cx)
                            })),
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
                                row_icon_button(
                                    SharedString::from(format!("{id_pfx}-ren-{}", dev.id)),
                                    Icon::PencilSimple,
                                    colors::TEXT_SECONDARY(),
                                    false,
                                )
                                .tooltip(tooltip("Rename", None))
                                .on_click(cx.listener(
                                    move |this, _ev, window, cx| {
                                        this.start_rename_device(
                                            dev_id_rename.clone(),
                                            dev_name_rename.clone(),
                                            window,
                                            cx,
                                        );
                                    },
                                )),
                            )
                            .child(
                                row_icon_button(
                                    SharedString::from(format!("{id_pfx}-rev-{}", dev.id)),
                                    Icon::Trash,
                                    colors::TEXT_MUTED(),
                                    true,
                                )
                                .tooltip(tooltip("Revoke access", None))
                                .on_click(cx.listener(
                                    move |this, _ev, _w, cx| {
                                        this.devices_ui.renaming_id = None;
                                        this.devices_ui.confirm_revoke_id =
                                            Some(dev_id_revoke.clone());
                                        cx.notify();
                                    },
                                )),
                            )
                        })
                        .into_any_element()
                };

                div()
                    .id(SharedString::from(format!("{id_pfx}-dev-{}", dev.id)))
                    .w_full()
                    .h(px(48.0))
                    .px(px(10.0))
                    .rounded(px(scale::RADIUS_CARD))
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
                            .size(px(scale::CONTROL))
                            .flex_shrink_0()
                            .rounded(px(scale::RADIUS))
                            .bg(if dev.online {
                                tint(colors::ACCENT_LEAF(), 0.10)
                            } else {
                                colors::BG_ELEVATED()
                            })
                            .border_1()
                            .border_color(if dev.online {
                                tint(colors::ACCENT_LEAF(), 0.28)
                            } else {
                                colors::BORDER_SUBTLE()
                            })
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(icon(
                                device_icon(dev.kind),
                                scale::ICON,
                                if dev.online {
                                    colors::ACCENT_LEAF()
                                } else {
                                    colors::TEXT_MUTED()
                                },
                            )),
                    )
                    .child(if is_renaming {
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(self.devices_ui.rename_input.clone())
                            .into_any_element()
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
                                    .text_size(px(12.5))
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

        let linked_section = div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(section_label("Linked devices").px(px(2.0)))
            .child(if linked_peer_rows.is_empty() && paired_rows.is_empty() {
                div()
                    .py(px(10.0))
                    .px(px(4.0))
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(if self.devices_ui.loading && snap.peers_loading {
                        "Loading…"
                    } else {
                        "No linked or paired devices yet"
                    })
                    .into_any_element()
            } else {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .children(linked_peer_rows)
                    .children(paired_rows)
                    .into_any_element()
            });

        // 4. "On your tailnet" (linkable / installable / incompatible / offline)
        let tailnet_rows: Vec<AnyElement> = tailnet_peers
            .iter()
            .map(|peer| {
                let target = peer_install_target(peer);
                let progress = snap.install_progress.get(&target);
                let is_linking =
                    live && snap.linking_peer_id.as_deref() == Some(peer.device_id.as_str());
                let pid_link = peer.device_id.clone();
                let pid_confirm = peer.device_id.clone();
                let pid_install = peer.device_id.clone();
                let pid_upgrade = peer.device_id.clone();

                let state_badge = match peer.state {
                    PeerLinkState::Linkable => ("Linkable", colors::ACCENT_LEAF()),
                    PeerLinkState::Installable => ("SSH ready", colors::ACCENT_BLUE()),
                    PeerLinkState::Incompatible => ("Update needed", colors::ACCENT_AMBER()),
                    PeerLinkState::Offline => ("Offline", colors::TEXT_MUTED()),
                    _ => ("Tailnet", colors::TEXT_MUTED()),
                };

                let subtitle = match peer.state {
                    PeerLinkState::Offline => peer
                        .last_seen
                        .as_deref()
                        .map(relative_time)
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("Last seen {s}"))
                        .unwrap_or_else(|| "Unreachable".into()),
                    PeerLinkState::Installable => format!(
                        "ssh {}",
                        peer.ssh
                            .as_ref()
                            .map(|s| s.host.as_str())
                            .unwrap_or(peer.name.as_str())
                    ),
                    PeerLinkState::Incompatible => peer
                        .teacode
                        .as_ref()
                        .map(|t| format!("teacode v{} (protocol {})", t.version, t.protocol))
                        .unwrap_or_else(|| "Incompatible protocol".into()),
                    _ => peer
                        .tailscale
                        .as_ref()
                        .map(|t| t.dns_name.clone())
                        .unwrap_or_else(|| {
                            if peer.same_user {
                                "Same Tailscale user".into()
                            } else {
                                "Requires pairing code".into()
                            }
                        }),
                };
                // The host name it reports ("XRSimPC") after what it's called here ("coi-sim").
                let subtitle = match peer.host_name.as_deref() {
                    Some(host) => format!("{host} · {subtitle}"),
                    None => subtitle,
                };

                let action_el: Option<AnyElement> = if is_linking {
                    None
                } else {
                    match peer.state {
                        PeerLinkState::Linkable => Some(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-link-{}", peer.device_id)),
                                "Link",
                                ActionTone::Primary,
                            )
                            .when(live, |d| {
                                d.on_click(cx.listener(move |this, _ev, window, cx| {
                                    this.start_link_peer(pid_link.clone(), window, cx);
                                }))
                            })
                            .into_any_element(),
                        ),
                        PeerLinkState::Installable
                            if peer.ssh.as_ref().is_some_and(|s| s.installable) =>
                        {
                            Some(
                                inline_action(
                                    SharedString::from(format!(
                                        "{id_pfx}-inst-{}",
                                        peer.device_id
                                    )),
                                    "Install over SSH",
                                    ActionTone::Primary,
                                )
                                .when(live, |d| {
                                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.install_or_upgrade_peer(
                                            pid_install.clone(),
                                            false,
                                            cx,
                                        );
                                    }))
                                })
                                .into_any_element(),
                            )
                        }
                        PeerLinkState::Incompatible
                            if peer.ssh.as_ref().is_some_and(|s| s.installable) =>
                        {
                            Some(
                                inline_action(
                                    SharedString::from(format!("{id_pfx}-upg-{}", peer.device_id)),
                                    "Upgrade",
                                    ActionTone::Secondary,
                                )
                                .when(live, |d| {
                                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.install_or_upgrade_peer(
                                            pid_upgrade.clone(),
                                            true,
                                            cx,
                                        );
                                    }))
                                })
                                .into_any_element(),
                            )
                        }
                        _ => None,
                    }
                };

                // Link confirmation card (verbatim warning + optional code input)
                let link_confirm_el: Option<AnyElement> = is_linking.then(|| {
                    div()
                        .mt(px(8.0))
                        .p(px(10.0))
                        .rounded(px(scale::RADIUS))
                        .bg(tint(colors::ACCENT_AMBER(), 0.08))
                        .border_1()
                        .border_color(tint(colors::ACCENT_AMBER(), 0.35))
                        .flex()
                        .flex_col()
                        .gap(px(8.0))
                        .child(
                            div()
                                .flex()
                                .items_start()
                                .gap(px(8.0))
                                .child(icon(Icon::Warning, scale::ICON, colors::ACCENT_AMBER()))
                                .child(
                                    div()
                                        .flex_1()
                                        .text_size(px(11.5))
                                        .line_height(px(16.0))
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child(PAIRING_WARNING_TEXT),
                                ),
                        )
                        .when(!peer.same_user, |d| {
                            d.child(self.devices_ui.link_code_input.clone())
                        })
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_end()
                                .gap(px(6.0))
                                .child(
                                    inline_action(
                                        SharedString::from(format!(
                                            "{id_pfx}-lcan-{}",
                                            peer.device_id
                                        )),
                                        "Cancel",
                                        ActionTone::Quiet,
                                    )
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.devices_ui.linking_peer_id = None;
                                        cx.notify();
                                    })),
                                )
                                .child(
                                    inline_action(
                                        SharedString::from(format!(
                                            "{id_pfx}-lok-{}",
                                            peer.device_id
                                        )),
                                        if peer.same_user {
                                            "Link device"
                                        } else {
                                            "Link with code"
                                        },
                                        ActionTone::Primary,
                                    )
                                    .on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.confirm_link_peer(pid_confirm.clone(), cx);
                                    })),
                                ),
                        )
                        .into_any_element()
                });

                // Opt-in: also set up the Discord sandbox on that PC.
                let sandbox_el: Option<AnyElement> = (!is_linking
                    && matches!(
                        peer.state,
                        PeerLinkState::Installable | PeerLinkState::Incompatible
                    )
                    && peer.ssh.as_ref().is_some_and(|s| s.installable))
                .then(|| {
                    let on = self.devices_ui.install_sandbox;
                    div()
                        .mt(px(8.0))
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .child(toggle_switch(
                            SharedString::from(format!("{id_pfx}-sandbox-{}", peer.device_id)),
                            on,
                            live,
                            None,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.devices_ui.install_sandbox = !on;
                                cx.notify();
                            }),
                        ))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .flex()
                                .flex_col()
                                .child(
                                    div()
                                        .text_size(px(11.5))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child("Sandbox for Discord friends"),
                                )
                                .child(
                                    div()
                                        .text_size(px(10.5))
                                        .text_color(colors::TEXT_MUTED())
                                        .child("adds a hidden srt-sandbox user on that PC so friends' Discord sessions run sandboxed"),
                                ),
                        )
                        .into_any_element()
                });

                // Live SSH install progress timeline
                let timeline_el: Option<AnyElement> = progress.filter(|p| !p.is_empty()).map(|steps| {
                    div()
                        .mt(px(8.0))
                        .pt(px(8.0))
                        .border_t_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .children(INSTALL_STEPS.iter().filter_map(|(step_key, label)| {
                            let hit = steps.iter().find(|s| s.step == *step_key)?;
                            let c = match hit.status.as_str() {
                                "done" => colors::ACCENT_GREEN(),
                                "running" => colors::ACCENT_AMBER(),
                                "failed" => colors::ACCENT_RED(),
                                _ => colors::TEXT_MUTED(),
                            };
                            Some(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(7.0))
                                    .child(if hit.status == "running" {
                                        pulse_dot(
                                            SharedString::from(format!(
                                                "{id_pfx}-step-{}-{step_key}",
                                                peer.device_id
                                            )),
                                            c,
                                        )
                                    } else {
                                        div()
                                            .size(px(6.0))
                                            .rounded_full()
                                            .bg(c)
                                            .into_any_element()
                                    })
                                    .child(
                                        div()
                                            .text_size(px(11.0))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(colors::TEXT_PRIMARY())
                                            .child(*label),
                                    )
                                    .when_some(hit.message.clone(), |d, msg| {
                                        d.child(
                                            div()
                                                .flex_1()
                                                .min_w_0()
                                                .truncate()
                                                .text_size(px(10.5))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(msg),
                                        )
                                    }),
                            )
                        }))
                        .into_any_element()
                });

                let focused = live && self.devices_ui.focus_device.as_deref() == Some(peer.device_id.as_str());
                div()
                    .id(SharedString::from(format!("{id_pfx}-ts-{}", peer.device_id)))
                    .w_full()
                    .px(px(10.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(if focused { tint(colors::ACCENT_LEAF(), 0.6) } else { colors::BORDER_SUBTLE() })
                    .when(peer.state == PeerLinkState::Offline && !focused, |d| d.opacity(0.65))
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(10.0))
                            .child(
                                div()
                                    .size(px(scale::CONTROL))
                                    .flex_shrink_0()
                                    .rounded(px(scale::RADIUS))
                                    .bg(colors::BG_ELEVATED())
                                    .border_1()
                                    .border_color(colors::BORDER_SUBTLE())
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .child(icon(os_icon(peer.os.as_deref()), scale::ICON, colors::TEXT_SECONDARY())),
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
                                                    .text_color(colors::TEXT_PRIMARY())
                                                    .child(peer.name.clone()),
                                            )
                                            .child(pill(state_badge.0.into(), state_badge.1)),
                                    )
                                    .child(
                                        div()
                                            .min_w_0()
                                            .truncate()
                                            .font_family(MONO_FONT)
                                            .text_size(px(10.5))
                                            .text_color(colors::TEXT_MUTED())
                                            .child(subtitle),
                                    ),
                            )
                            .children(action_el),
                    )
                    .children(sandbox_el)
                    .children(link_confirm_el)
                    .children(timeline_el)
                    .into_any_element()
            })
            .collect();

        let tailnet_section = div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .px(px(2.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(section_label("On your tailnet"))
                    .when(!snap.mesh_not_implemented, |d| {
                        d.child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-discover")),
                                if snap.peers_loading {
                                    "Scanning…"
                                } else {
                                    "Scan"
                                },
                                ActionTone::Quiet,
                            )
                            .when(live, |d| {
                                d.on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.discover_peers(cx);
                                }))
                            }),
                        )
                    }),
            )
            .child(if snap.mesh_not_implemented {
                div()
                    .p(px(10.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child("Mesh peer discovery is not enabled on this daemon yet.")
                    .into_any_element()
            } else if tailnet_rows.is_empty() {
                div()
                    .py(px(8.0))
                    .px(px(4.0))
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(if snap.peers_loading {
                        "Scanning tailnet…"
                    } else {
                        "No other devices found on your tailnet"
                    })
                    .into_any_element()
            } else {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .children(tailnet_rows)
                    .into_any_element()
            });

        // 5. "Local model servers" (OpenAI-compatible endpoints)
        let endpoint_rows: Vec<AnyElement> = snap
            .settings
            .endpoints
            .iter()
            .map(|ep| {
                let ep_id = ep.key().to_string();
                let is_renaming =
                    live && self.devices_ui.renaming_endpoint.as_deref() == Some(ep_id.as_str());
                let rename_id = ep_id.clone();
                let rename_name = ep.name.clone();
                let remove_id = ep_id.clone();
                let title: AnyElement = if is_renaming {
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.0))
                        .child(self.devices_ui.rename_input.clone())
                        .when_some(self.devices_ui.endpoint_rename_error.clone(), |d, err| {
                            d.child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(colors::ACCENT_RED())
                                    .child(err),
                            )
                        })
                        .into_any_element()
                } else {
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_size(px(12.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(ep.name.clone()),
                        )
                        .when(ep.has_api_key, |d| {
                            d.child(pill("API key".into(), colors::ACCENT_GREEN()))
                        })
                        .into_any_element()
                };
                let controls: AnyElement = if is_renaming {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-ep-rcancel-{ep_id}")),
                                "Cancel",
                                ActionTone::Quiet,
                            )
                            .on_click(
                                cx.listener(|this, _ev, _w, cx| this.cancel_rename_endpoint(cx)),
                            ),
                        )
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-ep-save-{ep_id}")),
                                "Save",
                                ActionTone::Primary,
                            )
                            .on_click(
                                cx.listener(|this, _ev, _w, cx| this.commit_rename_endpoint(cx)),
                            ),
                        )
                        .into_any_element()
                } else {
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(px(2.0))
                        // A row the daemon hasn't saved yet has no id to rename by.
                        .when(live && !ep.id.is_empty(), |d| {
                            d.child(
                                row_icon_button(
                                    SharedString::from(format!("{id_pfx}-ep-ren-{ep_id}")),
                                    Icon::PencilSimple,
                                    colors::TEXT_SECONDARY(),
                                    false,
                                )
                                .tooltip(tooltip("Rename", None))
                                .on_click(cx.listener(
                                    move |this, _ev, window, cx| {
                                        this.start_rename_endpoint(
                                            rename_id.clone(),
                                            rename_name.clone(),
                                            window,
                                            cx,
                                        );
                                    },
                                )),
                            )
                        })
                        .child(
                            row_icon_button(
                                SharedString::from(format!("{id_pfx}-ep-rm-{ep_id}")),
                                Icon::Trash,
                                colors::TEXT_MUTED(),
                                true,
                            )
                            .when(live, |d| {
                                d.tooltip(tooltip("Remove endpoint", None)).on_click(
                                    cx.listener(move |this, _ev, _w, cx| {
                                        this.remove_endpoint(remove_id.clone(), cx);
                                    }),
                                )
                            }),
                        )
                        .into_any_element()
                };
                div()
                    .id(SharedString::from(format!("{id_pfx}-ep-{ep_id}")))
                    .w_full()
                    .px(px(10.0))
                    .py(px(7.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .bg(colors::BG_SURFACE())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(icon(Icon::Sparkle, scale::ICON, colors::ACCENT_BLUE()))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(1.0))
                            .child(title)
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .font_family(MONO_FONT)
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(ep.base_url.clone()),
                            ),
                    )
                    .child(controls)
                    .into_any_element()
            })
            .collect();

        let add_endpoint_form: Option<AnyElement> = snap.adding_endpoint.then(|| {
            card(tint(colors::ACCENT_LEAF(), 0.25), colors::BG_SURFACE())
                .flex()
                .flex_col()
                .gap(px(8.0))
                .child(self.devices_ui.endpoint_name_input.clone())
                .child(self.devices_ui.endpoint_url_input.clone())
                .child(self.devices_ui.endpoint_key_input.clone())
                .when_some(snap.endpoint_error.clone(), |d, err| {
                    d.child(
                        div()
                            .text_size(px(11.0))
                            .text_color(colors::ACCENT_RED())
                            .child(err),
                    )
                })
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(6.0))
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-ep-cancel")),
                                "Cancel",
                                ActionTone::Quiet,
                            )
                            .when(live, |d| {
                                d.on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.devices_ui.adding_endpoint = false;
                                    this.devices_ui.endpoint_error = None;
                                    cx.notify();
                                }))
                            }),
                        )
                        .child(
                            inline_action(
                                SharedString::from(format!("{id_pfx}-ep-save")),
                                "Add server",
                                ActionTone::Primary,
                            )
                            .when(live, |d| {
                                d.on_click(cx.listener(|this, _ev, _w, cx| {
                                    this.submit_add_endpoint(cx);
                                }))
                            }),
                        ),
                )
                .into_any_element()
        });

        let endpoints_section = div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(
                div()
                    .px(px(2.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(section_label("Local model servers"))
                    .child(
                        inline_action(
                            SharedString::from(format!("{id_pfx}-ep-add-btn")),
                            if snap.adding_endpoint { "Close" } else { "+ Add" },
                            ActionTone::Quiet,
                        )
                        .when(live, |d| {
                            d.on_click(cx.listener(|this, _ev, _w, cx| {
                                this.devices_ui.adding_endpoint = !this.devices_ui.adding_endpoint;
                                this.devices_ui.endpoint_error = None;
                                cx.notify();
                            }))
                        }),
                    ),
            )
            .children(add_endpoint_form)
            .child(if endpoint_rows.is_empty() && !snap.adding_endpoint {
                div()
                    .py(px(6.0))
                    .px(px(4.0))
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child("Add a vLLM, Ollama, LM Studio, or OpenAI-compatible URL")
                    .into_any_element()
            } else {
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .children(endpoint_rows)
                    .into_any_element()
            });

        let header = sheet_header(
            id_pfx,
            icon(Icon::Laptop, scale::ICON_LG, colors::ACCENT_LEAF()).into_any_element(),
            "Devices",
            live,
            cx.listener(|this, _ev, _w, cx| this.close_devices_sheet(cx)),
        );

        let body = div()
            .id(SharedString::from(format!("{id_pfx}-scroll")))
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .scroll_area(format!("{id_pfx}-scroll"))
            .flex()
            .flex_col()
            .gap(px(14.0))
            .child(constellation)
            .child(this_device_section)
            .child(linked_section)
            .child(tailnet_section)
            .child(endpoints_section);

        self.sheet_frame(
            id_pfx,
            live,
            presence,
            cx.listener(|this, _ev, _w, cx| this.close_devices_sheet(cx)),
            vec![header, body.into_any_element()],
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoints_save_by_id_and_names_are_labels() {
        let list: Vec<OpenAICompatEndpointInfo> = serde_json::from_value(json!([
            { "id": "strata", "name": "Strata (GPU box)", "baseUrl": "http://127.0.0.1:8080/v1", "hasApiKey": true },
            // From a daemon older than ids: the name is the id.
            { "name": "lab", "baseUrl": "http://10.0.0.2:8000/v1" },
        ]))
        .unwrap();
        assert_eq!(list[0].key(), "strata");
        assert_eq!(list[1].key(), "lab");
        assert_eq!(
            endpoint_entries(&list),
            vec![
                json!({ "id": "strata", "name": "Strata (GPU box)", "baseUrl": "http://127.0.0.1:8080/v1" }),
                json!({ "name": "lab", "baseUrl": "http://10.0.0.2:8000/v1" }),
            ]
        );
        assert_eq!(check_endpoint_name("  My box (vLLM) "), Ok("My box (vLLM)".to_string()));
        assert!(check_endpoint_name("   ").is_err());
        assert!(check_endpoint_name(&"x".repeat(41)).is_err());
        assert!(check_endpoint_name("a\tb").is_err());
        assert!(check_endpoint_name(&"é".repeat(40)).is_ok());
    }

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
        assert_eq!(
            qr.as_deref(),
            Some("https://box.tail1234.ts.net#pair=ABCD-EFGH")
        );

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
        assert_eq!(
            qr.as_deref(),
            Some("https://box.tail1234.ts.net#pair=ABCD-EFGH")
        );
    }
}
