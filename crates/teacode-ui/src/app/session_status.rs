//! The status cluster at the right of each sidebar session row: a tight,
//! overlapping stack of agent and terminal tiles (corner throbbers on
//! working agents, a streaming sprite on running terminals, `+N` past three)
//! and, left of it, the few contextual marks
//! that matter (approval, error, unread, scheduled, shared). Hovering it
//! shows one line of detail beside the sidebar. Ported from the PWA's
//! `SessionStatusCluster` / `lib/session-status.ts`.
//!
//! Rows with nothing working are "quiet": the cluster goes out of focus, with
//! bare greyscale glyphs and no tile chrome (see [`shows_colour`]), and comes
//! back in colour under the pointer, on the open row, or when work starts.

use std::collections::HashSet;
use std::f32::consts::TAU;

use gpui::{radians, svg, FontFeatures, Transformation};

use super::*;
use crate::protocol::{SessionAgentKind, SessionAgentSummary};
use crate::widgets::HoverDiv;

/// Tiles shown before the rest fold into `+N`.
pub(super) const MAX_VISIBLE: usize = 3;
const TILE: f32 = 20.0;
const TILE_RADIUS: f32 = 6.0;
/// The ring of row background cut around each tile, pill and throbber.
const CUT: f32 = 1.5;
const OVERLAP: f32 = 4.0;
const PILL_OVERLAP: f32 = 3.0;
/// How strongly the greyscale glyphs of a quiet row show.
const QUIET_ALPHA: f32 = 0.5;
/// Colour returns this quickly under the pointer (and when work starts)...
const FADE_IN: Duration = Duration::from_millis(150);
/// ...and drains this quickly when the pointer leaves or the session goes quiet.
const FADE_OUT: Duration = Duration::from_millis(200);
const VIEWED_FILE: &str = "session-viewed.json";
const VIEWED_KEEP: usize = 200;

// ---- Model -----------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Slot {
    pub kind: SessionAgentKind,
    pub provider: Option<String>,
    pub label: String,
    pub working: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum IndicatorKind {
    Approval,
    Error,
    Unread,
    Scheduled,
    Shared,
}

impl IndicatorKind {
    /// Indicators that need the user stay coloured on a quiet row; the
    /// informational ones (scheduled, shared) go greyscale there, and so does
    /// an error once the user has opened the session since it happened.
    pub(super) fn keeps_colour(self, acknowledged: bool) -> bool {
        match self {
            IndicatorKind::Approval | IndicatorKind::Unread => true,
            IndicatorKind::Error => !acknowledged,
            IndicatorKind::Scheduled | IndicatorKind::Shared => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Indicator {
    pub kind: IndicatorKind,
    pub label: String,
    /// The user has seen the session since this appeared (it rests like a quiet agent).
    pub acknowledged: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct StatusView {
    /// Up to `MAX_VISIBLE` tiles: main, working subagents, working terminals, then idle ones.
    pub visible: Vec<Slot>,
    /// Tiles behind `+N`.
    pub overflow: usize,
    pub indicators: Vec<Indicator>,
    /// Nothing in the session is working (no main agent, subagent or terminal).
    pub quiet: bool,
    /// Plain sentences joined with " • ", or "Idle".
    pub tooltip: String,
}

/// What the row knows beyond the summary itself.
#[derive(Debug, Clone, Default)]
pub(super) struct StatusInputs {
    /// Main agent `(provider, label)` resolved from `active_agents`, used
    /// only when the daemon sent no `agents` list (older daemons).
    pub main_fallback: Option<(Option<String>, String)>,
    /// Approval prompts this client holds for the session.
    pub client_approvals: usize,
    /// A reply landed since the session was last viewed.
    pub unread: bool,
    /// The session was on screen after its last update (so after any error in it).
    pub seen: bool,
}

fn rank(a: &SessionAgentSummary) -> u8 {
    match (a.kind, a.working) {
        (SessionAgentKind::Main, true) => 0,
        (SessionAgentKind::Main, false) => 1,
        (SessionAgentKind::Subagent, true) => 2,
        (SessionAgentKind::Terminal, true) => 3,
        (SessionAgentKind::Subagent, false) => 4,
        (SessionAgentKind::Terminal, false) => 5,
    }
}

fn slots(s: &SessionSummary, main_fallback: Option<&(Option<String>, String)>) -> Vec<Slot> {
    let mut raw: Vec<SessionAgentSummary> = if !s.agents.is_empty() {
        s.agents.clone()
    } else {
        let mut v = Vec::new();
        if let Some((provider, label)) = main_fallback {
            v.push(SessionAgentSummary { id: None, kind: SessionAgentKind::Main, provider: provider.clone(), label: label.clone(), working: s.active_turn });
        } else if s.active_turn {
            v.push(SessionAgentSummary { id: None, kind: SessionAgentKind::Main, provider: None, label: "Agent".into(), working: true });
        }
        for _ in 0..s.running_subagents {
            v.push(SessionAgentSummary { id: None, kind: SessionAgentKind::Subagent, provider: None, label: "Subagent".into(), working: true });
        }
        v
    };
    raw.sort_by_key(rank);
    raw.into_iter()
        .map(|a| {
            let label = if !a.label.trim().is_empty() {
                a.label
            } else if a.kind == SessionAgentKind::Terminal {
                "Terminal".into()
            } else {
                "Agent".into()
            };
            Slot { kind: a.kind, provider: a.provider, label, working: a.working }
        })
        .collect()
}

fn tooltip_text(all: &[Slot], indicators: &[Indicator]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let main = all.iter().find(|a| a.kind == SessionAgentKind::Main && a.working);
    let subs = all.iter().filter(|a| a.kind == SessionAgentKind::Subagent && a.working).count();
    let subs_text = |n: usize| if n == 1 { "1 subagent".to_string() } else { format!("{n} subagents") };
    match (main, subs) {
        (None, 0) => {}
        (Some(m), 0) => parts.push(format!("{} is working", m.label)),
        (Some(m), n) => parts.push(format!("{} & {} are working", m.label, subs_text(n))),
        (None, 1) => parts.push("1 subagent is working".into()),
        (None, n) => parts.push(format!("{} are working", subs_text(n))),
    }
    match all.iter().filter(|a| a.kind == SessionAgentKind::Terminal && a.working).count() {
        0 => {}
        1 => parts.push("1 terminal running".into()),
        n => parts.push(format!("{n} terminals running")),
    }
    parts.extend(indicators.iter().map(|i| i.label.clone()));
    if parts.is_empty() {
        return "Idle".into();
    }
    parts.join(" \u{2022} ")
}

/// Derives the cluster for one row: tiles, `+N`, indicators and tooltip.
pub(super) fn derive_status(s: &SessionSummary, inputs: &StatusInputs) -> StatusView {
    let all = slots(s, inputs.main_fallback.as_ref());
    let mut indicators = Vec::new();
    let approvals = (s.pending_approvals as usize).max(inputs.client_approvals);
    if approvals > 0 {
        indicators.push(Indicator { kind: IndicatorKind::Approval, label: "Needs your approval".into(), acknowledged: false });
    } else if s.pending_asks > 0 {
        // An agent's question waits on the user like an approval does.
        indicators.push(Indicator { kind: IndicatorKind::Approval, label: "Has a question for you".into(), acknowledged: false });
    }
    if s.has_error {
        indicators.push(Indicator { kind: IndicatorKind::Error, label: "Last turn failed".into(), acknowledged: inputs.seen });
    }
    if inputs.unread {
        indicators.push(Indicator { kind: IndicatorKind::Unread, label: "New replies".into(), acknowledged: false });
    }
    if s.scheduled_count > 0 {
        indicators.push(Indicator { kind: IndicatorKind::Scheduled, label: match s.scheduled_count {
                1 => "1 message scheduled".into(),
                n => format!("{n} messages scheduled"),
            },
            acknowledged: false,
        });
    }
    if s.shared {
        indicators.push(Indicator { kind: IndicatorKind::Shared, label: "Shared with guests".into(), acknowledged: false });
    }
    let tooltip = tooltip_text(&all, &indicators);
    let quiet = !all.iter().any(|a| a.working);
    let overflow = all.len().saturating_sub(MAX_VISIBLE);
    let visible = all.into_iter().take(MAX_VISIBLE).collect();
    StatusView { visible, overflow, indicators, quiet, tooltip }
}

/// Whether a row's cluster shows in colour: always while something works, and
/// otherwise only under the pointer or on the open session.
pub(super) fn shows_colour(quiet: bool, row_hovered: bool, selected: bool) -> bool {
    !quiet || row_hovered || selected
}

// ---- Unread tracking ---------------------------------------------------------

/// Per-session "last viewed" stamps (kept on disk) plus replies that
/// finished while a session was in the background, and the hovered cluster.
#[derive(Default)]
pub(super) struct SessionStatusState {
    /// Session id -> unix seconds it was last on screen.
    viewed: HashMap<String, i64>,
    unread: HashSet<String>,
    /// The session whose cluster the pointer is over (shows the tooltip).
    pub hover: Option<String>,
    /// The session whose row the pointer is over (restores a quiet row's colour).
    pub row_hover: Option<String>,
    /// Per session, how far its cluster has faded back to colour (1) from greyscale (0).
    fades: RefCell<HashMap<String, Fade>>,
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

impl SessionStatusState {
    pub(super) fn load() -> Self {
        let viewed = crate::util::ui_state_file(VIEWED_FILE)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<HashMap<String, i64>>(&raw).ok())
            .unwrap_or_default();
        Self { viewed, ..Default::default() }
    }

    fn save(&self) {
        let Some(path) = crate::util::ui_state_file(VIEWED_FILE) else { return };
        let mut entries: Vec<(&String, &i64)> = self.viewed.iter().collect();
        entries.sort_by(|a, b| b.1.cmp(a.1));
        entries.truncate(VIEWED_KEEP);
        let map: HashMap<&String, &i64> = entries.into_iter().collect();
        if let Ok(json) = serde_json::to_string(&map) {
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(path, json);
        }
    }

    /// The session is (or just was) on screen: everything up to now is read.
    pub(super) fn mark_viewed(&mut self, id: &str, updated_at: Option<&str>) {
        let stamp = now_secs().max(updated_at.and_then(parse_rfc3339).unwrap_or(0));
        self.unread.remove(id);
        if self.viewed.get(id).copied() != Some(stamp) {
            self.viewed.insert(id.to_string(), stamp);
            self.save();
        }
    }

    /// A main turn finished.
    pub(super) fn on_turn_finished(&mut self, id: &str, is_active: bool) {
        if is_active {
            self.mark_viewed(id, None);
        } else {
            self.unread.insert(id.to_string());
        }
    }

    /// A `session.updated` arrived; `was_working` is the previous summary's `active_turn`.
    pub(super) fn on_session_updated(&mut self, s: &SessionSummary, was_working: bool, is_active: bool) {
        if is_active {
            self.mark_viewed(&s.id, Some(&s.updated_at));
        } else if was_working && !s.active_turn {
            self.unread.insert(s.id.clone());
        }
    }

    /// Forgets the colour fades of sessions no longer listed (a listed one
    /// that comes back starts at rest).
    pub(super) fn forget_unlisted(&self, listed: &[SessionSummary]) {
        self.fades.borrow_mut().retain(|id, _| listed.iter().any(|s| &s.id == id));
    }

    /// The session was last on screen at or after its last update.
    pub(super) fn seen_since_update(&self, s: &SessionSummary) -> bool {
        if self.unread.contains(&s.id) {
            return false;
        }
        matches!((self.viewed.get(&s.id), parse_rfc3339(&s.updated_at)), (Some(v), Some(u)) if u <= *v)
    }

    pub(super) fn is_unread(&self, s: &SessionSummary, is_active: bool) -> bool {
        if is_active {
            return false;
        }
        if self.unread.contains(&s.id) {
            return true;
        }
        let updated = parse_rfc3339(&s.updated_at);
        matches!((self.viewed.get(&s.id), updated), (Some(v), Some(u)) if u > *v)
    }
}

// ---- Terminal artwork ----------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TerminalState {
    Idle,
    Running,
}

const TERMINAL_IDLE_FRAMES: [&str; 2] = ["terminal/idle-0.svg", "terminal/idle-1.svg"];
const TERMINAL_RUNNING_FRAMES: [&str; 8] = [
    "terminal/running-0.svg",
    "terminal/running-1.svg",
    "terminal/running-2.svg",
    "terminal/running-3.svg",
    "terminal/running-4.svg",
    "terminal/running-5.svg",
    "terminal/running-6.svg",
    "terminal/running-7.svg",
];

const GLYPH: f32 = 14.0;
/// Idle: the cursor breathes idle-0 (lit) <-> idle-1 (dim) on this sine cycle.
const IDLE_CYCLE: Duration = Duration::from_millis(2400);
/// Running: each frame holds, then crossfades into the next.
const RUN_HOLD_MS: f32 = 750.0;
const RUN_FADE_MS: f32 = 500.0;
/// Still frames under reduced motion (running stays distinct from idle).
const IDLE_STILL: usize = 0;
const RUN_STILL: usize = 2;

/// One sprite frame at `alpha`, stacked in the glyph box.
fn sprite_layer(path: &'static str, alpha: f32) -> HoverDiv {
    div()
        .absolute()
        .top_0()
        .left_0()
        .size(px(GLYPH))
        .opacity(alpha)
        .child(svg().path(path).size(px(GLYPH)).text_color(colors::ACCENT_GREEN()))
}

/// The frames to draw at loop position `t` (0..1) and their opacities, which sum to 1.
pub(super) fn terminal_frames(state: TerminalState, t: f32) -> [(usize, f32); 2] {
    let ease = |x: f32| 0.5 - 0.5 * (x.clamp(0.0, 1.0) * std::f32::consts::PI).cos();
    match state {
        TerminalState::Idle => {
            let dim = 0.5 - 0.5 * (t * TAU).cos();
            [(0, 1.0 - dim), (1, dim)]
        }
        TerminalState::Running => {
            let n = TERMINAL_RUNNING_FRAMES.len();
            let slot = RUN_HOLD_MS + RUN_FADE_MS;
            let ms = t.clamp(0.0, 1.0) * slot * n as f32;
            let i = ((ms / slot) as usize).min(n - 1);
            let fade = ease((ms - i as f32 * slot - RUN_HOLD_MS) / RUN_FADE_MS);
            [(i, 1.0 - fade), ((i + 1) % n, fade)]
        }
    }
}

/// The terminal glyph at rest: the still idle frame in `color`, for quiet rows.
fn terminal_still(color: Rgba) -> AnyElement {
    div()
        .relative()
        .flex_shrink_0()
        .size(px(GLYPH))
        .child(svg().path(TERMINAL_IDLE_FRAMES[IDLE_STILL]).size(px(GLYPH)).text_color(color))
        .into_any_element()
}

/// The glyph inside a terminal tile: the terminal sprite (`assets/terminal/`)
/// at 14px in ACCENT_GREEN, moving gently: idle crossfades its cursor between
/// lit and dim on a 2.4s sine; running holds each output frame, then
/// crossfades into the next (8 frames, ~10s loop). Running terminals carry no
/// corner throbber; the sprite says it. Reduced motion holds a still frame
/// per state. The one place terminal artwork is chosen.
pub(super) fn terminal_glyph(id: SharedString, state: TerminalState) -> AnyElement {
    let (frames, still): (&'static [&'static str], usize) = match state {
        TerminalState::Idle => (&TERMINAL_IDLE_FRAMES, IDLE_STILL),
        TerminalState::Running => (&TERMINAL_RUNNING_FRAMES, RUN_STILL),
    };
    let glyph = div().relative().flex_shrink_0().size(px(GLYPH));
    if crate::theme::reduce_motion() {
        return glyph.child(sprite_layer(frames[still], 1.0)).into_any_element();
    }
    let cycle = match state {
        TerminalState::Idle => IDLE_CYCLE,
        TerminalState::Running => Duration::from_millis(((RUN_HOLD_MS + RUN_FADE_MS) * frames.len() as f32) as u64),
    };
    glyph
        .with_animation(id, Animation::new(cycle).repeat(), move |el, t| {
            let [(a, wa), (b, wb)] = terminal_frames(state, t);
            el.child(sprite_layer(frames[a], wa)).when(wb > 0.0, |d| d.child(sprite_layer(frames[b], wb)))
        })
        .into_any_element()
}

// ---- Rendering -------------------------------------------------------------------

/// The row background a cutout must match, at rest and under the pointer.
#[derive(Clone)]
pub(super) struct RowBg {
    pub base: Rgba,
    pub group: SharedString,
    /// The open session's row.
    pub selected: bool,
}

impl RowBg {
    pub(super) fn new(is_active: bool, group: SharedString) -> Self {
        // Active rows draw BG_ACTIVE at 85% over the sidebar surface.
        let base = if is_active { mix(colors::BG_SURFACE(), colors::BG_ACTIVE(), 0.85) } else { colors::BG_SURFACE() };
        Self { base, group, selected: is_active }
    }

    /// A div filled with the row's background, following its hover, at `alpha`
    /// (0 leaves it clear: a quiet row's tiles have no cutout ring).
    fn fill(&self, alpha: f32) -> HoverDiv {
        div().bg(scaled(self.base, alpha)).group_hover(self.group.clone(), move |s| s.bg(scaled(colors::BG_HOVER(), alpha)))
    }
}

/// `c` with its alpha scaled by `k`.
fn scaled(c: Rgba, k: f32) -> Rgba {
    Rgba { a: c.a * k.clamp(0.0, 1.0), ..c }
}

/// Wraps `inner` in a ring of row background `CUT` px wide that takes no layout room
/// vertically. The ring takes up room (and fades with `level`) even when clear, so a
/// quiet row lays out exactly like an active one.
fn cutout(row: &RowBg, radius: f32, level: f32, inner: impl IntoElement) -> HoverDiv {
    row.fill(level).flex_shrink_0().my(px(-CUT)).p(px(CUT)).rounded(px(radius + CUT)).child(inner)
}

/// A glyph box holding colour and greyscale renderings of one mark. At rest only the
/// layer in use is built; mid-fade the two cross-dissolve.
fn dissolve(size: f32, level: f32, colour: impl FnOnce() -> AnyElement, grey: impl FnOnce() -> AnyElement) -> AnyElement {
    let layer = |el: AnyElement, alpha: f32| div().absolute().top_0().left_0().size(px(size)).opacity(alpha).child(el);
    match (level >= 0.999, level <= 0.001) {
        (true, _) => colour(),
        (_, true) => div().flex_shrink_0().size(px(size)).opacity(QUIET_ALPHA).child(grey()).into_any_element(),
        _ => div()
            .relative()
            .flex_shrink_0()
            .size(px(size))
            .child(layer(grey(), (1.0 - level) * QUIET_ALPHA))
            .child(layer(colour(), level))
            .into_any_element(),
    }
}

/// The corner throbber: a 7px ring spinning in a 10px disc of row background.
fn throbber(id: SharedString, brand: Rgba, row: &RowBg, level: f32) -> AnyElement {
    let disc = row
        .fill(1.0)
        .opacity(level)
        .absolute()
        .right(px(-3.))
        .bottom(px(-3.))
        .size(px(10.))
        .rounded_full()
        .flex()
        .items_center()
        .justify_center();
    if crate::theme::reduce_motion() {
        return disc.child(div().size(px(7.)).rounded_full().bg(brand)).into_any_element();
    }
    let arc = svg()
        .path("status/ring-arc.svg")
        .absolute()
        .top_0()
        .left_0()
        .size(px(7.))
        .text_color(brand)
        .with_animation(id, Animation::new(Duration::from_millis(850)).repeat(), |el, t| {
            el.with_transformation(Transformation::rotate(radians(t * TAU)))
        });
    disc.child(
        div()
            .relative()
            .size(px(7.))
            .child(svg().path("status/ring-track.svg").absolute().top_0().left_0().size(px(7.)).text_color(tint(brand, 0.24)))
            .child(arc),
    )
    .into_any_element()
}

fn indicator(ind: &Indicator, sid: &str, level: f32) -> AnyElement {
    // Only the informational marks follow the row's colour level.
    let level = if ind.kind.keeps_colour(ind.acknowledged) { 1.0 } else { level };
    let glyph = |which: Icon, color: Rgba| icon(which, 13.0, color).into_any_element();
    match ind.kind {
        IndicatorKind::Approval => {
            let el = div().flex_shrink_0().flex().child(glyph(Icon::ShieldCheck, colors::ACCENT_AMBER()));
            if crate::theme::reduce_motion() {
                return el.into_any_element();
            }
            el.with_animation(
                SharedString::from(format!("sstat-appr-{sid}")),
                Animation::new(Duration::from_millis(1800)).repeat().with_easing(pulsating_between(0.45, 1.0)),
                |d, t| d.opacity(t),
            )
            .into_any_element()
        }
        // Acknowledged: rests muted on a quiet row, red again under the pointer.
        IndicatorKind::Error => glyph(Icon::Warning, mix(colors::TEXT_MUTED(), colors::ACCENT_RED(), level)),
        IndicatorKind::Unread => div()
            .flex_shrink_0()
            .size(px(7.))
            .rounded_full()
            .bg(colors::ACCENT_LEAF())
            .shadow(vec![leaf_glow(0.5, 8.0, 0.0)])
            .into_any_element(),
        // Informational: muted on a quiet row, colour as the row comes back.
        IndicatorKind::Scheduled => glyph(Icon::Clock, mix(colors::TEXT_MUTED(), colors::ACCENT_BLUE(), level)),
        IndicatorKind::Shared => glyph(Icon::Broadcast, mix(colors::TEXT_MUTED(), colors::ACCENT_PURPLE(), level)),
    }
}

impl TeaCodeApp {
    /// The cluster's model for a sidebar row.
    pub(super) fn session_status_view(&self, s: &SessionSummary, is_active: bool) -> StatusView {
        let main_fallback = if s.agents.is_empty() {
            s.active_agents.first().map(|m| match self.mention_for(&m.agent).0 {
                Some(model) => (Some(model.provider.clone()), model.display_name.clone()),
                None => (m.provider.clone(), m.agent.clone()),
            })
        } else {
            None
        };
        let inputs = StatusInputs {
            main_fallback,
            client_approvals: self.provider_ui.permissions.iter().filter(|p| p.session_id == s.id).count(),
            unread: self.session_status.is_unread(s, is_active),
            seen: is_active || self.session_status.seen_since_update(s),
        };
        derive_status(s, &inputs)
    }

    /// How far a row's cluster is back in colour right now (1) from out-of-focus greyscale (0).
    /// Eased per session, retargeting mid-fade without a jump; asks for frames while moving.
    fn colour_level(&self, s: &SessionSummary, view: &StatusView, row: &RowBg) -> f32 {
        let hovered = self.session_status.row_hover.as_deref() == Some(s.id.as_str());
        let target = shows_colour(view.quiet, hovered, row.selected);
        let mut fades = self.session_status.fades.borrow_mut();
        let fade = fades.entry(s.id.clone()).or_insert_with(|| Fade::settled(target, FADE_IN, FADE_OUT));
        fade.set(target);
        let (level, moving) = fade.sample();
        if moving {
            self.motion_live.set(true);
        }
        level
    }

    fn status_tile(&self, slot: &Slot, key: &str, row: &RowBg, level: f32) -> HoverDiv {
        let terminal = slot.kind == SessionAgentKind::Terminal;
        let brand = if terminal {
            colors::ACCENT_GREEN()
        } else {
            slot.provider.as_deref().map(|p| self.provider_brand(p)).unwrap_or(colors::TEXT_SECONDARY())
        };
        // The tile's own chrome (fill and border) fades out with the colour; the size stays.
        let (fill, edge) = if terminal {
            (mix(colors::BG_ELEVATED(), colors::ACCENT_GREEN(), 0.14), tint(colors::ACCENT_GREEN(), 0.32))
        } else {
            (colors::BG_ELEVATED(), colors::BORDER_SUBTLE())
        };
        let mut tile = div()
            .relative()
            .size(px(TILE))
            .rounded(px(TILE_RADIUS))
            .border_1()
            .bg(scaled(fill, level))
            .border_color(scaled(edge, level))
            .flex()
            .items_center()
            .justify_center();
        tile = if terminal {
            let state = if slot.working { TerminalState::Running } else { TerminalState::Idle };
            let id = SharedString::from(format!("sstat-term-{key}"));
            tile.child(dissolve(GLYPH, level, || terminal_glyph(id, state), || terminal_still(colors::TEXT_MUTED())))
        } else {
            let letter = || slot.label.chars().next().map(|c| c.to_uppercase().to_string()).unwrap_or_else(|| "?".into());
            let monogram = |color: Rgba| {
                div().text_size(px(9.5)).font_weight(FontWeight::BOLD).text_color(color).child(letter()).into_any_element()
            };
            match slot.provider.as_deref() {
                Some(p) if self.provider_has_logo(p) => tile.child(dissolve(
                    13.0,
                    level,
                    || self.provider_logo(p, 13.0),
                    || self.provider_logo_grey(p, 13.0).unwrap_or_else(|| monogram(colors::TEXT_MUTED())),
                )),
                _ => tile.child(dissolve(13.0, level, || monogram(brand), || monogram(colors::TEXT_MUTED()))),
            }
        };
        // Terminals say "running" with their streaming sprite instead.
        if slot.working && !terminal {
            tile = tile.child(throbber(SharedString::from(format!("sstat-spin-{key}")), brand, row, level));
        }
        cutout(row, TILE_RADIUS, level, tile)
    }

    /// The status cluster for a sidebar row, or `None` when there is nothing to show.
    pub(super) fn render_session_status(&self, s: &SessionSummary, view: StatusView, row: RowBg, cx: &mut Context<Self>) -> Option<AnyElement> {
        if view.visible.is_empty() && view.indicators.is_empty() {
            return None;
        }
        let level = self.colour_level(s, &view, &row);
        // Row-reverse so the first tile paints last and sits on top.
        let mut stack: Vec<HoverDiv> = Vec::new();
        if view.overflow > 0 {
            let mut pill = div()
                .h(px(TILE))
                .min_w(px(TILE))
                .pl(px(6.))
                .pr(px(5.))
                .rounded(px(TILE_RADIUS))
                .bg(scaled(colors::BG_ACTIVE(), level))
                .border_1()
                .border_color(scaled(colors::BORDER_SUBTLE(), level))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(10.))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(mix(colors::TEXT_MUTED(), colors::TEXT_SECONDARY(), level))
                .child(format!("+{}", view.overflow));
            pill.text_style().font_features = Some(FontFeatures(Arc::new(vec![("tnum".into(), 1)])));
            stack.push(cutout(&row, TILE_RADIUS, level, pill));
        }
        for (i, slot) in view.visible.iter().enumerate().rev() {
            let tile = self.status_tile(slot, &format!("{}-{i}", s.id), &row, level);
            // Overlap the right-hand neighbour; the cutouts overhang by CUT each.
            let tile = match (stack.is_empty(), i + 1 == view.visible.len() && view.overflow > 0) {
                (true, _) => tile,
                (false, true) => tile.mr(px(-(PILL_OVERLAP + 2.0 * CUT))),
                (false, false) => tile.mr(px(-(OVERLAP + 2.0 * CUT))),
            };
            stack.push(tile);
        }
        let hovered = self.session_status.hover.as_deref() == Some(s.id.as_str());
        let sid = s.id.clone();
        let tip = view.tooltip.clone();
        Some(
            div()
                .id(SharedString::from(format!("sstat-{}", s.id)))
                .relative()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(6.))
                .when(!view.indicators.is_empty(), |d| {
                    d.child(div().flex().items_center().gap(px(5.)).children(view.indicators.iter().map(|i| indicator(i, &s.id, level))))
                })
                .when(!stack.is_empty(), |d| d.child(div().flex().flex_row_reverse().items_center().mr(px(-CUT)).children(stack)))
                .on_hover(cx.listener(move |this, over: &bool, _w, cx| {
                    let next = if *over { Some(sid.clone()) } else if this.session_status.hover.as_deref() == Some(sid.as_str()) { None } else { return };
                    if this.session_status.hover != next {
                        this.session_status.hover = next;
                        cx.notify();
                    }
                }))
                .when(hovered && !tip.is_empty(), |d| {
                    // Beside the sidebar's edge, level with the cluster: it never covers another row.
                    d.child(
                        deferred(
                            div()
                                .absolute()
                                .left(relative(1.))
                                .ml(px(18. + 8.))
                                .top(px(-4.))
                                .px(px(9.))
                                .py(px(5.))
                                .rounded(px(scale::RADIUS))
                                .bg(colors::BG_POPOVER())
                                .border_1()
                                .border_color(colors::BORDER_STRONG())
                                .shadow(float_shadow())
                                .whitespace_nowrap()
                                .text_size(px(11.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(colors::TEXT_PRIMARY())
                                .child(tip),
                        )
                        .with_priority(2),
                    )
                })
                .into_any_element(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn summary() -> SessionSummary {
        serde_json::from_value(serde_json::json!({
            "id": "s1", "title": "t", "createdAt": "2026-12-07T10:00:00Z", "updatedAt": "2026-12-07T10:00:00Z",
            "pinnedSections": [], "activeAgents": [], "delegateUnlocked": false,
            "runningTools": 0, "runningSubagents": 0
        }))
        .unwrap()
    }

    fn agent(kind: SessionAgentKind, label: &str, working: bool) -> SessionAgentSummary {
        SessionAgentSummary { id: None, kind, provider: Some("anthropic".into()), label: label.into(), working }
    }

    #[test]
    fn orders_main_working_subagents_terminals_then_idle_and_caps() {
        let mut s = summary();
        s.agents = vec![
            agent(SessionAgentKind::Terminal, "Shell", false),
            agent(SessionAgentKind::Subagent, "Idle sub", false),
            agent(SessionAgentKind::Terminal, "Build", true),
            agent(SessionAgentKind::Subagent, "Sub", true),
            agent(SessionAgentKind::Main, "Opus 5.5", true),
        ];
        let v = derive_status(&s, &StatusInputs::default());
        let labels: Vec<&str> = v.visible.iter().map(|a| a.label.as_str()).collect();
        assert_eq!(labels, ["Opus 5.5", "Sub", "Build"]);
        assert_eq!(v.overflow, 2);
        assert_eq!(v.tooltip, "Opus 5.5 & 1 subagent are working \u{2022} 1 terminal running");
    }

    #[test]
    fn tooltip_copy_for_quiet_and_subagent_only_sessions() {
        let mut s = summary();
        assert_eq!(derive_status(&s, &StatusInputs::default()).tooltip, "Idle");
        s.agents = vec![agent(SessionAgentKind::Main, "Opus 5.5", false), agent(SessionAgentKind::Subagent, "Sub", true)];
        assert_eq!(derive_status(&s, &StatusInputs::default()).tooltip, "1 subagent is working");
        s.agents.push(agent(SessionAgentKind::Subagent, "Sub", true));
        s.scheduled_count = 1;
        assert_eq!(derive_status(&s, &StatusInputs::default()).tooltip, "2 subagents are working \u{2022} 1 message scheduled");
    }

    #[test]
    fn indicators_follow_priority_and_join_the_tooltip() {
        let mut s = summary();
        s.agents = vec![
            agent(SessionAgentKind::Main, "Opus 5.5", true),
            agent(SessionAgentKind::Subagent, "Subagent", true),
            agent(SessionAgentKind::Subagent, "Subagent", true),
        ];
        s.shared = true;
        s.scheduled_count = 2;
        s.has_error = true;
        let v = derive_status(&s, &StatusInputs { client_approvals: 1, unread: true, ..Default::default() });
        let kinds: Vec<IndicatorKind> = v.indicators.iter().map(|i| i.kind).collect();
        assert_eq!(
            kinds,
            [IndicatorKind::Approval, IndicatorKind::Error, IndicatorKind::Unread, IndicatorKind::Scheduled, IndicatorKind::Shared]
        );
        assert_eq!(
            v.tooltip,
            "Opus 5.5 & 2 subagents are working \u{2022} Needs your approval \u{2022} Last turn failed \u{2022} New replies \u{2022} 2 messages scheduled \u{2022} Shared with guests"
        );
    }

    #[test]
    fn falls_back_to_active_agents_without_an_agents_list() {
        let mut s = summary();
        s.active_turn = true;
        s.running_subagents = 1;
        let v = derive_status(
            &s,
            &StatusInputs { main_fallback: Some((Some("openai".into()), "GPT-5".into())), ..Default::default() },
        );
        assert_eq!(v.visible.len(), 2);
        assert_eq!(v.visible[0].provider.as_deref(), Some("openai"));
        assert!(v.visible[0].working);
        assert_eq!(v.tooltip, "GPT-5 & 1 subagent are working");
    }

    #[test]
    fn terminal_frames_crossfade_without_hard_cuts() {
        let weight = |fs: [(usize, f32); 2], i: usize| fs.iter().filter(|x| x.0 == i).map(|x| x.1).sum::<f32>();
        for state in [TerminalState::Idle, TerminalState::Running] {
            let mut prev: Option<[(usize, f32); 2]> = None;
            for k in 0..=2000 {
                let f = terminal_frames(state, k as f32 / 2000.0);
                assert!((f[0].1 + f[1].1 - 1.0).abs() < 1e-4, "opacities sum to 1");
                if let Some(p) = prev {
                    for i in 0..TERMINAL_RUNNING_FRAMES.len() {
                        assert!((weight(f, i) - weight(p, i)).abs() < 0.05, "{state:?} jumps at {k}");
                    }
                }
                prev = Some(f);
            }
        }
        assert_eq!(terminal_frames(TerminalState::Running, 0.0), [(0, 1.0), (1, 0.0)]);
    }

    #[test]
    fn a_row_is_quiet_only_when_nothing_is_working() {
        let mut s = summary();
        assert!(derive_status(&s, &StatusInputs::default()).quiet, "no agents at all");
        s.agents = vec![agent(SessionAgentKind::Main, "Opus 5.5", false), agent(SessionAgentKind::Terminal, "Shell", false)];
        assert!(derive_status(&s, &StatusInputs::default()).quiet, "idle agent and idle terminal");
        for working in [
            agent(SessionAgentKind::Main, "Opus 5.5", true),
            agent(SessionAgentKind::Subagent, "Sub", true),
            agent(SessionAgentKind::Terminal, "Build", true),
        ] {
            let mut s = summary();
            s.agents = vec![agent(SessionAgentKind::Main, "Idle", false), working];
            assert!(!derive_status(&s, &StatusInputs::default()).quiet);
        }
        // Work hidden behind `+N` still keeps the row active.
        let mut s = summary();
        s.agents = (0..4).map(|_| agent(SessionAgentKind::Subagent, "Idle sub", false)).collect();
        s.agents.push(agent(SessionAgentKind::Terminal, "Build", true));
        let v = derive_status(&s, &StatusInputs::default());
        assert_eq!(v.overflow, 2);
        assert!(!v.quiet);
        // Legacy summaries without an `agents` list.
        let mut s = summary();
        s.active_turn = true;
        assert!(!derive_status(&s, &StatusInputs::default()).quiet);
        s.active_turn = false;
        s.running_subagents = 1;
        assert!(!derive_status(&s, &StatusInputs::default()).quiet);
    }

    #[test]
    fn colour_returns_for_working_hovered_or_open_rows() {
        assert!(!shows_colour(true, false, false));
        assert!(shows_colour(true, true, false), "pointer over a quiet row");
        assert!(shows_colour(true, false, true), "the open session");
        assert!(shows_colour(false, false, false), "work in progress");
    }

    #[test]
    fn only_indicators_that_need_the_user_keep_colour() {
        assert!(IndicatorKind::Approval.keeps_colour(true), "approval needs an answer, seen or not");
        assert!(IndicatorKind::Error.keeps_colour(false));
        assert!(!IndicatorKind::Error.keeps_colour(true), "an error the user has seen rests");
        assert!(IndicatorKind::Unread.keeps_colour(false));
        assert!(!IndicatorKind::Scheduled.keeps_colour(false));
        assert!(!IndicatorKind::Shared.keeps_colour(false));
    }

    #[test]
    fn an_error_is_acknowledged_once_the_session_is_seen() {
        let mut s = summary();
        s.has_error = true;
        let error = |inputs: &StatusInputs| derive_status(&s, inputs).indicators.into_iter().find(|i| i.kind == IndicatorKind::Error).unwrap();
        assert!(!error(&StatusInputs::default()).acknowledged);
        assert!(error(&StatusInputs { seen: true, ..Default::default() }).acknowledged);

        let mut state = SessionStatusState::default();
        s.updated_at = "2026-01-01T00:00:10Z".into();
        assert!(!state.seen_since_update(&s), "never viewed");
        state.viewed.insert(s.id.clone(), parse_rfc3339("2026-01-01T00:00:05Z").unwrap());
        assert!(!state.seen_since_update(&s), "viewed before the failure");
        state.viewed.insert(s.id.clone(), parse_rfc3339("2026-01-01T00:00:10Z").unwrap());
        assert!(state.seen_since_update(&s));
        state.unread.insert(s.id.clone());
        assert!(!state.seen_since_update(&s), "a reply landed since");
    }

    #[test]
    fn greyscale_logos_keep_their_shape_and_lose_their_colour() {
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="4" height="8" fill="#ff2020"/><rect x="4" width="4" height="8" fill="#2040ff" fill-opacity="0.5"/></svg>"##;
        let colour = crate::svg_anim::rasterize_svg_at(svg, 8).unwrap();
        let grey = crate::svg_anim::rasterize_svg_at_grey(svg, 8).unwrap();
        let (c, g) = (colour.as_bytes(0).unwrap(), grey.as_bytes(0).unwrap());
        assert_eq!(c.len(), g.len());
        assert!(c.chunks(4).any(|p| p[0] != p[2]), "the source has colour");
        for (cp, gp) in c.chunks(4).zip(g.chunks(4)) {
            assert!(gp[0] == gp[1] && gp[1] == gp[2], "grey pixel {gp:?}");
            assert_eq!(cp[3], gp[3], "alpha untouched");
        }
    }

    #[test]
    fn a_settled_fade_starts_at_rest_in_either_state() {
        let d = Duration::from_millis(150);
        assert_eq!(Fade::settled(true, d, d).sample(), (1.0, false));
        assert_eq!(Fade::settled(false, d, d).sample(), (0.0, false));
        let mut f = Fade::settled(false, d, d);
        f.set(true);
        let (level, moving) = f.sample();
        assert!(moving && level < 1.0, "retargeting starts a fade");
    }

    #[test]
    fn unread_needs_a_newer_update_than_the_last_view() {
        let mut st = SessionStatusState::default();
        let mut s = summary();
        assert!(!st.is_unread(&s, false), "never viewed: not unread");
        st.viewed.insert(s.id.clone(), parse_rfc3339("2026-12-07T09:00:00Z").unwrap());
        assert!(st.is_unread(&s, false));
        assert!(!st.is_unread(&s, true), "the open session is never unread");
        s.updated_at = "2026-12-07T08:00:00Z".into();
        assert!(!st.is_unread(&s, false));
        st.unread.insert(s.id.clone());
        assert!(st.is_unread(&s, false));
    }
}
