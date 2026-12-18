//! Device pills: `@device:"<deviceId>"` (see `crate::mentions`) reads
//! `@coi-sim`. The `@` picker lists this device, linked peers and the tailnet
//! devices teacode knows in a Devices section. A device mention never picks
//! who answers; the daemon tells the agent about the device the first time it
//! is named in a context window.
//!
//! Clicking a device pill opens Devices focused on it; right-clicking offers
//! Mention, Open Devices, Copy name and (when known) Copy ssh command.

use super::*;
use crate::mentions;
use crate::protocol::{PeerInfo, PeerLinkState};

/// One device as the `@` picker offers it.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct DeviceHit {
    pub id: String,
    pub name: String,
    pub host_name: Option<String>,
    pub os: Option<String>,
    pub online: bool,
    pub this_device: bool,
    /// "This device", "Linked · 42 ms", "Offline", "Tailnet · SSH".
    pub detail: String,
}

/// Whether a peer answers now: linked ones by their link, the rest by Tailscale.
pub(super) fn peer_online(p: &PeerInfo) -> bool {
    match p.state {
        PeerLinkState::Linked => true,
        PeerLinkState::Offline => false,
        _ => p.tailscale.as_ref().is_some_and(|t| t.online),
    }
}

/// How to reach a peer's shell: its ssh alias, else the ssh host, else its tailnet name.
pub(super) fn ssh_command(p: &PeerInfo) -> Option<String> {
    let host = p
        .ssh
        .as_ref()
        .and_then(|s| s.alias.clone().filter(|a| !a.is_empty()).or_else(|| Some(s.host.clone()).filter(|h| !h.is_empty())))
        .or_else(|| p.tailscale.as_ref().map(|t| t.dns_name.clone()).filter(|d| !d.is_empty()))?;
    Some(format!("ssh {host}"))
}

fn peer_detail(p: &PeerInfo) -> String {
    match p.state {
        PeerLinkState::Linked => match p.rtt_ms {
            Some(r) => format!("Linked · {} ms", r.round() as u32),
            None => "Linked".into(),
        },
        PeerLinkState::Offline => match p.last_seen.as_deref().map(crate::util::relative_time).filter(|s| !s.is_empty()) {
            Some(s) => format!("Offline · {s}"),
            None => "Offline".into(),
        },
        PeerLinkState::Linkable => "Tailnet · teacode".into(),
        PeerLinkState::Incompatible => "Tailnet · update needed".into(),
        PeerLinkState::Installable => "Tailnet · SSH".into(),
        PeerLinkState::Unknown => "Tailnet".into(),
    }
}

fn state_rank(p: &PeerInfo) -> u8 {
    match p.state {
        PeerLinkState::Linked => 0,
        PeerLinkState::Offline => 1,
        _ => 2,
    }
}

/// The picker's Devices: this device, linked peers, then other tailnet
/// devices, filtered by `query` against the name and host name.
pub(super) fn device_hits(this: Option<(&str, &str, Option<&str>)>, peers: &[PeerInfo], query: &str) -> Vec<DeviceHit> {
    let q = query.trim().to_lowercase();
    let mut out = Vec::new();
    if let Some((id, name, os)) = this {
        out.push(DeviceHit {
            id: id.to_string(),
            name: name.to_string(),
            host_name: None,
            os: os.map(str::to_string),
            online: true,
            this_device: true,
            detail: "This device".into(),
        });
    }
    let mut ordered: Vec<&PeerInfo> = peers.iter().filter(|p| this.is_none_or(|(id, ..)| p.device_id != id)).collect();
    ordered.sort_by_key(|p| state_rank(p));
    out.extend(ordered.into_iter().map(|p| DeviceHit {
        id: p.device_id.clone(),
        name: p.name.clone(),
        host_name: p.host_name.clone(),
        os: p.os.clone(),
        online: peer_online(p),
        this_device: false,
        detail: peer_detail(p),
    }));
    out.retain(|h| {
        q.is_empty()
            || h.name.to_lowercase().contains(&q)
            || h.host_name.as_deref().is_some_and(|n| n.to_lowercase().contains(&q))
    });
    out
}

impl TeaCodeApp {
    /// This device's id, name and OS, once the daemon said who it is.
    fn this_device(&self) -> Option<(String, String, Option<String>)> {
        Some((self.local_device_id()?, self.local_device_name(), self.local_device_os()))
    }

    /// A pill label for each device handle: this device and every peer by name.
    pub(super) fn device_labeler(&self) -> impl Fn(&str) -> String + 'static {
        let mut pairs: Vec<(String, String)> = self.this_device().map(|(id, name, _)| vec![(id, name)]).unwrap_or_default();
        pairs.extend(self.devices_ui.peers.iter().map(|p| (p.device_id.clone(), p.name.clone())));
        move |id| mentions::device_label(pairs.iter().map(|(i, n)| (i.as_str(), n.as_str())), id)
    }

    /// Asks for the peer list once, so the picker can offer devices before Devices was opened.
    pub(super) fn ensure_device_list(&mut self) {
        if self.devices_ui.peers_requested || !self.is_owner() {
            return;
        }
        self.devices_ui.peers_requested = true;
        if mesh_demo::is_demo_mesh() {
            if self.devices_ui.peers.is_empty() {
                self.devices_ui.peers = mesh_demo::demo_peers();
            }
        } else if self.devices_ui.peers.is_empty() {
            self.client.call("peers.list", "peers.list", json!({}));
        }
    }

    /// The `@` picker's Devices section (Insert mode only).
    pub(super) fn picker_devices(&self, mode: &PickerMode, query: &str) -> Vec<DeviceHit> {
        if !matches!(mode, PickerMode::Insert { .. }) {
            return Vec::new();
        }
        let this = self.this_device();
        let this_ref = this.as_ref().map(|(id, name, os)| (id.as_str(), name.as_str(), os.as_deref()));
        let peers: &[PeerInfo] = if self.is_owner() { &self.devices_ui.peers } else { &[] };
        device_hits(this_ref, peers, query)
    }

    pub(super) fn picker_device_items(&self) -> Vec<DeviceHit> {
        match &self.picker {
            Some(p) => self.picker_devices(&p.mode, &p.query),
            None => Vec::new(),
        }
    }

    /// Puts the device's pill where the `@query` was.
    pub(super) fn choose_device(&mut self, hit: DeviceHit, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = self.picker.take() else { return };
        if let PickerMode::Insert { range } = picker.mode {
            let handle = mentions::format_device_handle(&hit.id);
            self.composer_x.sticky_at = None;
            self.chat_input.update(cx, |i, cx| i.insert_pill(range, &handle, &hit.name, cx));
        }
        self.focus_composer(window, cx);
        cx.notify();
    }

    /// "Mention": the device's pill at the composer's caret.
    pub(super) fn mention_device(&mut self, device_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let handle = mentions::format_device_handle(device_id);
        let label = (self.device_labeler())(device_id);
        self.chat_input.update(cx, |i, cx| {
            let c = i.cursor();
            if i.value()[..c].chars().next_back().is_some_and(|ch| !ch.is_whitespace()) {
                i.insert(" ", cx);
            }
            let c = i.cursor();
            i.insert_pill(c..c, &handle, &label, cx);
        });
        self.focus_composer(window, cx);
        cx.notify();
    }

    fn peer_by_id(&self, device_id: &str) -> Option<&PeerInfo> {
        self.devices_ui.peers.iter().find(|p| p.device_id == device_id)
    }

    /// A device pill's tooltip: `coi-sim · Linked · 42 ms`.
    pub(super) fn device_tip(&self, device_id: &str) -> String {
        if self.local_device_id().as_deref() == Some(device_id) {
            return format!("{} · This device", self.local_device_name());
        }
        match self.peer_by_id(device_id) {
            Some(p) => format!("{} · {}", p.name, peer_detail(p)),
            None => "Unknown device".into(),
        }
    }

    /// Opens Devices on `device_id`: its row marked, it in the centre of the
    /// mesh, and its settings below when it's a linked device that's online.
    pub(super) fn open_devices_focused(&mut self, device_id: &str, cx: &mut Context<Self>) {
        self.open_devices_sheet(cx);
        self.devices_ui.focus_device = Some(device_id.to_string());
        self.configure_focused(cx);
        cx.notify();
    }

    /// The menu for a device pill.
    pub(super) fn open_device_menu(&mut self, device_id: &str, position: Point<Pixels>, cx: &mut Context<Self>) {
        let name = (self.device_labeler())(device_id);
        let mut entries = vec![
            icon_item(Icon::At, "Mention", None, MenuAction::MentionDevice(device_id.to_string())),
            icon_item(Icon::Desktop, "Open Devices", None, MenuAction::OpenDeviceFocus(device_id.to_string())),
            MenuEntry::Separator,
            icon_item(Icon::Copy, "Copy name", None, MenuAction::CopyText(name, "name")),
        ];
        let is_self = self.local_device_id().as_deref() == Some(device_id);
        if let Some(cmd) = (!is_self).then(|| self.peer_by_id(device_id).and_then(ssh_command)).flatten() {
            entries.push(icon_item(Icon::Terminal, "Copy ssh command", None, MenuAction::CopyText(cmd, "ssh command")));
        }
        self.open_menu(position, entries, None, cx);
    }

    pub(super) fn render_device_row(
        &self,
        hit: &DeviceHit,
        highlighted: bool,
        live: bool,
        id: SharedString,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let chosen = hit.clone();
        // Online devices read green, offline ones muted; no separate status light.
        let (glyph, name) = if hit.online {
            (colors::ACCENT_GREEN(), colors::ACCENT_GREEN())
        } else {
            (colors::TEXT_MUTED(), colors::TEXT_SECONDARY())
        };
        div()
            .id(id)
            .mx(px(4.))
            .px(px(8.))
            .py(px(6.))
            .rounded(px(6.))
            .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
            .flex()
            .items_center()
            .gap(px(8.))
            .when(live, |d| {
                d.cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(move |this, _ev, window, cx| this.choose_device(chosen.clone(), window, cx)))
            })
            .child(div().w(px(15.)).flex().flex_shrink_0().justify_center().child(icon(devices::os_icon(hit.os.as_deref()), 14.0, glyph)))
            .child(div().min_w_0().truncate().text_size(px(12.5)).text_color(name).child(hit.name.clone()))
            .child(
                div()
                    .ml_auto()
                    .flex_shrink_0()
                    .max_w(px(200.))
                    .truncate()
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_MUTED())
                    .child(match &hit.host_name {
                        Some(h) => format!("{} · {h}", hit.detail),
                        None => hit.detail.clone(),
                    }),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(id: &str, name: &str, state: &str, extra: serde_json::Value) -> PeerInfo {
        let mut v = serde_json::json!({
            "deviceId": id, "name": name, "state": state, "sameUser": true,
            "tailscale": null, "teacode": null, "ssh": null,
        });
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn devices_list_this_device_then_linked_then_tailnet() {
        let peers = vec![
            peer("ts-nas", "nas", "installable", serde_json::json!({"tailscale": {"dnsName": "nas.t.ts.net", "online": true}, "os": "linux"})),
            peer("dev-coi", "coi-sim", "offline", serde_json::json!({"hostName": "XRSimPC", "os": "win32"})),
            peer("dev-mac", "mac", "linked", serde_json::json!({"rttMs": 41.6})),
        ];
        let all = device_hits(Some(("dev-self", "cayd-pc", Some("win32"))), &peers, "");
        let ids: Vec<&str> = all.iter().map(|h| h.id.as_str()).collect();
        assert_eq!(ids, vec!["dev-self", "dev-mac", "dev-coi", "ts-nas"]);
        assert!(all[0].this_device && all[0].online);
        assert_eq!(all[1].detail, "Linked · 42 ms");
        assert!(all[1].online && !all[2].online && all[3].online);
        // `@coi` finds it by name, `@xrsim` by host name.
        assert_eq!(device_hits(None, &peers, "coi").iter().map(|h| h.id.as_str()).collect::<Vec<_>>(), vec!["dev-coi"]);
        assert_eq!(device_hits(None, &peers, "XRSim")[0].id, "dev-coi");
        assert!(device_hits(None, &peers, "zzz").is_empty());
        // This device isn't listed twice.
        assert_eq!(device_hits(Some(("dev-mac", "mac", None)), &peers, "mac").len(), 1);
    }

    #[test]
    fn ssh_commands_prefer_the_alias() {
        let alias = peer("a", "coi-sim", "offline", serde_json::json!({"ssh": {"alias": "coi-sim", "host": "coi-sim", "installable": false}, "tailscale": {"dnsName": "coi.t.ts.net", "online": false}}));
        assert_eq!(ssh_command(&alias).as_deref(), Some("ssh coi-sim"));
        let host = peer("b", "box", "installable", serde_json::json!({"ssh": {"host": "box.t.ts.net", "installable": false}}));
        assert_eq!(ssh_command(&host).as_deref(), Some("ssh box.t.ts.net"));
        let dns = peer("c", "c", "linked", serde_json::json!({"tailscale": {"dnsName": "c.t.ts.net", "online": true}}));
        assert_eq!(ssh_command(&dns).as_deref(), Some("ssh c.t.ts.net"));
        assert_eq!(ssh_command(&peer("d", "d", "linked", serde_json::json!({}))), None);
    }
}
