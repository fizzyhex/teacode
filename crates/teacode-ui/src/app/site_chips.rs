//! Favicon chips under web_search, web_fetch and browser cards (owner,
//! 2026-12-18), as in the PWA (`packages/pwa/src/components/SiteChips.tsx`).
//! The daemon fetches each site's icon from the site itself and serves it at
//! `GET /favicon/<host>` (a linked device's session's sites at
//! `/favicon/@<device>/<host>`, which the daemon gets from that device); each
//! is fetched once, in the background, and kept for the window's life. A
//! missing icon is a letter tile, and an icon that is mostly dark on a
//! transparent background (`X-Teacode-Icon-Backing: light`) sits on a small
//! light square. A chip shows the icon and the domain only; in a sandboxed
//! session its ring and hover tooltip say how the site was approved.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::*;
use crate::protocol::{ToolRunInfo, ToolSite};

/// Chips shown before the rest become "+N".
pub(super) const MAX_SITE_CHIPS: usize = 8;
/// An icon that couldn't be had is asked for again after this long.
const RETRY_AFTER: Duration = Duration::from_secs(60);

#[derive(Clone)]
enum Icon16 {
    Loading,
    Ready(Arc<gpui::Image>, bool),
    Missing(Instant),
}

fn icons() -> &'static Mutex<HashMap<String, Icon16>> {
    static ICONS: OnceLock<Mutex<HashMap<String, Icon16>>> = OnceLock::new();
    ICONS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Set when an icon arrives, so the window redraws with it.
static CHANGED: AtomicBool = AtomicBool::new(false);

pub(super) fn take_changed() -> bool {
    CHANGED.swap(false, Ordering::AcqRel)
}

/// The chips a card shows: its sites, for the web tools only.
pub(super) fn tool_sites(t: &ToolRunInfo) -> &[ToolSite] {
    match t.tool.as_str() {
        "web_search" | "web_fetch" | "browser" => &t.sites,
        _ => &[],
    }
}

/// How a host reads on its chip: without `www.`.
pub(super) fn site_label(host: &str) -> &str {
    host.strip_prefix("www.").unwrap_or(host)
}

/// The letter on a site's tile when it has no icon.
pub(super) fn site_letter(host: &str) -> String {
    site_label(host).chars().find(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase().to_string()).unwrap_or_else(|| "?".into())
}

/// A tile hue for a host (0-359), the same as the PWA's.
pub(super) fn site_tile_hue(host: &str) -> u32 {
    site_label(host).chars().fold(0u32, |h, c| (h * 31 + c as u32) % 360)
}

/// How a sandboxed session's site was approved, as its chip says it ("approved by fizzy" when the name is known).
pub(super) fn via_label(site: &ToolSite) -> Option<String> {
    match site.via.as_deref() {
        Some("search") => Some("opened from search".into()),
        Some("person") => match site.by.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
            Some(by) => Some(format!("approved by {by}")),
            None => Some("approved by a person".into()),
        },
        Some("default") => Some("on the default list".into()),
        _ => None,
    }
}

/// A chip's tooltip (the chip itself shows only the icon and the domain): the
/// domain, and in a sandboxed session how it was approved, e.g.
/// "github.com · opened from search". An owner session's is just the domain.
pub(super) fn site_tooltip(site: &ToolSite) -> String {
    match via_label(site) {
        Some(via) => format!("{} · {via}", site_label(&site.host)),
        None => site_label(&site.host).to_string(),
    }
}

/// The line before a card's chips.
pub(super) fn chips_caption(t: &ToolRunInfo) -> &'static str {
    match t.tool.as_str() {
        "web_search" if tool_sites(t).iter().any(|s| s.via.as_deref() == Some("search")) => "Opened for this turn:",
        "web_search" => "Results from:",
        "browser" => "Opened:",
        _ => "Read from:",
    }
}

fn encode(host: &str) -> String {
    host.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Whether the daemon's response asks for a light square behind the icon.
pub(super) fn wants_backing(headers: &[(String, String)]) -> bool {
    headers.iter().any(|(k, v)| k == "x-teacode-icon-backing" && v.eq_ignore_ascii_case("light"))
}

/// Where a card's site's icon comes from: `/favicon/<host>`, or for a linked
/// device's session (`@<device>/<id>`) `/favicon/@<device>/<host>`, which the
/// daemon gets from that device over the mesh link. The same as the PWA's.
pub(super) fn favicon_path(host: &str, session_id: &str) -> String {
    match session_id.strip_prefix('@').and_then(|rest| rest.split_once('/')).map(|(device, _)| device).filter(|d| !d.is_empty()) {
        Some(device) => format!("/favicon/{}", encode(&format!("@{device}/{host}"))),
        None => format!("/favicon/{}", encode(host)),
    }
}

/// The icon at `path` (and whether it wants a light backing) when it's here; starts fetching it the first time it's asked about.
fn icon_for(path: &str) -> Option<(Arc<gpui::Image>, bool)> {
    let mut map = icons().lock().unwrap_or_else(|e| e.into_inner());
    match map.get(path) {
        Some(Icon16::Ready(img, backing)) => return Some((img.clone(), *backing)),
        Some(Icon16::Loading) => return None,
        Some(Icon16::Missing(at)) if at.elapsed() < RETRY_AFTER => return None,
        _ => {}
    }
    map.insert(path.to_string(), Icon16::Loading);
    let path = path.to_string();
    std::thread::spawn(move || {
        let got = super::session_files::daemon_get_with_headers(&path)
            .filter(|(b, _)| b.starts_with(b"\x89PNG"))
            .map(|(b, headers)| Icon16::Ready(Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Png, b)), wants_backing(&headers)));
        let mut map = icons().lock().unwrap_or_else(|e| e.into_inner());
        map.insert(path, got.unwrap_or_else(|| Icon16::Missing(Instant::now())));
        CHANGED.store(true, Ordering::Release);
    });
    None
}

fn hsl(h: u32, s: f32, l: f32) -> gpui::Hsla {
    gpui::hsla(h as f32 / 360.0, s, l, 1.0)
}

fn site_chip(site: &ToolSite, session_id: &str) -> AnyElement {
    let ring = match site.via.as_deref() {
        Some("search") => tint(colors::ACCENT_BLUE(), 0.45),
        Some("person") => tint(colors::ACCENT_GREEN(), 0.45),
        Some("default") => tint(colors::TEXT_MUTED(), 0.6),
        _ => colors::BORDER_SUBTLE(),
    };
    let icon_el: AnyElement = match icon_for(&favicon_path(&site.host, session_id)) {
        // A dark icon on a transparent background would vanish on the chip: a light square behind it.
        Some((image, true)) => div()
            .size(px(14.0))
            .flex_shrink_0()
            .rounded(px(3.0))
            .bg(gpui::rgb(0xe9e9ec))
            .p(px(1.0))
            .child(img(image).size(px(12.0)).rounded(px(2.0)).object_fit(ObjectFit::Contain))
            .into_any_element(),
        Some((image, false)) => img(image).size(px(14.0)).flex_shrink_0().rounded(px(3.0)).object_fit(ObjectFit::Contain).into_any_element(),
        None => div()
            .size(px(14.0))
            .flex_shrink_0()
            .rounded(px(3.0))
            .bg(hsl(site_tile_hue(&site.host), 0.45, 0.42))
            .flex()
            .items_center()
            .justify_center()
            .text_size(px(9.0))
            .text_color(gpui::white())
            .child(site_letter(&site.host))
            .into_any_element(),
    };
    let tip = site_tooltip(site);
    div()
        .id(SharedString::from(format!("site-chip-{}", site.host)))
        .flex_shrink_0()
        .h(px(20.0))
        .pl(px(3.0))
        .pr(px(7.0))
        .rounded_full()
        .border_1()
        .border_color(ring)
        .bg(colors::BG_ELEVATED())
        .flex()
        .items_center()
        .gap(px(5.0))
        .text_size(px(11.0))
        .text_color(colors::TEXT_SECONDARY())
        .tooltip(tooltip(tip, None))
        .child(icon_el)
        .child(div().max_w(px(200.0)).truncate().child(site_label(&site.host).to_string()))
        .into_any_element()
}

/// The chips row under a web card, or None when it names no sites.
pub(super) fn render_site_chips(t: &ToolRunInfo) -> Option<AnyElement> {
    let sites = tool_sites(t);
    if sites.is_empty() {
        return None;
    }
    let more = sites.len().saturating_sub(MAX_SITE_CHIPS);
    Some(
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(5.0))
            .child(div().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(chips_caption(t)))
            .children(sites.iter().take(MAX_SITE_CHIPS).map(|s| site_chip(s, &t.session_id)))
            .when(more > 0, |d| {
                let rest = sites[MAX_SITE_CHIPS..].iter().map(|s| s.host.as_str()).collect::<Vec<_>>().join(", ");
                d.child(
                    div()
                        .id(SharedString::from(format!("site-chips-more-{}", t.id)))
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .tooltip(tooltip(rest, None))
                        .child(format!("+{more}")),
                )
            })
            .into_any_element(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn card(tool: &str, sites: serde_json::Value) -> ToolRunInfo {
        serde_json::from_value(json!({
            "id": "t1", "sessionId": "s", "tool": tool, "title": "x", "status": "completed",
            "exitCode": 0, "startedAt": "2026-12-18T00:00:00Z", "sites": sites,
        }))
        .unwrap()
    }

    #[test]
    fn web_cards_have_chips_marked_by_how_a_site_was_approved() {
        let sites = json!([{ "host": "www.bbc.co.uk", "via": "search" }, { "host": "tamarcrossings.org.uk" }]);
        assert_eq!(tool_sites(&card("web_search", sites.clone())).len(), 2);
        assert_eq!(tool_sites(&card("web_fetch", sites.clone())).len(), 2);
        assert_eq!(tool_sites(&card("browser", sites.clone())).len(), 2);
        assert!(tool_sites(&card("bash", sites.clone())).is_empty());
        assert_eq!(chips_caption(&card("web_search", sites.clone())), "Opened for this turn:");
        assert_eq!(chips_caption(&card("web_search", json!([{ "host": "a.example" }]))), "Results from:");
        assert_eq!(chips_caption(&card("web_fetch", sites)), "Read from:");
        let site = |via: Option<&str>, by: Option<&str>| ToolSite { host: "a.example".into(), via: via.map(Into::into), by: by.map(Into::into) };
        assert_eq!(via_label(&site(Some("search"), None)).as_deref(), Some("opened from search"));
        assert_eq!(via_label(&site(Some("person"), Some("fizzy"))).as_deref(), Some("approved by fizzy"));
        // An older grant, or an answer that didn't say who.
        assert_eq!(via_label(&site(Some("person"), None)).as_deref(), Some("approved by a person"));
        assert_eq!(via_label(&site(Some("default"), None)).as_deref(), Some("on the default list"));
        assert_eq!(via_label(&site(None, None)), None);
        // The chip shows the domain; the tooltip says how it was approved.
        let full = |host: &str, via: Option<&str>, by: Option<&str>| ToolSite { host: host.into(), via: via.map(Into::into), by: by.map(Into::into) };
        assert_eq!(site_tooltip(&full("github.com", Some("search"), None)), "github.com · opened from search");
        assert_eq!(site_tooltip(&full("en.wikipedia.org", Some("default"), None)), "en.wikipedia.org · on the default list");
        assert_eq!(site_tooltip(&full("www.bbc.co.uk", Some("person"), Some("fizzy"))), "bbc.co.uk · approved by fizzy");
        assert_eq!(site_tooltip(&full("www.python.org", None, None)), "python.org");
        // An older daemon's card has no sites.
        let old: ToolRunInfo = serde_json::from_value(json!({
            "id": "t1", "sessionId": "s", "tool": "web_fetch", "title": "x", "status": "completed", "exitCode": 0, "startedAt": "t",
        }))
        .unwrap();
        assert!(tool_sites(&old).is_empty());
    }

    #[test]
    fn a_linked_devices_session_gets_its_icons_from_that_device() {
        assert_eq!(favicon_path("github.com", "s1"), "/favicon/github.com");
        assert_eq!(favicon_path("github.com", "@dev-coi-sim/s1"), "/favicon/%40dev-coi-sim%2Fgithub.com");
    }

    #[test]
    fn a_light_backing_only_when_the_daemon_asks_for_one() {
        assert!(wants_backing(&[("x-teacode-icon-backing".into(), "light".into())]));
        assert!(!wants_backing(&[("content-type".into(), "image/png".into())]));
        assert!(!wants_backing(&[]));
    }

    #[test]
    fn labels_letters_and_tile_hues_match_the_pwa() {
        assert_eq!(site_label("www.bbc.co.uk"), "bbc.co.uk");
        assert_eq!(site_letter("www.bbc.co.uk"), "B");
        assert_eq!(site_letter("-.example"), "E");
        assert_eq!(site_tile_hue("www.bbc.co.uk"), site_tile_hue("bbc.co.uk"));
        // Same arithmetic as packages/pwa/src/lib/favicons.ts siteTileHue.
        assert_eq!(site_tile_hue("ab"), (97 * 31 + 98) % 360);
    }
}
