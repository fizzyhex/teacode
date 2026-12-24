//! Devices sheet (`/devices`): teacode Mesh constellation, "This device" &
//! "Available to my devices", linked peers & paired clients, tailnet discovery
//! (Link / SSH Install / Upgrade / Unlink), and local OpenAI-compatible model servers.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use gpui::{canvas, linear_color_stop, linear_gradient, point, px, size, Bounds, PaintQuad};

use super::device_settings::{mesh_layout, MeshNode, RemoteSettings, RemoteStatus};
use super::*;
use crate::protocol::{
    AuthorKind, ClientKind, DaemonSettingsInfo, DeviceDependenciesInfo, DeviceInfo, MagicImagesInfo,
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
    /// A linked device being configured over the mesh (None: this device).
    pub remote: Option<RemoteSettings>,
    /// The mesh visual panning to a new centre: when it started, and where the nodes were.
    pub pan: Option<(Instant, HashMap<String, (f32, f32)>)>,
    pub dependencies: Option<DeviceDependenciesInfo>,
    pub installing_dep: Option<String>,
    /// This device's ElevenLabs key form (Discord voice calls) is open.
    pub voice_key_open: bool,
    pub voice_key_input: Entity<TextInput>,
    /// A look at the voice downloads' progress is scheduled.
    pub voice_poll_pending: bool,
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
        voice_key_input: Entity<TextInput>,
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
                open_search_results: None,
                sandbox_tools: None,
                voice: None,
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
            remote: None,
            pan: None,
            dependencies: None,
            installing_dep: None,
            voice_key_open: false,
            voice_key_input,
            voice_poll_pending: false,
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
    pub remote: Option<RemoteSettings>,
    pub dependencies: Option<DeviceDependenciesInfo>,
    pub installing_dep: Option<String>,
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

/// A node's click: show that device's settings.
pub(super) type MeshPick = Box<dyn Fn(&ClickEvent, &mut Window, &mut App) + 'static>;

/// Draws the mesh: the device being configured in the centre, the others on
/// an orbit around it. Lines are this device's links, their pulse paced by each
/// peer's `rtt_ms`. A linked device that answers is clickable (`picks`).
#[allow(clippy::too_many_arguments)]
fn render_mesh_constellation(
    nodes: Vec<MeshNode>,
    edges: Vec<String>,
    pos: HashMap<String, (f32, f32)>,
    self_id: String,
    opened_at: Instant,
    motion_live: &std::cell::Cell<bool>,
    mut picks: HashMap<String, MeshPick>,
    id_pfx: &str,
) -> AnyElement {
    let reduce = crate::theme::reduce_motion();
    let has_linked = nodes
        .iter()
        .any(|n| n.peer.as_ref().is_some_and(|p| p.state == PeerLinkState::Linked));
    if !reduce && has_linked {
        motion_live.set(true);
    }
    let elapsed_ms = if reduce {
        0.0_f32
    } else {
        opened_at.elapsed().as_secs_f32() * 1000.0
    };
    let at = |id: &str| pos.get(id).copied().unwrap_or((0.5, 0.5));
    let from = at(&self_id);
    let lines: Vec<(PeerInfo, (f32, f32), (f32, f32))> = nodes
        .iter()
        .filter(|n| edges.contains(&n.id))
        .filter_map(|n| n.peer.clone().map(|p| (p, from, at(&n.id))))
        .collect();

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
                    background: tint(colors::TEXT_PRIMARY(), 0.08).into(),
                    border_widths: Default::default(),
                    border_color: gpui::transparent_black(),
                    border_style: Default::default(),
                });
            }

            // A line is a link of this device's: live ones pulse with the round
            // trip, ones gone offline stay faint. The tailnet floats unconnected.
            for (peer, (fx, fy), (nx, ny)) in lines.iter() {
                let x0 = ox + fx * w;
                let y0 = oy + fy * h;
                let dx = ox + nx * w - x0;
                let dy = oy + ny * h - y0;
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
                    let x = x0 + dx * frac;
                    let y = y0 + dy * frac;
                    let base_alpha = if is_linked { 0.26 } else { 0.09 };
                    let pulse_boost = if is_linked && !reduce {
                        let d1 = (frac - phase).abs();
                        let wrap_d = d1.min(1.0 - d1);
                        ((-((wrap_d / 0.11).powi(2))).exp()) * 0.72
                    } else {
                        0.0
                    };
                    let dot_r = if pulse_boost > 0.25 { 2.0 } else { 1.25 };
                    let color = if is_linked {
                        mix(colors::ACCENT_LEAF(), health, 0.65)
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

    let mut node_els: Vec<AnyElement> = Vec::new();
    // The centre last, so it sits over anything passing under it mid-pan.
    let mut ordered = nodes.clone();
    ordered.sort_by_key(|n| n.centre);
    for n in ordered {
        let (nx, ny) = at(&n.id);
        let linked = n.peer.as_ref().is_some_and(|p| p.state == PeerLinkState::Linked);
        let offline = n.peer.as_ref().is_some_and(|p| p.state == PeerLinkState::Offline);
        let health = n.peer.as_ref().map(peer_health_color).unwrap_or_else(colors::ACCENT_LEAF);
        let rtt_str = n.peer.as_ref().and_then(|p| p.rtt_ms).map(|r| format!("{}ms", r.round() as u32));
        let tag = (n.is_self && !n.centre).then_some("this");
        let extra_w = if rtt_str.is_some() { 30.0 } else { 0.0 } + if tag.is_some() { 22.0 } else { 0.0 };
        let (node_w, node_h) = if n.centre {
            ((n.name.chars().count() as f32 * 6.6 + 44.0 + extra_w).clamp(104.0, 170.0), 30.0_f32)
        } else {
            ((n.name.chars().count() as f32 * 6.2 + 36.0 + extra_w).clamp(72.0, 150.0), 26.0_f32)
        };
        let left = (nx * cw - node_w * 0.5).clamp(6.0, cw - node_w - 6.0);
        let top = (ny * ch - node_h * 0.5).clamp(6.0, ch - node_h - 6.0);
        let mark = if n.centre {
            if n.is_self { colors::ACCENT_LEAF() } else { health }
        } else if n.is_self {
            colors::ACCENT_LEAF()
        } else if linked {
            health
        } else {
            colors::TEXT_MUTED()
        };
        let tip: String = if n.centre {
            format!("Showing {}'s settings", n.name)
        } else if n.selectable {
            format!("Show {}'s settings", n.name)
        } else if offline {
            format!("{} is offline", n.name)
        } else {
            format!("Link {} to change its settings from here", n.name)
        };
        let pick = (!n.centre).then(|| picks.remove(&n.id)).flatten();
        let el = div()
            .id(SharedString::from(format!("{id_pfx}-mesh-node-{}", n.id)))
            .absolute()
            .left(px(left))
            .top(px(top))
            .w(px(node_w))
            .h(px(node_h))
            .px(px(if n.centre { 8.0 } else { 7.0 }))
            .rounded(px(999.0))
            .flex()
            .items_center()
            .justify_center()
            .gap(px(if n.centre { 6.0 } else { 5.0 }))
            .when(n.centre, |d| {
                d.bg(colors::BG_ELEVATED())
                    .border_1()
                    .border_color(tint(if n.is_self { colors::ACCENT_LEAF() } else { health }, 0.55))
                    .shadow(vec![leaf_glow(0.32, 12.0, 0.0)])
            })
            .when(!n.centre, |d| {
                d.bg(if linked || n.is_self { colors::BG_ELEVATED() } else { tint(colors::BG_SURFACE(), 0.92) })
                    .border_1()
                    .border_color(if n.is_self {
                        tint(colors::ACCENT_LEAF(), 0.42)
                    } else if linked {
                        tint(health, 0.42)
                    } else {
                        colors::BORDER_SUBTLE()
                    })
            })
            .when(offline, |d| d.opacity(0.6))
            .tooltip(tooltip(tip, None))
            .child(icon(os_icon(n.os.as_deref()), if n.centre { 12.0 } else { 11.0 }, mark))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(if n.centre { 11.0 } else { 10.5 }))
                    .font_weight(if n.centre { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                    .text_color(if n.centre || linked || n.is_self {
                        colors::TEXT_PRIMARY()
                    } else {
                        colors::TEXT_SECONDARY()
                    })
                    .child(n.name.clone()),
            )
            .when_some(tag, |d, t| {
                d.child(div().flex_shrink_0().text_size(px(9.0)).text_color(colors::ACCENT_LEAF()).child(t))
            })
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
            .when_some(pick, |d, f| {
                d.cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()).border_color(tint(colors::ACCENT_LEAF(), 0.6)))
                    .on_click(f)
            });
        node_els.push(el.into_any_element());
    }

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
        .children(node_els)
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
        // The sheet opens on this device; a linked one is a click on the mesh away.
        self.devices_ui.remote = None;
        self.devices_ui.pan = None;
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
            self.client.call("dependencies.status", "dependencies.status", json!({}));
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
        self.shown_settings_mut().memory = enabled;
        self.send_settings_patch(json!({ "memory": enabled }));
        cx.notify();
    }

    pub(super) fn set_open_search_results(&mut self, on: bool, cx: &mut Context<Self>) {
        self.shown_settings_mut().open_search_results = Some(on);
        self.send_settings_patch(json!({ "openSearchResults": on }));
        cx.notify();
    }

    pub(super) fn set_sandbox_tools(&mut self, toolchain: Option<bool>, python: Option<bool>, cx: &mut Context<Self>) {
        let mut next = self.devices_ui.settings.sandbox_tools.clone().unwrap_or_default();
        if let Some(v) = toolchain {
            next.toolchain = Some(v);
        }
        if let Some(v) = python {
            next.python = Some(v);
        }
        self.devices_ui.settings.sandbox_tools = Some(next.clone());
        if !mesh_demo::is_demo_mesh() {
            self.client.call("settings.set", "settings.set", json!({ "sandboxTools": next }));
            self.client.call("dependencies.status", "dependencies.status", json!({}));
        }
        cx.notify();
    }

    pub(super) fn install_dependency(&mut self, target: &'static str, cx: &mut Context<Self>) {
        if self.devices_ui.installing_dep.is_some() {
            return;
        }
        self.devices_ui.installing_dep = Some(target.to_string());
        if !mesh_demo::is_demo_mesh() {
            self.client.call("dependencies.install", "dependencies.install", json!({ "target": target }));
        } else {
            self.devices_ui.installing_dep = None;
        }
        cx.notify();
    }

    pub(super) fn set_magic_images(&mut self, patch: serde_json::Value, cx: &mut Context<Self>) {
        let cur = self.shown_settings_mut().magic_images.get_or_insert_with(MagicImagesInfo::default);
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
        self.send_settings_patch(json!({ "magicImages": patch }));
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
        self.shown_settings_mut().web_search = Some(next.clone());
        self.send_settings_patch(json!({ "webSearch": next }));
        cx.notify();
    }

    pub(super) fn save_searxng_url(&mut self, cx: &mut Context<Self>) {
        let raw = self.devices_ui.searxng_url_input.read(cx).value().trim().to_string();
        let mut next = self.shown_settings_mut().web_search.clone().unwrap_or_default();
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
        if tag.starts_with("peer.settings.") {
            self.handle_remote_settings_response(tag, result, cx);
            return;
        }
        if tag.starts_with("peer.dependencies.") {
            self.handle_remote_dependencies_response(tag, result, cx);
            return;
        }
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
                        self.drop_unreachable_target(cx);
                        self.configure_focused(cx);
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
                    if tag == "settings.set" {
                        self.client.call("dependencies.status", "dependencies.status", json!({}));
                    }
                }
                "dependencies.status" => {
                    if let Ok(deps) = serde_json::from_value::<DeviceDependenciesInfo>(val) {
                        let installing = deps.voice.as_ref().is_some_and(|v| v.state == "installing");
                        self.devices_ui.dependencies = Some(deps);
                        if installing {
                            self.poll_voice_install(cx);
                        }
                        cx.notify();
                    }
                }
                "dependencies.install" => {
                    self.devices_ui.installing_dep = None;
                    if let Some(deps_val) = val.get("dependencies").cloned() {
                        if let Ok(deps) = serde_json::from_value::<DeviceDependenciesInfo>(deps_val) {
                            let installing = deps.voice.as_ref().is_some_and(|v| v.state == "installing");
                            self.devices_ui.dependencies = Some(deps);
                            if installing {
                                self.poll_voice_install(cx);
                            }
                        }
                    }
                    if let Some(msg) = val.get("output").and_then(|v| v.as_str()) {
                        let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        self.toast(msg.to_string(), !ok, cx);
                    }
                    cx.notify();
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
                } else if tag == "dependencies.install" {
                    self.devices_ui.installing_dep = None;
                    self.toast(err.clone(), true, cx);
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
            remote: self.devices_ui.remote.clone(),
            dependencies: self.devices_ui.dependencies.clone(),
            installing_dep: self.devices_ui.installing_dep.clone(),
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

        // 1. The mesh: the device being configured in the centre; a click on
        // another linked device pans it there and shows its settings below.
        let self_id = self.local_device_id().unwrap_or_else(|| "self".into());
        let remote = snap.remote.clone();
        let selected_peer: Option<PeerInfo> = remote.as_ref().and_then(|r| {
            snap.peers
                .iter()
                .find(|p| p.device_id == r.device_id && super::device_settings::can_configure(p))
                .cloned()
        });
        // Opened from a device's pill: that device in the centre (configured too when it can be).
        let centre = selected_peer
            .as_ref()
            .map(|p| p.device_id.clone())
            .or_else(|| super::device_settings::pill_target(&snap.peers, self.devices_ui.focus_device.as_deref(), &self_id).0);
        let (nodes, edges) = mesh_layout(&self_id, &local_name, local_os.as_deref(), &snap.peers, centre.as_deref());
        let pos = self.mesh_positions(&nodes);
        let mut picks: HashMap<String, MeshPick> = HashMap::new();
        if live {
            for n in nodes.iter().filter(|n| n.selectable && !n.centre) {
                let target = (!n.is_self).then(|| n.id.clone());
                picks.insert(
                    n.id.clone(),
                    Box::new(cx.listener(move |this, _ev, _w, cx| this.select_devices_target(target.clone(), cx))),
                );
            }
        }
        let has_linked = snap.peers.iter().any(|p| p.state == PeerLinkState::Linked);
        let constellation = div()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(render_mesh_constellation(
                nodes,
                edges,
                pos,
                self_id.clone(),
                self.devices_ui.opened_at,
                &self.motion_live,
                picks,
                id_pfx,
            ))
            .when(has_linked, |d| {
                d.child(
                    div()
                        .w_full()
                        .flex()
                        .justify_center()
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .child(match &selected_peer {
                            Some(p) => format!("Configuring {} over the mesh.", p.name),
                            None => "Click a linked device to configure it from here.".to_string(),
                        }),
                )
            })
            .into_any_element();

        // 2. The device being configured: who it is and how it's reached.
        let shown_settings: Option<DaemonSettingsInfo> = match (&selected_peer, &remote) {
            (Some(_), Some(r)) => r.settings.clone(),
            _ => Some(snap.settings.clone()),
        };
        let remote_name = selected_peer.as_ref().map(|p| p.name.clone());
        let this_device_card = card(
            if selected_peer.is_some() { tint(colors::ACCENT_GREEN(), 0.32) } else { colors::BORDER_SUBTLE() },
            colors::BG_SURFACE(),
        )
        .py(px(0.0))
        .flex()
        .flex_col()
        .child(
            div()
                .py(px(10.0))
                .flex()
                .items_center()
                .gap(px(10.0))
                .when(shown_settings.is_some(), |d| d.border_b_1().border_color(colors::BORDER_SUBTLE()))
                .child({
                    let accent = if selected_peer.is_some() { colors::ACCENT_GREEN() } else { colors::ACCENT_LEAF() };
                    let os = selected_peer.as_ref().map(|p| p.os.clone()).unwrap_or_else(|| local_os.clone());
                    div()
                        .size(px(scale::CONTROL))
                        .flex_shrink_0()
                        .rounded(px(scale::RADIUS))
                        .bg(tint(accent, 0.10))
                        .border_1()
                        .border_color(tint(accent, 0.30))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(icon(os_icon(os.as_deref()), scale::ICON, accent))
                })
                .child(match &selected_peer {
                    Some(p) => heading(
                        p.name.clone().into(),
                        [
                            Some(p.rtt_ms.map_or("Linked".to_string(), |r| format!("Linked · {} ms", r.round() as u32))),
                            p.teacode.as_ref().map(|t| format!("teacode {}", t.version)),
                        ]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" · ")
                        .into(),
                    ),
                    None => heading(local_name.clone().into(), format!("This device · teacode {}", env!("CARGO_PKG_VERSION")).into()),
                })
                .when(selected_peer.is_some(), |d| {
                    d.child(pill("Over the mesh".into(), colors::ACCENT_GREEN())).child(
                        inline_action(
                            SharedString::from(format!("{id_pfx}-mesh-back")),
                            format!("Back to {local_name}"),
                            ActionTone::Quiet,
                        )
                        .when(live, |b| b.on_click(cx.listener(|this, _ev, _w, cx| this.select_devices_target(None, cx)))),
                    )
                }),
        )
        .when_some(shown_settings.clone(), |d, s| {
            d.child(self.render_availability_row(&s, remote_name.as_deref(), id_pfx, live, cx))
        });

        // 3. Agents: what the device's agents can do.
        let agents_section: AnyElement = match &shown_settings {
            Some(s) => div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(section_label("Agents").px(px(2.0)))
                .child(self.render_device_agents(
                    s,
                    remote_name.as_deref(),
                    &snap.peers,
                    snap.magic_mode,
                    snap.magic_status.clone(),
                    snap.magic_busy,
                    id_pfx,
                    live,
                    cx,
                ))
                .into_any_element(),
            None => {
                let name = remote_name.clone().unwrap_or_default();
                match remote.as_ref().map(|r| r.status.clone()) {
                    Some(RemoteStatus::Error(msg)) => card(tint(colors::ACCENT_RED(), 0.35), colors::BG_SURFACE())
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .child(div().flex_1().min_w_0().text_size(px(11.5)).text_color(colors::TEXT_SECONDARY()).child(msg))
                        .child(
                            inline_action(SharedString::from(format!("{id_pfx}-mesh-retry")), "Retry", ActionTone::Quiet)
                                .when(live, |b| b.on_click(cx.listener(|this, _ev, _w, cx| this.retry_remote_settings(cx)))),
                        )
                        .into_any_element(),
                    _ => div()
                        .px(px(4.0))
                        .text_size(px(11.5))
                        .text_color(colors::TEXT_MUTED())
                        .child(format!("Asking {name}…"))
                        .into_any_element(),
                }
            }
        };

        // 3a. Discord voice calls: an opt-in download, here or on the linked device being
        // configured (over the mesh). The ElevenLabs key is added on the device itself.
        let voice_row: Option<AnyElement> = {
            let (voice, pending, installing_here) = match (&selected_peer, &remote) {
                (Some(_), Some(r)) => (r.dependencies.as_ref().and_then(|d| d.voice.clone()), r.installing, r.installing),
                (Some(_), None) => (None, false, false),
                (None, _) => (
                    snap.dependencies.as_ref().and_then(|d| d.voice.clone()),
                    snap.installing_dep.is_some(),
                    snap.installing_dep.as_deref() == Some("voice"),
                ),
            };
            voice.map(|voice| {
                let has_key = shown_settings.as_ref().and_then(|s| s.voice.as_ref()).is_some_and(|v| v.has_eleven_labs_key);
                let installing = installing_here || voice.state == "installing";
                let on = voice.state == "ready";
                let sub: SharedString = match voice.fraction {
                    Some(f) if installing => format!("{} {}%", voice.detail, (f * 100.0).round() as i64).into(),
                    _ => voice.detail.clone().into(),
                };
                let control: AnyElement = if installing {
                    div()
                        .px(px(8.0))
                        .py(px(2.0))
                        .rounded(px(999.0))
                        .bg(tint(colors::TEXT_MUTED(), 0.14))
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_SECONDARY())
                        .child("Installing…")
                        .into_any_element()
                } else {
                    let (target, label, tone) = if on {
                        ("voice-remove", "Remove", ActionTone::Secondary)
                    } else if voice.state == "failed" {
                        ("voice", "Retry", ActionTone::Primary)
                    } else {
                        ("voice", "Install", ActionTone::Primary)
                    };
                    sheet_button(SharedString::from(format!("{id_pfx}-dep-voice")), None, label, tone, live && !pending)
                        .when(live && !pending, |b| b.on_click(cx.listener(move |this, _ev, _w, cx| this.install_voice(target, cx))))
                        .into_any_element()
                };
                let key_open = remote_name.is_none() && self.devices_ui.voice_key_open;
                let key_line: SharedString = match (&remote_name, has_key) {
                    (_, true) => "ElevenLabs key set: /clone can give the agent a cloned voice.".into(),
                    (Some(name), false) => format!("Optional: an ElevenLabs key lets /clone give the agent a cloned voice. Keys are added on {name} itself.").into(),
                    (None, false) => "Optional: your own ElevenLabs key lets /clone give the agent a cloned voice.".into(),
                };
                div()
                    .py(px(9.0))
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(10.0))
                            .child(heading("Discord voice calls".into(), sub))
                            .child(control),
                    )
                    .when(on, |d| {
                        d.child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(8.0))
                                .child(div().flex_1().min_w_0().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(key_line))
                                .when(remote_name.is_none(), |row| {
                                    row.child(
                                        sheet_button(
                                            SharedString::from(format!("{id_pfx}-voice-key")),
                                            None,
                                            if key_open { "Close" } else if has_key { "Replace key" } else { "Add key" },
                                            ActionTone::Secondary,
                                            live,
                                        )
                                        .when(live, |b| {
                                            b.on_click(cx.listener(|this, _ev, _w, cx| {
                                                this.devices_ui.voice_key_open = !this.devices_ui.voice_key_open;
                                                cx.notify();
                                            }))
                                        }),
                                    )
                                }),
                        )
                    })
                    .when(on && key_open, |d| {
                        d.child(self.devices_ui.voice_key_input.clone()).child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(8.0))
                                .child(if has_key {
                                    sheet_button(SharedString::from(format!("{id_pfx}-voice-key-remove")), None, "Remove key", ActionTone::Secondary, live)
                                        .when(live, |b| b.on_click(cx.listener(|this, _ev, _w, cx| this.save_voice_key(true, cx))))
                                        .into_any_element()
                                } else {
                                    div().into_any_element()
                                })
                                .child(
                                    sheet_button(SharedString::from(format!("{id_pfx}-voice-key-save")), None, "Save key", ActionTone::Primary, live)
                                        .when(live, |b| b.on_click(cx.listener(|this, _ev, _w, cx| this.save_voice_key(false, cx)))),
                                ),
                        )
                    })
                    .into_any_element()
            })
        };
        let mut voice_row = voice_row;
        // A linked device shows only what can be installed over the mesh: voice.
        let remote_tools_section: Option<AnyElement> = selected_peer.as_ref().and_then(|_| voice_row.take()).map(|row| {
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(section_label("Optional tools").px(px(2.0)))
                .child(card(colors::BORDER_SUBTLE(), colors::BG_SURFACE()).py(px(0.0)).flex().flex_col().child(row))
                .into_any_element()
        });

        // 3b. Optional tools (this device only): advertised with what each adds and an opt-in.
        let optional_tools_section: Option<AnyElement> = (selected_peer.is_none())
            .then(|| snap.dependencies.as_ref())
            .flatten()
            .map(|deps| {
                let busy = snap.installing_dep.is_some();
                let installing = snap.installing_dep.as_deref();
                let sbx = snap.settings.sandbox_tools.clone().unwrap_or_default();
                let tc_on = sbx.toolchain == Some(true);
                let py_on = sbx.python == Some(true);
                let mut rows: Vec<AnyElement> = Vec::new();
                if !deps.git.installed {
                    rows.push(
                        div()
                            .py(px(9.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(10.0))
                            .child(heading(
                                "Git for Windows".into(),
                                "Needed for bash commands, git branches, and the sandbox.".into(),
                            ))
                            .child(
                                sheet_button(
                                    SharedString::from(format!("{id_pfx}-dep-git")),
                                    None,
                                    if installing == Some("git") { "Installing…" } else { "Install" },
                                    ActionTone::Primary,
                                    live && !busy,
                                )
                                .when(live && !busy, |b| {
                                    b.on_click(cx.listener(|this, _ev, _w, cx| this.install_dependency("git", cx)))
                                }),
                            )
                            .into_any_element(),
                    );
                }
                rows.push(
                    div()
                        .py(px(9.0))
                        .when(!rows.is_empty(), |d| d.border_t_1().border_color(colors::BORDER_SUBTLE()))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .child(heading(
                            "Headless browser".into(),
                            if deps.headless_browser.installed {
                                "Installed — Discord and headless sessions can browse web pages.".into()
                            } else {
                                "Lets Discord and headless sessions browse web pages via agent-browser and Chrome.".into()
                            },
                        ))
                        .child(if deps.headless_browser.installed {
                            div()
                                .px(px(8.0))
                                .py(px(2.0))
                                .rounded(px(999.0))
                                .bg(tint(colors::ACCENT_GREEN(), 0.14))
                                .text_size(px(11.0))
                                .text_color(colors::ACCENT_GREEN())
                                .child("Installed")
                                .into_any_element()
                        } else {
                            sheet_button(
                                SharedString::from(format!("{id_pfx}-dep-ab")),
                                None,
                                if installing == Some("agent-browser") { "Installing…" } else { "Install" },
                                ActionTone::Secondary,
                                live && !busy,
                            )
                            .when(live && !busy, |b| {
                                b.on_click(cx.listener(|this, _ev, _w, cx| this.install_dependency("agent-browser", cx)))
                            })
                            .into_any_element()
                        })
                        .into_any_element(),
                );
                let mut tc_summary = format!(
                    "pandoc: {} · ImageMagick: {} · ripgrep: {} · ffmpeg: {}",
                    deps.sandbox_toolchain.pandoc,
                    deps.sandbox_toolchain.imagemagick,
                    deps.sandbox_toolchain.ripgrep,
                    deps.sandbox_toolchain.ffmpeg,
                );
                if !deps.sandbox_toolchain.remotion.is_empty() {
                    tc_summary.push_str(&format!(" · Remotion: {}", deps.sandbox_toolchain.remotion));
                }
                rows.push(
                    div()
                        .py(px(9.0))
                        .border_t_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(10.0))
                                .child(heading(
                                    "Sandbox toolchain".into(),
                                    "Adds pandoc, ImageMagick, ripgrep and Remotion (video) inside sandboxed sessions, plus system ffmpeg. About 230 MB to download, most of it Remotion.".into(),
                                ))
                                .child(toggle_switch(
                                    SharedString::from(format!("{id_pfx}-dep-tc-toggle")),
                                    tc_on,
                                    live,
                                    None,
                                    cx.listener(move |this, _ev, _w, cx| this.set_sandbox_tools(Some(!tc_on), None, cx)),
                                )),
                        )
                        .when(tc_on, |d| {
                            d.child(div().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(tc_summary))
                        })
                        .into_any_element(),
                );
                let py_detail = deps.sandbox_python.detail.clone();
                let uv_missing = !deps.sandbox_python.uv_installed;
                rows.push(
                    div()
                        .py(px(9.0))
                        .border_t_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .flex()
                        .flex_col()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(10.0))
                                .child(heading(
                                    "Sandbox Python & yt-dlp".into(),
                                    "Adds uv-managed Python packages and yt-dlp inside sandboxed sessions.".into(),
                                ))
                                .child(toggle_switch(
                                    SharedString::from(format!("{id_pfx}-dep-py-toggle")),
                                    py_on,
                                    live,
                                    None,
                                    cx.listener(move |this, _ev, _w, cx| this.set_sandbox_tools(None, Some(!py_on), cx)),
                                )),
                        )
                        .when(py_on, |d| {
                            d.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(px(8.0))
                                    .child(div().flex_1().min_w_0().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(py_detail))
                                    .when(uv_missing, |row| {
                                        row.child(
                                            sheet_button(
                                                SharedString::from(format!("{id_pfx}-dep-uv")),
                                                None,
                                                if installing == Some("uv") { "Installing…" } else { "Install uv" },
                                                ActionTone::Secondary,
                                                live && !busy,
                                            )
                                            .when(live && !busy, |b| {
                                                b.on_click(cx.listener(|this, _ev, _w, cx| this.install_dependency("uv", cx)))
                                            }),
                                        )
                                    }),
                            )
                        })
                        .into_any_element(),
                );
                if let Some(row) = voice_row.take() {
                    rows.push(div().border_t_1().border_color(colors::BORDER_SUBTLE()).child(row).into_any_element());
                }
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(section_label("Optional tools").px(px(2.0)))
                    .child(
                        card(colors::BORDER_SUBTLE(), colors::BG_SURFACE())
                            .py(px(0.0))
                            .flex()
                            .flex_col()
                            .children(rows),
                    )
                    .into_any_element()
            });

        // 4. This app (the desktop shell's own switches): only while this device is shown.
        let this_app_section: Option<AnyElement> = (cfg!(target_os = "windows") && selected_peer.is_none()).then(|| {
            let prefs = cx.global::<crate::Shell>().prefs;
            let (background, startup) = (prefs.run_in_background, prefs.launch_at_startup);
            let (notifs, sound, flash) = (prefs.notifications, prefs.notification_sound, prefs.flash_on_done);
            // A shell pref toggle: saved at once, the tray menu follows.
            let pref_toggle = |id: &str, on: bool, tip: &'static str, set: fn(&mut App, bool), cx: &mut Context<Self>| {
                toggle_switch(
                    SharedString::from(format!("{id_pfx}-{id}")),
                    on,
                    live,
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
            let row = |title: &'static str, sub: &'static str, toggle: AnyElement, nested: bool, last: bool| {
                div()
                    .w_full()
                    .py(px(if nested { 0.0 } else { 10.0 }))
                    .when(nested, |d| d.pb(px(10.0)).pl(px(14.0)))
                    .when(!last, |d| d.border_b_1().border_color(colors::BORDER_SUBTLE()))
                    .child(super::device_settings::setting_row(title, (!sub.is_empty()).then(|| sub.into()), Some(toggle), nested))
            };
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(section_label("This app").px(px(2.0)))
                .child(
                    card(colors::BORDER_SUBTLE(), colors::BG_SURFACE())
                        .py(px(0.0))
                        .flex()
                        .flex_col()
                        .child(row(
                            "Run in background",
                            "Closing the window keeps teacode in the tray.",
                            pref_toggle("bg-toggle", background, "Closing the window keeps teacode in the tray", crate::tray::set_run_in_background, cx),
                            false,
                            false,
                        ))
                        .child(row(
                            "Launch at startup",
                            "Start in the tray when you sign in.",
                            pref_toggle("startup-toggle", startup, "Start in the tray when you sign in", crate::tray::set_launch_at_startup, cx),
                            false,
                            false,
                        ))
                        .child(
                            div()
                                .border_b_1()
                                .border_color(colors::BORDER_SUBTLE())
                                .child(row(
                                    "Notifications",
                                    "Replies, questions and failures while teacode is in the background.",
                                    pref_toggle("notify-toggle", notifs, "Agent replies, questions and failures while teacode is in the background", crate::tray::set_notifications, cx),
                                    false,
                                    true,
                                ))
                                .when(notifs, |d| {
                                    d.child(row(
                                        "Sound",
                                        "",
                                        pref_toggle("notify-sound-toggle", sound, "A short chime with each notification", crate::tray::set_notification_sound, cx),
                                        true,
                                        true,
                                    ))
                                }),
                        )
                        .child(row(
                            "Flash when an agent finishes",
                            "The tray icon and taskbar button light up.",
                            pref_toggle("notify-flash-toggle", flash, "The tray icon and taskbar button light up", crate::tray::set_flash_on_done, cx),
                            false,
                            true,
                        )),
                )
                .into_any_element()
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
            .child(this_device_card.when(selected_peer.is_none(), |c| c.pb(px(10.0)).child(pairing_section)));
        let appearance_section = selected_peer.is_none().then(|| {
            div()
                .flex()
                .flex_col()
                .gap(px(6.0))
                .child(section_label("Appearance").px(px(2.0)))
                .child(
                    card(colors::BORDER_SUBTLE(), colors::BG_SURFACE())
                        .child(self.render_scheme_picker(id_pfx, live, cx))
                        .child(div().h(px(1.0)).my(px(10.0)).bg(colors::BORDER_SUBTLE()))
                        .child(self.render_app_icon_picker(&snap.settings, snap.app_icon_open, id_pfx, live, cx)),
                )
                .into_any_element()
        });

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
                        .text_color(colors::ACCENT_GREEN())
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
                                tint(colors::ACCENT_GREEN(), 0.10)
                            } else {
                                colors::BG_ELEVATED()
                            })
                            .border_1()
                            .border_color(if dev.online {
                                tint(colors::ACCENT_GREEN(), 0.28)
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
                                    colors::ACCENT_GREEN()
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
            .child(agents_section)
            .children(optional_tools_section)
            .children(remote_tools_section)
            .children(appearance_section)
            .children(this_app_section)
            .when(selected_peer.is_none(), |d| d.child(linked_section).child(tailnet_section).child(endpoints_section))
            .when_some(selected_peer.clone().zip(shown_settings.clone()), |d, (peer, s)| {
                d.child(self.render_remote_endpoints(&peer.name, &s.endpoints))
            });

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
