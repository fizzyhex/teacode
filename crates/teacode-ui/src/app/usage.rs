//! Account usage: the compact bar at the foot of the sidebar (a vendor mark and
//! a percentage per provider in use), the panel it opens, and each provider's
//! fly-out with every limit, its reset time, and the resets the user can spend.

use super::*;
use crate::protocol::{ProviderUsage, UsageWindow};
use serde::{Deserialize, Serialize};

/// The panel sits within the sidebar, 8px in from each side, but is never narrower than its rows need.
const PANEL_MIN: f32 = 244.0;
const DETAIL_W: f32 = 288.0;
/// Where seen warnings are kept, so a restart doesn't raise them again.
const SEEN_FILE: &str = "usage-seen.json";
/// Around the bar: with its height, the footer matches the title bar.
const FOOT_PAD: f32 = (titlebar::TITLE_BAR_H - scale::CONTROL) / 2.0;
/// Room in the sidebar for this many providers before the rest become "+n".
const BAR_MAX: usize = 4;
/// Usage also moves outside teacode, so it's asked for again this often.
const POLL: Duration = Duration::from_secs(10 * 60);
/// An answer this fresh is good enough when the panel opens or a poll is due.
const FRESH_MS: u64 = 60_000;

/// A reset being spent. `key` names the attempt: a retry after a lost answer
/// reuses it, so it can never spend a second reset.
#[derive(Debug, Clone, PartialEq)]
struct ResetAttempt {
    provider: String,
    credit: Option<String>,
    key: String,
    /// Sent, no answer yet.
    waiting: bool,
}

/// A warning the user has seen by opening the panel while the bar showed it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Seen {
    provider: String,
    window: String,
    tone: Tone,
    /// Unix seconds the limit starts over: the next period's warning is a new one.
    until: Option<i64>,
}

#[derive(Default)]
pub(super) struct UsageUiState {
    providers: Vec<ProviderUsage>,
    /// Warnings the bar shows in neutral; `None` until read from disk.
    seen: Option<Vec<Seen>>,
    opened_at: Option<Instant>,
    /// The provider whose fly-out is open, and since when.
    detail: Option<(String, Instant)>,
    /// "Use reset" was pressed for this provider and waits for its second click.
    confirm: Option<String>,
    attempt: Option<ResetAttempt>,
    refreshing: bool,
    bar_hovered: bool,
    polling: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
enum Tone {
    Calm,
    Warn,
    High,
}

/// The context ring's steps: quiet, amber from 75%, red from 90%.
fn tone(used: f64) -> Tone {
    match used {
        u if u >= 90.0 => Tone::High,
        u if u >= 75.0 => Tone::Warn,
        _ => Tone::Calm,
    }
}

fn tone_color(used: f64, calm: Rgba) -> Rgba {
    match tone(used) {
        Tone::Calm => calm,
        Tone::Warn => colors::ACCENT_AMBER(),
        Tone::High => colors::ACCENT_RED(),
    }
}

/// How much of `w` is used now: nothing once its reset time has passed.
fn used_now(w: &UsageWindow, now: i64) -> f64 {
    match w.resets_at.as_deref().and_then(parse_rfc3339) {
        Some(at) if at <= now => 0.0,
        _ => w.used_percent.clamp(0.0, 100.0),
    }
}

/// The limit closest to stopping the user: the most used, the first of equals.
fn tightest(u: &ProviderUsage, now: i64) -> Option<&UsageWindow> {
    u.windows.iter().fold(None, |best: Option<&UsageWindow>, w| match best {
        Some(b) if used_now(b, now) >= used_now(w, now) => Some(b),
        _ => Some(w),
    })
}

/// Each provider with its tightest limit and how much of that is used, most used first.
fn by_use(providers: &[ProviderUsage], now: i64) -> Vec<(&ProviderUsage, &UsageWindow, f64)> {
    let mut out: Vec<_> = providers.iter().filter_map(|u| tightest(u, now).map(|w| (u, w, used_now(w, now)))).collect();
    out.sort_by(|a, b| b.2.total_cmp(&a.2));
    out
}

/// Seen warnings that still stand. One that eased is lowered to where it is now
/// (or dropped), so getting worse again shows again.
fn still_seen(seen: &[Seen], providers: &[ProviderUsage], now: i64) -> Vec<Seen> {
    seen.iter()
        .filter(|s| s.until.is_none_or(|at| at > now))
        .filter_map(|s| {
            let Some(u) = providers.iter().find(|u| u.provider_id == s.provider) else {
                // Not reported at the moment (signed out, still checking): keep it.
                return Some(s.clone());
            };
            let w = u.windows.iter().find(|w| w.id == s.window)?;
            let tone = tone(used_now(w, now)).min(s.tone);
            (tone > Tone::Calm).then(|| Seen { tone, ..s.clone() })
        })
        .collect()
}

/// `seen` with every warning the bar shows now added.
fn see_all(seen: &[Seen], providers: &[ProviderUsage], now: i64) -> Vec<Seen> {
    let mut out = still_seen(seen, providers, now);
    for (u, w, used) in by_use(providers, now) {
        let tone = tone(used);
        if tone > Tone::Calm {
            out.retain(|s| s.provider != u.provider_id || s.window != w.id);
            out.push(Seen { provider: u.provider_id.clone(), window: w.id.clone(), tone, until: reset_at(w, now) });
        }
    }
    out
}

/// Whether the user has already seen this limit at this level.
fn is_seen(seen: &[Seen], u: &ProviderUsage, w: &UsageWindow, used: f64, now: i64) -> bool {
    seen.iter().any(|s| s.provider == u.provider_id && s.window == w.id && s.tone >= tone(used) && s.until.is_none_or(|at| at > now))
}

/// "87%"; a little use is "<1%", never a "0%" that looks unused.
fn percent_label(used: f64) -> String {
    if used > 0.0 && used < 1.0 {
        "<1%".into()
    } else {
        format!("{}%", used.round() as i64)
    }
}

/// "2d 2h", "3h 12m", "8m".
fn time_left(secs: i64) -> String {
    let mins = (secs.max(0) + 59) / 60;
    let (d, h, m) = (mins / 1440, mins % 1440 / 60, mins % 60);
    let two = |a: i64, au: &str, b: i64, bu: &str| if b > 0 { format!("{a}{au} {b}{bu}") } else { format!("{a}{au}") };
    if d > 0 {
        two(d, "d", h, "h")
    } else if h > 0 {
        two(h, "h", m, "m")
    } else {
        format!("{}m", m.max(1))
    }
}

/// The user's own clock: "09:41" today, "Thu 09:41" within a week, else "27 Dec 09:41".
fn local_when(at: i64, now: i64) -> String {
    let (wall, today) = (crate::localtime::to_local_wall(at), crate::localtime::to_local_wall(now));
    let (_, mo, d, h, m, _) = crate::localtime::civil_of_wall(wall);
    let days = wall.div_euclid(86_400) - today.div_euclid(86_400);
    // 1970-01-01 was a Thursday.
    let weekday = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"][wall.div_euclid(86_400).rem_euclid(7) as usize];
    let month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][(mo as usize).clamp(1, 12) - 1];
    match days {
        0 => format!("{h:02}:{m:02}"),
        1..=6 => format!("{weekday} {h:02}:{m:02}"),
        _ => format!("{d} {month} {h:02}:{m:02}"),
    }
}

/// When `w` starts over, if that's known and still ahead.
fn reset_at(w: &UsageWindow, now: i64) -> Option<i64> {
    w.resets_at.as_deref().and_then(parse_rfc3339).filter(|at| *at > now)
}

/// A random (version 4) UUID, from the process's own hash seeds.
fn attempt_key() -> String {
    use std::hash::BuildHasher;
    let word = || std::collections::hash_map::RandomState::new().hash_one(Instant::now());
    let (a, b) = (word(), word());
    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        a >> 32,
        (a >> 16) & 0xffff,
        a & 0xfff,
        0x8000 | ((b >> 48) & 0x3fff),
        b & 0xffff_ffff_ffff
    )
}

fn meter(used: f64, height: f32) -> impl IntoElement {
    div()
        .w_full()
        .h(px(height))
        .rounded_full()
        .bg(colors::BG_ACTIVE())
        .child(
            div()
                .h_full()
                .rounded_full()
                .bg(tone_color(used, tint(colors::TEXT_SECONDARY(), 0.8)))
                // A sliver of use still shows.
                .when(used > 0.0, |d| d.min_w(px(height)))
                .w(relative((used / 100.0) as f32)),
        )
}

fn small_button(id: &'static str, label: &'static str, strong: bool) -> StatefulHoverDiv {
    div()
        .id(id)
        .flex_shrink_0()
        .h(px(scale::CONTROL_SM))
        .px(px(10.0))
        .flex()
        .items_center()
        .rounded(px(scale::RADIUS))
        .border_1()
        .border_color(if strong { colors::BORDER_STRONG() } else { gpui::transparent_black().into() })
        .when(strong, |d| d.bg(colors::BG_ELEVATED()))
        .text_size(px(12.0))
        .text_color(if strong { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() })
        .cursor_pointer()
        .hover(move |s| if strong { s.border_color(colors::ACCENT_LEAF()).text_color(colors::ACCENT_LEAF()) } else { s.text_color(colors::TEXT_PRIMARY()) })
        .child(label)
}

fn card(id: &'static str, width: f32, presence: f32) -> StatefulHoverDiv {
    div()
        .id(id)
        .relative()
        .top(px((1.0 - presence) * 6.0))
        .opacity(presence)
        .occlude()
        .flex_shrink_0()
        .w(px(width))
        .rounded(px(scale::RADIUS_FLOAT))
        .bg(colors::BG_POPOVER())
        .border_1()
        .border_color(colors::BORDER_STRONG())
        .shadow(popover_shadow(presence))
        .flex()
        .flex_col()
}

impl TeaCodeApp {
    /// Asks for usage now and keeps it current while connected.
    pub(super) fn start_usage(&mut self, cx: &mut Context<Self>) {
        if !self.is_owner() {
            return;
        }
        self.request_usage(FRESH_MS);
        if std::mem::replace(&mut self.usage_ui.polling, true) {
            return;
        }
        cx.spawn(async move |this, cx| loop {
            cx.background_executor().timer(POLL).await;
            let alive = this.update(cx, |app, _| {
                if app.connected && app.is_owner() {
                    app.request_usage(FRESH_MS);
                }
            });
            if alive.is_err() {
                return;
            }
        })
        .detach();
    }

    fn request_usage(&mut self, max_age_ms: u64) {
        self.usage_ui.refreshing = true;
        self.client.call("usage.list", "usage.list", json!({ "maxAgeMs": max_age_ms }));
    }

    pub(super) fn set_usage(&mut self, usage: Vec<ProviderUsage>) {
        if self.usage_ui.detail.as_ref().is_some_and(|(id, _)| !usage.iter().any(|u| u.provider_id == *id)) {
            self.usage_ui.detail = None;
        }
        self.usage_ui.providers = usage;
        self.update_seen_usage();
    }

    /// Brings the seen warnings up to date; while the panel is open, everything in the bar is seen.
    fn update_seen_usage(&mut self) {
        let path = crate::util::ui_state_file(SEEN_FILE);
        let before = self.usage_ui.seen.take().unwrap_or_else(|| {
            path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
        });
        let now = crate::localtime::now_unix();
        let providers = &self.usage_ui.providers;
        let after = if self.usage_panel_open() { see_all(&before, providers, now) } else { still_seen(&before, providers, now) };
        if after != before {
            if let (Some(path), Ok(text)) = (path, serde_json::to_string(&after)) {
                if let Some(dir) = path.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                let _ = std::fs::write(path, text);
            }
        }
        self.usage_ui.seen = Some(after);
    }

    pub(super) fn handle_usage_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        if tag == "usage.list" {
            self.usage_ui.refreshing = false;
            // A daemon without usage reports leaves the bar out; that's no error to show.
            if let Some(list) = result.ok().and_then(|v| serde_json::from_value(v).ok()) {
                self.set_usage(list);
            }
        } else if let Some(provider) = tag.strip_prefix("usage.consumeReset:") {
            let name = self.provider_label(provider);
            match result {
                Ok(v) => {
                    self.usage_ui.attempt = None;
                    match v.get("outcome").and_then(Value::as_str) {
                        Some("reset") | Some("alreadyRedeemed") => self.toast(format!("{name} limits reset"), false, cx),
                        Some("nothingToReset") => self.toast(format!("{name} has nothing to reset yet. Your reset wasn't used."), false, cx),
                        _ => self.toast(format!("{name} has no resets left"), true, cx),
                    }
                    if let Some(list) = v.get("usage").and_then(|u| serde_json::from_value(u.clone()).ok()) {
                        self.set_usage(list);
                    }
                }
                Err(err) => {
                    // The attempt stays, so trying again repeats it instead of starting another.
                    if let Some(a) = self.usage_ui.attempt.as_mut() {
                        a.waiting = false;
                    }
                    self.toast(format!("Couldn't confirm the {name} reset: {err}"), true, cx);
                }
            }
        }
        cx.notify();
    }

    pub(super) fn usage_panel_open(&self) -> bool {
        self.usage_ui.opened_at.is_some()
    }

    pub(super) fn toggle_usage_panel(&mut self, cx: &mut Context<Self>) {
        if self.usage_panel_open() {
            self.close_usage_panel(cx);
        } else {
            self.usage_ui.opened_at = Some(Instant::now());
            self.update_seen_usage();
            self.request_usage(FRESH_MS);
            cx.notify();
        }
    }

    pub(super) fn close_usage_panel(&mut self, cx: &mut Context<Self>) {
        self.usage_ui.opened_at = None;
        self.usage_ui.detail = None;
        self.usage_ui.confirm = None;
        cx.notify();
    }

    /// Escape steps back: the question, the fly-out, then the panel.
    pub(super) fn usage_escape(&mut self, cx: &mut Context<Self>) {
        if self.usage_ui.confirm.take().is_some() || self.usage_ui.detail.take().is_some() {
            cx.notify();
        } else {
            self.close_usage_panel(cx);
        }
    }

    pub(super) fn toggle_usage_detail(&mut self, provider: &str, cx: &mut Context<Self>) {
        self.usage_ui.confirm = None;
        self.usage_ui.detail = match self.usage_ui.detail.take() {
            Some((id, _)) if id == provider => None,
            _ => Some((provider.to_string(), Instant::now())),
        };
        cx.notify();
    }

    fn consume_usage_reset(&mut self, provider: &str, credit: Option<String>, cx: &mut Context<Self>) {
        self.usage_ui.confirm = None;
        let attempt = match self.usage_ui.attempt.take() {
            Some(a) if a.waiting => {
                self.usage_ui.attempt = Some(a);
                return;
            }
            // The same credit as the attempt still in doubt, whatever the list says now.
            Some(a) if a.provider == provider => ResetAttempt { waiting: true, ..a },
            _ => ResetAttempt { provider: provider.to_string(), credit, key: attempt_key(), waiting: true },
        };
        let mut params = json!({ "providerId": attempt.provider, "idempotencyKey": attempt.key });
        if let Some(c) = &attempt.credit {
            params["creditId"] = json!(c);
        }
        self.client.call(format!("usage.consumeReset:{provider}"), "usage.consumeReset", params);
        self.usage_ui.attempt = Some(attempt);
        cx.notify();
    }

    /// The sidebar's usage bar: each provider in use, most used first.
    pub(super) fn render_usage_bar(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.usage_ui.providers.is_empty() {
            return None;
        }
        let now = crate::localtime::now_unix();
        let used: Vec<_> = by_use(&self.usage_ui.providers, now).into_iter().filter(|(_, _, p)| *p > 0.0).collect();
        // A narrower sidebar has room for one fewer.
        let fits = if self.sidebar_size.width() < SIDEBAR_W as f32 { BAR_MAX - 1 } else { BAR_MAX };
        let open = self.usage_panel_open();
        let more = used.len().saturating_sub(fits);
        let tip = used
            .iter()
            .map(|(u, w, p)| format!("{} {} {}", self.provider_label(&u.provider_id), w.label.to_lowercase(), percent_label(*p)))
            .collect::<Vec<_>>()
            .join("  ·  ");
        let bar = div()
            .id("usage-bar")
            .h(px(scale::CONTROL))
            .px(px(6.0))
            .rounded(px(scale::RADIUS))
            .flex()
            .items_center()
            .gap(px(14.0))
            .cursor_pointer()
            .when(open, |d| d.bg(colors::BG_HOVER()))
            .hover(|s| s.bg(colors::BG_HOVER()))
            .when(!open, |d| d.tooltip(tooltip(if tip.is_empty() { "Usage".to_string() } else { tip }, None)))
            .on_hover(cx.listener(|this, over: &bool, _w, _cx| this.usage_ui.bar_hovered = *over))
            .on_click(cx.listener(|this, _ev, _w, cx| this.toggle_usage_panel(cx)))
            .when(used.is_empty(), |d| {
                d.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .child(icon(Icon::Gauge, scale::ICON_SM, colors::TEXT_MUTED()))
                        .child("No usage yet"),
                )
            })
            .children(used.iter().take(fits).map(|(u, w, p)| {
                // A warning is coloured until the panel has been opened on it.
                let seen = is_seen(self.usage_ui.seen.as_deref().unwrap_or_default(), u, w, *p, now);
                let color = if seen { colors::TEXT_SECONDARY() } else { tone_color(*p, colors::TEXT_SECONDARY()) };
                div()
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .child(self.provider_logo(&u.provider_id, 13.0))
                    .child(div().text_size(px(11.0)).text_color(color).child(percent_label(*p)))
            }))
            .when(more > 0, |d| d.child(div().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(format!("+{more}"))));
        // The sidebar's footer; without usage to show there is none. Its fill is
        // the sidebar's own colour, there to keep the grain out from under the numbers.
        Some(div().px(px(8.0)).py(px(FOOT_PAD)).bg(colors::BG_SURFACE()).border_t_1().border_color(colors::BORDER_SUBTLE()).child(bar).into_any_element())
    }

    /// The panel above the bar, with the open provider's fly-out beside it.
    pub(super) fn render_usage_panel(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let opened_at = self.usage_ui.opened_at?;
        if self.sidebar_collapsed || self.usage_ui.providers.is_empty() {
            return None;
        }
        let now = crate::localtime::now_unix();
        let presence = popover_open_presence(opened_at, &self.motion_live);
        let checked = self.usage_ui.providers.iter().map(|u| u.checked_at.as_str()).min().map(relative_time).unwrap_or_default();
        let refreshing = self.usage_ui.refreshing;

        let panel = card("usage-panel", (self.sidebar_size.width() - 16.0).max(PANEL_MIN), presence)
            .p(px(6.0))
            .gap(px(1.0))
            .child(rim_light(0.09))
            .child(
                div()
                    .pl(px(8.0))
                    .pr(px(2.0))
                    .pb(px(2.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(div().text_size(px(12.5)).font_weight(FontWeight::SEMIBOLD).text_color(colors::TEXT_PRIMARY()).child("Usage"))
                    .child(
                        div()
                            .id("usage-refresh")
                            .h(px(scale::CONTROL_SM))
                            .px(px(6.0))
                            .rounded(px(scale::RADIUS))
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_MUTED())
                            .when(!refreshing, |d| {
                                d.cursor_pointer()
                                    .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_SECONDARY()))
                                    .tooltip(tooltip("Check again", None))
                                    .on_click(cx.listener(|this, _ev, _w, cx| {
                                        this.request_usage(0);
                                        cx.notify();
                                    }))
                            })
                            .child(if refreshing { "Checking…".to_string() } else { checked })
                            .child(icon(Icon::ArrowClockwise, 11.0, colors::TEXT_MUTED())),
                    ),
            )
            .children(by_use(&self.usage_ui.providers, now).into_iter().map(|(u, w, used)| {
                let id = u.provider_id.clone();
                let selected = self.usage_ui.detail.as_ref().is_some_and(|(d, _)| *d == id);
                let when = match reset_at(w, now) {
                    Some(at) => format!("{} · resets in {}", w.label, time_left(at - now)),
                    None if used > 0.0 => w.label.clone(),
                    None => "Nothing used".into(),
                };
                let resets = u.resets.as_ref().map_or(0, |r| r.available);
                div()
                    .id(SharedString::from(format!("usage-row-{id}")))
                    .px(px(8.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS))
                    .flex()
                    .items_center()
                    .gap(px(10.0))
                    .cursor_pointer()
                    .when(selected, |d| d.bg(colors::BG_ACTIVE()))
                    .hover(|s| s.bg(if selected { colors::BG_ACTIVE() } else { colors::BG_HOVER() }))
                    .on_click(cx.listener(move |this, _ev, _w, cx| this.toggle_usage_detail(&id, cx)))
                    .child(self.provider_logo(&u.provider_id, 18.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(5.0))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .text_size(px(12.0))
                                    .child(div().min_w_0().truncate().text_color(colors::TEXT_PRIMARY()).child(self.provider_label(&u.provider_id)))
                                    .child(div().text_color(tone_color(used, colors::TEXT_SECONDARY())).child(percent_label(used))),
                            )
                            .child(meter(used, 3.0))
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .text_size(px(10.5))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(div().min_w_0().truncate().child(when))
                                    .when(resets > 0, |d| {
                                        d.child(div().flex_shrink_0().text_color(colors::ACCENT_LEAF()).child(format!("{resets} reset{}", if resets == 1 { "" } else { "s" })))
                                    }),
                            ),
                    )
                    .child(icon(Icon::CaretRight, 10.0, if selected { colors::TEXT_SECONDARY() } else { colors::TEXT_MUTED() }))
            }));

        let detail = self.usage_ui.detail.as_ref().and_then(|(id, at)| {
            let u = self.usage_ui.providers.iter().find(|u| u.provider_id == *id)?;
            Some(self.render_usage_detail(u, *at, now, cx))
        });

        Some(
            deferred(
                div()
                    .absolute()
                    .left(px(8.0))
                    .bottom(px(FOOT_PAD + scale::CONTROL + scale::FLOAT_GAP))
                    .flex()
                    .items_end()
                    .gap(px(scale::FLOAT_GAP))
                    .on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                        // A press on the bar is its own click, which closes the panel.
                        if !this.usage_ui.bar_hovered {
                            this.close_usage_panel(cx);
                        }
                    }))
                    .child(panel)
                    .children(detail),
            )
            .with_priority(2)
            .into_any_element(),
        )
    }

    /// One provider's limits, by the models they cover, then its resets.
    fn render_usage_detail(&self, u: &ProviderUsage, opened_at: Instant, now: i64, cx: &mut Context<Self>) -> AnyElement {
        let presence = popover_open_presence(opened_at, &self.motion_live);
        let mut rows: Vec<AnyElement> = Vec::new();
        let mut group: Option<&str> = None;
        for w in &u.windows {
            if w.group.as_deref() != group {
                group = w.group.as_deref();
                if let Some(g) = group {
                    rows.push(
                        div()
                            .when(!rows.is_empty(), |d| d.pt(px(4.0)))
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_MUTED())
                            .child(g.to_string())
                            .into_any_element(),
                    );
                }
            }
            let used = used_now(w, now);
            rows.push(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .child(
                        div()
                            .flex()
                            .justify_between()
                            .text_size(px(12.0))
                            .child(div().text_color(colors::TEXT_PRIMARY()).child(w.label.clone()))
                            .child(div().text_color(tone_color(used, colors::TEXT_SECONDARY())).child(percent_label(used))),
                    )
                    .child(meter(used, 4.0))
                    .children(reset_at(w, now).map(|at| {
                        div()
                            .flex()
                            .justify_between()
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_MUTED())
                            .child(format!("Resets in {}", time_left(at - now)))
                            .child(local_when(at, now))
                    }))
                    .into_any_element(),
            );
        }

        card("usage-detail", DETAIL_W, presence)
            .p(px(12.0))
            .gap(px(12.0))
            .child(rim_light(0.09))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(self.provider_logo(&u.provider_id, 16.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(colors::TEXT_PRIMARY())
                            .child(self.provider_label(&u.provider_id)),
                    )
                    .children(u.plan.clone().map(|plan| {
                        div()
                            .px(px(6.0))
                            .py(px(1.0))
                            .rounded_full()
                            .bg(colors::BG_ACTIVE())
                            .border_1()
                            .border_color(colors::BORDER_SUBTLE())
                            .text_size(px(10.5))
                            .text_color(colors::TEXT_SECONDARY())
                            .child(plan)
                    })),
            )
            .children(rows)
            .when(!u.facts.is_empty(), |d| {
                d.child(
                    div().pt(px(10.0)).border_t_1().border_color(colors::BORDER_SUBTLE()).flex().flex_col().gap(px(4.0)).children(u.facts.iter().map(|f| {
                        div()
                            .flex()
                            .justify_between()
                            .text_size(px(11.0))
                            .child(div().text_color(colors::TEXT_MUTED()).child(f.label.clone()))
                            .child(div().text_color(colors::TEXT_SECONDARY()).child(f.value.clone()))
                    })),
                )
            })
            .children(self.render_usage_resets(u, now, cx))
            .into_any_element()
    }

    /// The resets a provider lets the user spend. Spending one can't be undone,
    /// so the button asks once more in place.
    fn render_usage_resets(&self, u: &ProviderUsage, now: i64, cx: &mut Context<Self>) -> Option<AnyElement> {
        let resets = u.resets.as_ref()?;
        let attempt = self.usage_ui.attempt.as_ref().filter(|a| a.provider == u.provider_id);
        let waiting = attempt.is_some_and(|a| a.waiting);
        let in_doubt = attempt.is_some_and(|a| !a.waiting);
        let section = div().pt(px(10.0)).border_t_1().border_color(colors::BORDER_SUBTLE()).flex().flex_col().gap(px(8.0)).text_size(px(11.0));
        if resets.available == 0 && attempt.is_none() {
            return Some(section.text_color(colors::TEXT_MUTED()).child("No usage resets available").into_any_element());
        }
        let first = resets.credits.first();
        let credit = first.map(|c| c.id.clone());
        let expires = first
            .and_then(|c| c.expires_at.as_deref())
            .and_then(parse_rfc3339)
            .filter(|at| *at > now)
            .map(|at| format!("{} in {}", if resets.available > 1 { "Next expires" } else { "Expires" }, time_left(at - now)));
        if self.usage_ui.confirm.as_deref() == Some(u.provider_id.as_str()) {
            let id = u.provider_id.clone();
            return Some(
                section
                    .child(div().text_color(colors::TEXT_SECONDARY()).child("This clears your current limits now and uses up one reset. It can't be undone."))
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap(px(4.0))
                            .child(
                                small_button("usage-reset-confirm", "Reset now", true)
                                    .on_click(cx.listener(move |this, _ev, _w, cx| this.consume_usage_reset(&id, credit.clone(), cx))),
                            )
                            // Where "Use reset" was, so a double click can't spend one.
                            .child(small_button("usage-reset-cancel", "Cancel", false).on_click(cx.listener(|this, _ev, _w, cx| {
                                this.usage_ui.confirm = None;
                                cx.notify();
                            }))),
                    )
                    .into_any_element(),
            );
        }
        let id = u.provider_id.clone();
        let title = if in_doubt {
            "Last reset not confirmed".to_string()
        } else {
            format!("{} reset{} available", resets.available, if resets.available == 1 { "" } else { "s" })
        };
        Some(
            section
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.0))
                        .child(
                            div()
                                .min_w_0()
                                .flex()
                                .flex_col()
                                .gap(px(1.0))
                                .child(div().text_color(colors::TEXT_PRIMARY()).child(title))
                                .children(expires.map(|e| div().text_size(px(10.5)).text_color(colors::TEXT_MUTED()).child(e))),
                        )
                        .child(if waiting {
                            div().text_color(colors::TEXT_MUTED()).child("Resetting…").into_any_element()
                        } else {
                            small_button("usage-reset", if in_doubt { "Try again" } else { "Use reset" }, true)
                                .on_click(cx.listener(move |this, _ev, _w, cx| {
                                    this.usage_ui.confirm = Some(id.clone());
                                    cx.notify();
                                }))
                                .into_any_element()
                        }),
                )
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(label: &str, used: f64, resets_at: Option<&str>) -> UsageWindow {
        UsageWindow { id: label.into(), label: label.into(), group: None, used_percent: used, resets_at: resets_at.map(str::to_string) }
    }

    #[test]
    fn the_tightest_limit_leads_until_it_resets() {
        let u = ProviderUsage {
            provider_id: "codex".into(),
            plan: None,
            windows: vec![window("5-hour", 62.0, Some("2026-12-22T02:00:00Z")), window("Weekly", 13.0, Some("2026-12-26T02:00:00Z"))],
            facts: vec![],
            resets: None,
            checked_at: "2026-12-22T00:00:00Z".into(),
        };
        let at = |s: &str| parse_rfc3339(s).unwrap();
        assert_eq!(tightest(&u, at("2026-12-22T01:00:00Z")).unwrap().label, "5-hour");
        // Past its reset time the 5-hour limit is empty again, before the daemon says so.
        assert_eq!(tightest(&u, at("2026-12-22T03:00:00Z")).unwrap().label, "Weekly");
    }

    #[test]
    fn a_seen_warning_stays_quiet_until_it_gets_worse_or_returns() {
        let now = parse_rfc3339("2026-12-22T01:00:00Z").unwrap();
        let usage = |used: f64| {
            vec![ProviderUsage {
                provider_id: "agy".into(),
                plan: None,
                windows: vec![window("Weekly", used, Some("2026-12-24T00:00:00Z"))],
                facts: vec![],
                resets: None,
                checked_at: String::new(),
            }]
        };
        let quiet = |seen: &[Seen], used: f64, now: i64| {
            let u = usage(used);
            is_seen(seen, &u[0], &u[0].windows[0], used, now)
        };
        assert!(!quiet(&[], 87.0, now));
        let seen = see_all(&[], &usage(87.0), now);
        assert!(quiet(&seen, 87.0, now) && quiet(&seen, 89.0, now));
        // Red is news, even after amber was seen.
        assert!(!quiet(&seen, 91.0, now));
        // Dropped to calm (a reset was used): amber is news again.
        assert!(!quiet(&still_seen(&seen, &usage(5.0), now), 80.0, now));
        // Red seen, eased to amber: red is news again, amber isn't.
        let eased = still_seen(&see_all(&[], &usage(95.0), now), &usage(80.0), now);
        assert!(quiet(&eased, 80.0, now) && !quiet(&eased, 95.0, now));
        // The next week's warning is a new one; a provider missing for a moment isn't forgotten.
        assert!(!quiet(&seen, 87.0, now + 3 * 86_400));
        assert_eq!(still_seen(&seen, &[], now), seen);
    }

    #[test]
    fn labels_stay_short_and_honest() {
        assert_eq!(percent_label(0.0), "0%");
        assert_eq!(percent_label(0.3), "<1%");
        assert_eq!(percent_label(87.4), "87%");
        assert_eq!(time_left(2 * 86_400 + 2 * 3600), "2d 2h");
        assert_eq!(time_left(3 * 3600), "3h");
        assert_eq!(time_left(3 * 3600 + 12 * 60), "3h 12m");
        assert_eq!(time_left(20), "1m");
        assert_eq!((tone(74.9), tone(75.0), tone(90.0)), (Tone::Calm, Tone::Warn, Tone::High));
    }

    #[test]
    fn attempt_keys_are_distinct_v4_uuids() {
        let (a, b) = (attempt_key(), attempt_key());
        assert_ne!(a, b);
        assert_eq!(a.len(), 36);
        assert_eq!(a.as_bytes()[14], b'4');
        assert!(matches!(a.as_bytes()[19], b'8' | b'9' | b'a' | b'b'));
    }

    #[test]
    fn usage_events_deserialize() {
        let ev: DaemonEvent = serde_json::from_value(json!({
            "type": "usage.updated",
            "usage": [{
                "providerId": "codex", "plan": "Plus", "checkedAt": "2026-12-22T00:00:00Z", "facts": [],
                "windows": [{ "id": "p", "label": "5-hour", "usedPercent": 4 }],
                "resets": { "available": 1, "credits": [{ "id": "c", "expiresAt": "2026-12-30T00:00:00Z" }] }
            }]
        }))
        .unwrap();
        let DaemonEvent::UsageUpdated { usage } = ev else { panic!("wrong variant") };
        assert_eq!(usage[0].resets.as_ref().unwrap().credits[0].id, "c");
    }
}
