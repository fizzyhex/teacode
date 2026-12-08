//! Context usage and compaction: the ring beside the send button (with its
//! hover card), `/compact`, `/clear`, and the transcript's compaction dividers.
//! Mirrors `packages/pwa/src/components/ContextRing.tsx` and `CompactionBreak.tsx`.

use std::collections::HashSet;

use super::*;
use crate::protocol::{AccessLevel, AuthorKind, CompactionInfo, ContextUsage};

/// How long the card stays after the pointer leaves the ring or the card.
const CARD_LINGER: Duration = Duration::from_millis(180);
const CARD_W: f32 = 288.0;
const RING_D: f32 = 22.0;

#[derive(Default)]
pub(super) struct ContextUiState {
    /// Last usage the daemon reported, by session.
    pub usage: HashMap<String, ContextUsage>,
    /// Sessions compacting now (session → when it started).
    pub compacting: HashMap<String, String>,
    /// Compaction dividers whose summary is open.
    pub expanded: HashSet<String>,
    pub ring_hovered: bool,
    pub card_hovered: bool,
    /// Clicked open: stays until clicked again or dismissed.
    pub pinned: bool,
    pub card_opened_at: Option<Instant>,
}

impl ContextUiState {
    fn card_open(&self) -> bool {
        self.pinned || self.ring_hovered || self.card_hovered
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RingTone {
    Low,
    Warn,
    High,
}

/// Quiet, then amber from 75% (sooner when the auto-compact mark is low), red
/// just short of the auto-compact mark (90% without one, where Orca's meter
/// turns red). Mirrors `ringTone` in packages/pwa/src/lib/context-usage.ts.
pub(super) fn context_ring_tone(used: u64, window: u64, auto_compact_at: Option<u64>) -> RingTone {
    let fill = if window > 0 { used as f64 / window as f64 } else { 0.0 };
    let red_at = match auto_compact_at {
        Some(at) if at > 0 && window > 0 => (at as f64 / window as f64 * 0.97).min(0.9),
        _ => 0.9,
    };
    let warn_at = (red_at - 0.08).min(0.75);
    if fill >= red_at {
        RingTone::High
    } else if fill >= warn_at {
        RingTone::Warn
    } else {
        RingTone::Low
    }
}

/// 38_400 → "38k"; 1_250_000 → "1.3M"; 950 → "950".
pub(super) fn format_tokens(n: u64) -> String {
    let short = |v: f64, digits: usize, unit: &str| {
        // Halves round up, as the PWA's toFixed does (format! rounds 1.25 to 1.2).
        let p = 10f64.powi(digits as i32);
        let v = (v * p).round() / p;
        let s = format!("{v:.digits$}");
        let s = s.strip_suffix(".0").unwrap_or(&s).to_string();
        format!("{s}{unit}")
    };
    if n >= 1_000_000 {
        short(n as f64 / 1e6, if n >= 10_000_000 { 0 } else { 1 }, "M")
    } else if n >= 1_000 {
        short(n as f64 / 1e3, if n >= 10_000 { 0 } else { 1 }, "k")
    } else {
        n.to_string()
    }
}

/// Whether a divider is a `/clear` (nothing to expand) rather than a compaction.
pub(super) fn is_clear(c: &CompactionInfo) -> bool {
    c.kind.as_deref() == Some("clear")
}

/// "Compacted · 142 messages · 38k → 4k tokens" (what the agent didn't report is left out);
/// "Context cleared · 14:05" for a `/clear`.
pub(super) fn compaction_label(c: &CompactionInfo) -> String {
    if is_clear(c) {
        let at = clock_utc(&c.timestamp);
        return if at.is_empty() { "Context cleared".to_string() } else { format!("Context cleared · {at}") };
    }
    let mut parts = vec![match (&c.agent, c.source.as_str()) {
        (Some(agent), "vendor") => format!("{agent} compacted"),
        _ => "Compacted".to_string(),
    }];
    if c.compacted_count > 0 {
        parts.push(format!("{} message{}", c.compacted_count, if c.compacted_count == 1 { "" } else { "s" }));
    }
    match (c.tokens_before, c.tokens_after) {
        (Some(b), Some(a)) if b > 0 && a > 0 => parts.push(format!("{} → {} tokens", format_tokens(b), format_tokens(a))),
        (Some(b), _) if b > 0 => parts.push(format!("from {} tokens", format_tokens(b))),
        _ => {}
    }
    parts.join(" · ")
}

/// `/clear` → Some(false); `/clear keep` or `/clear --keep` → Some(true) (keep
/// the transcript); anything else → None. Mirrors `parseClearCommand` in the PWA.
pub(super) fn parse_clear_command(text: &str) -> Option<bool> {
    let rest = text.trim().strip_prefix("/clear")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    match rest.trim() {
        "" => Some(false),
        arg if clear_keep_arg(arg) => Some(true),
        _ => None,
    }
}

/// The words after `/clear` picked from the menu: `keep` / `--keep` keep the transcript.
pub(super) fn clear_keep_arg(rest: &str) -> bool {
    matches!(rest.trim().to_ascii_lowercase().as_str(), "keep" | "--keep")
}

/// A `/clear` the toast can still take back (`context.restore`).
#[derive(Debug, Clone, PartialEq)]
pub(super) struct ClearUndo {
    pub session_id: String,
    pub subagent_id: Option<String>,
    pub clear_id: String,
}

/// `/compact` → Some(""), `/compact focus on X` → Some("focus on X"), anything else → None.
pub(super) fn parse_compact_command(text: &str) -> Option<String> {
    let t = text.trim_start();
    let rest = t.strip_prefix("/compact")?;
    if !rest.is_empty() && !rest.starts_with(char::is_whitespace) {
        return None;
    }
    Some(rest.trim().to_string())
}

fn category_color(key: &str) -> Rgba {
    match key {
        "tools" => colors::ACCENT_BLUE(),
        "skills" => colors::ACCENT_PURPLE(),
        "summary" => colors::ACCENT_LEAF(),
        "user" => colors::ACCENT_GREEN(),
        "assistant" => gpui::rgb(0x93c5fd),
        "thinking" => gpui::rgb(0xf0abfc),
        "toolResults" => colors::ACCENT_AMBER(),
        "attachments" => gpui::rgb(0xfda4af),
        _ => colors::TEXT_SECONDARY(),
    }
}

/// A ring `fill` (0–1) of the way round, from twelve o'clock, as short segments.
fn ring_path(c: Point<Pixels>, r: f32, from: f32, to: f32, width: f32) -> Option<gpui::Path> {
    if to - from <= 0.001 {
        return None;
    }
    let steps = ((to - from) * 64.0).ceil().max(2.0) as usize;
    let mut pb = gpui::PathBuilder::stroke(px(width));
    for i in 0..=steps {
        let t = from + (to - from) * i as f32 / steps as f32;
        let a = t * std::f32::consts::TAU - std::f32::consts::FRAC_PI_2;
        let p = point(c.x + px(r * a.cos()), c.y + px(r * a.sin()));
        if i == 0 {
            pb.move_to(p);
        } else {
            pb.line_to(p);
        }
    }
    pb.build().ok()
}

impl TeaCodeApp {
    pub(super) fn can_drive_principal(&self) -> bool {
        let Some(p) = &self.principal else { return true };
        p.kind == AuthorKind::Owner || matches!(p.level, Some(AccessLevel::Drive))
    }

    pub(super) fn request_context_usage(&self, session_id: &str) {
        self.client.call(format!("context.usage:{session_id}"), "context.usage", json!({ "sessionId": session_id }));
    }

    pub(super) fn handle_context_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        if let Some(session_id) = tag.strip_prefix("context.usage:") {
            if let Ok(Some(usage)) = result.map(|v| serde_json::from_value::<Option<ContextUsage>>(v).ok().flatten()) {
                self.context_ui.usage.insert(session_id.to_string(), usage);
                cx.notify();
            }
        } else if let Some(target) = tag.strip_prefix("context.clear:") {
            match result {
                Ok(v) => {
                    let boundary = v.get("compaction").and_then(|c| c.get("id")).and_then(|id| id.as_str()).map(str::to_string);
                    let archive = v.get("archiveId").and_then(|id| id.as_str()).map(str::to_string);
                    let label = if archive.is_some() { "Conversation cleared" } else { "Context cleared" };
                    match archive.or(boundary) {
                        Some(clear_id) => {
                            let (session_id, subagent_id) = match target.split_once('#') {
                                Some((s, sub)) => (s.to_string(), Some(sub.to_string())),
                                None => (target.to_string(), None),
                            };
                            let undo = ClearUndo { session_id, subagent_id, clear_id };
                            self.toast_with_undo(label, undo, cx);
                        }
                        None => {
                            let note = v.get("note").and_then(|n| n.as_str()).unwrap_or("Nothing to clear.").to_string();
                            self.toast(note, false, cx);
                        }
                    }
                }
                Err(err) => self.toast(err, true, cx),
            }
        } else if tag.starts_with("context.restore:") {
            if let Err(err) = result {
                self.toast(err, true, cx);
            }
        } else if let Some(session_id) = tag.strip_prefix("compaction.run:") {
            if let Err(err) = result {
                if self.context_ui.compacting.remove(session_id).is_some() {
                    self.details_rev += 1;
                }
                self.toast(err, true, cx);
            }
        }
    }

    pub(super) fn on_compaction_started(&mut self, session_id: String, started_at: Option<String>, cx: &mut Context<Self>) {
        self.context_ui.compacting.insert(session_id, started_at.unwrap_or_else(now_rfc3339));
        self.details_rev += 1;
        cx.notify();
    }

    pub(super) fn on_compaction_finished(
        &mut self,
        session_id: String,
        compaction: Option<CompactionInfo>,
        note: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.context_ui.compacting.remove(&session_id);
        if let Some(c) = compaction {
            if let Some(detail) = details_mut!(self).get_mut(&session_id) {
                if let Some(existing) = detail.compactions.iter_mut().find(|x| x.id == c.id) {
                    *existing = c;
                } else {
                    detail.compactions.push(c);
                }
            }
        } else {
            self.details_rev += 1;
        }
        if let Some(note) = note.filter(|_| self.is_active(&session_id)) {
            self.toast(note, false, cx);
        }
        cx.notify();
    }

    /// `context.cleared`: the divider goes into the main transcript, or the subagent's.
    pub(super) fn on_context_cleared(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        compaction: CompactionInfo,
        cx: &mut Context<Self>,
    ) {
        if let Some(detail) = details_mut!(self).get_mut(&session_id) {
            let list = match &subagent_id {
                Some(sub) => detail.subagents.iter_mut().find(|s| &s.id == sub).map(|s| &mut s.compactions),
                None => Some(&mut detail.compactions),
            };
            if let Some(list) = list {
                if let Some(existing) = list.iter_mut().find(|x| x.id == compaction.id) {
                    *existing = compaction;
                } else {
                    list.push(compaction);
                }
            }
        }
        cx.notify();
    }

    /// `context.restored`: a `/clear` was undone.
    pub(super) fn on_context_restored(
        &mut self,
        session_id: String,
        subagent_id: Option<String>,
        clear_id: String,
        cx: &mut Context<Self>,
    ) {
        if let Some(detail) = details_mut!(self).get_mut(&session_id) {
            match &subagent_id {
                Some(sub) => {
                    if let Some(s) = detail.subagents.iter_mut().find(|s| &s.id == sub) {
                        s.compactions.retain(|c| c.id != clear_id);
                    }
                }
                None => detail.compactions.retain(|c| c.id != clear_id),
            }
        }
        cx.notify();
    }

    /// `session.cleared`: a default `/clear` started the conversation over (or
    /// its Undo brought it back): reload the session so the old timeline goes.
    pub(super) fn on_session_cleared(&mut self, session_id: String, subagent_id: Option<String>, cx: &mut Context<Self>) {
        if self.active_session_id.as_deref() == Some(session_id.as_str()) {
            // A main-conversation clear closes its subagent tabs.
            if subagent_id.is_none() && self.active_subagent_id().is_some() {
                self.focus_tab_by_id(&format!("{session_id}:chat"), cx);
            }
            self.client.call("session.get", "session.get", json!({ "id": session_id }));
            self.request_context_usage(&session_id);
        }
        cx.notify();
    }

    /// `/clear [keep]` on the active tab (a subagent's, else the main
    /// conversation). Default: the conversation starts over and its transcript
    /// goes (archived by the daemon); `keep`: only the model's context is cut.
    pub(super) fn run_clear(&mut self, keep: bool, cx: &mut Context<Self>) {
        let Some(session_id) = self.active_session_id.clone() else { return };
        let subagent_id = self.active_subagent_id().map(str::to_string);
        let mut params = json!({ "sessionId": session_id });
        if keep {
            params["keep"] = json!(true);
        }
        let tag = match &subagent_id {
            Some(sub) => {
                params["subagentId"] = json!(sub);
                format!("context.clear:{session_id}#{sub}")
            }
            None => format!("context.clear:{session_id}"),
        };
        self.client.call(tag, "context.clear", params);
        cx.notify();
    }

    /// The toast's Undo: take the `/clear` back while nothing has followed it.
    pub(super) fn undo_clear(&mut self, toast_id: u64, undo: ClearUndo, cx: &mut Context<Self>) {
        self.toasts.retain(|t| t.id != toast_id);
        let mut params = json!({ "sessionId": undo.session_id, "clearId": undo.clear_id });
        if let Some(sub) = &undo.subagent_id {
            params["subagentId"] = json!(sub);
        }
        self.client.call(format!("context.restore:{}", undo.session_id), "context.restore", params);
        cx.notify();
    }

    pub(super) fn on_context_updated(&mut self, session_id: String, usage: ContextUsage, cx: &mut Context<Self>) {
        self.context_ui.usage.insert(session_id, usage);
        cx.notify();
    }

    /// `/compact [instructions]`, or the card's Compact now.
    pub(super) fn run_compaction(&mut self, instructions: String, cx: &mut Context<Self>) {
        let Some(session_id) = self.active_session_id.clone() else { return };
        let mut params = json!({ "sessionId": session_id });
        if !instructions.trim().is_empty() {
            params["instructions"] = json!(instructions.trim());
        }
        self.client.call(format!("compaction.run:{session_id}"), "compaction.run", params);
        cx.notify();
    }

    pub(super) fn toggle_compaction_summary(&mut self, id: &str, cx: &mut Context<Self>) {
        if !self.context_ui.expanded.remove(id) {
            self.context_ui.expanded.insert(id.to_string());
        }
        self.details_rev += 1;
        cx.notify();
    }

    fn set_ring_hover(&mut self, ring: Option<bool>, card: Option<bool>, cx: &mut Context<Self>) {
        let was_open = self.context_ui.card_open();
        if let Some(v) = ring {
            self.context_ui.ring_hovered = v;
        }
        if let Some(v) = card {
            self.context_ui.card_hovered = v;
        }
        if self.context_ui.ring_hovered || self.context_ui.card_hovered {
            if !was_open {
                self.context_ui.card_opened_at = Some(Instant::now());
            }
            cx.notify();
            return;
        }
        // Moving from the ring to the card crosses a gap: close only if the
        // pointer hasn't arrived anywhere by then.
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(CARD_LINGER).await;
            let _ = this.update(cx, |app, cx| {
                if !app.context_ui.ring_hovered && !app.context_ui.card_hovered {
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn active_context_usage(&self) -> Option<&ContextUsage> {
        let id = self.active_session_id.as_deref()?;
        self.context_ui.usage.get(id).filter(|u| u.context_window > 0)
    }

    /// The ring beside the send button; nothing until the daemon has reported usage.
    pub(super) fn render_context_ring(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let usage = self.active_context_usage()?;
        let fill = (usage.used_tokens as f32 / usage.context_window as f32).clamp(0.0, 1.0);
        let tone = context_ring_tone(usage.used_tokens, usage.context_window, usage.auto_compact_at);
        let color = match tone {
            RingTone::Low => colors::TEXT_SECONDARY(),
            RingTone::Warn => colors::ACCENT_AMBER(),
            RingTone::High => colors::ACCENT_RED(),
        };
        let arc = color;
        // Red breathes (unless motion is reduced) so it's seen.
        let pulse = tone == RingTone::High && !crate::theme::reduce_motion();
        let track = tint(gpui::rgb(0xffffff), 0.14);
        let center_fill = tint(gpui::rgb(0xffffff), 0.03);
        let open = self.context_ui.card_open();
        Some(
            div()
                .id("context-ring")
                .flex_shrink_0()
                .size(px(scale::CONTROL))
                .rounded(px(scale::RADIUS))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .when(open, |d| d.bg(colors::BG_HOVER()))
                .hover(|s| s.bg(colors::BG_HOVER()))
                .on_hover(cx.listener(|this, over: &bool, _w, cx| this.set_ring_hover(Some(*over), None, cx)))
                .on_click(cx.listener(|this, _ev, _w, cx| {
                    this.context_ui.pinned = !this.context_ui.pinned;
                    if this.context_ui.pinned {
                        this.context_ui.card_opened_at.get_or_insert_with(Instant::now);
                    }
                    cx.notify();
                }))
                .child({
                    let ring = canvas(
                        |_, _, _| {},
                        move |b, _, window, _| {
                            let c = b.center();
                            let r = RING_D / 2.0 - 1.4;
                            let inner_r = r - 1.5;
                            window.paint_quad(gpui::PaintQuad {
                                bounds: gpui::Bounds::new(
                                    point(c.x - px(inner_r), c.y - px(inner_r)),
                                    gpui::size(px(inner_r * 2.0), px(inner_r * 2.0)),
                                ),
                                corner_radii: px(inner_r).into(),
                                background: center_fill.into(),
                                border_widths: Default::default(),
                                border_color: gpui::transparent_black(),
                                border_style: Default::default(),
                            });
                            if let Some(p) = ring_path(c, r, 0.0, 1.0, 2.0) {
                                window.paint_path(p, track);
                            }
                            if let Some(p) = ring_path(c, r, 0.0, fill.max(0.02), 2.0) {
                                window.paint_path(p, arc);
                            }
                        },
                    )
                    .size(px(RING_D));
                    let wrap = div().relative().size(px(RING_D)).child(ring);
                    if pulse {
                        wrap.with_animation(
                            "context-ring-pulse",
                            Animation::new(Duration::from_millis(2400)).repeat().with_easing(pulsating_between(0.6, 1.0)),
                            |d, t| d.opacity(t),
                        )
                        .into_any_element()
                    } else {
                        wrap.into_any_element()
                    }
                })
                .into_any_element(),
        )
    }

    /// The breakdown card above the ring (hover, or click to keep it open).
    pub(super) fn render_context_card(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.context_ui.card_open() {
            return None;
        }
        let usage = self.active_context_usage()?.clone();
        let bounds = self.composer_bounds.get()?;
        let presence = popover_open_presence(self.context_ui.card_opened_at.unwrap_or_else(Instant::now), &self.motion_live);
        let total = usage.context_window.max(1);
        let free = total.saturating_sub(usage.used_tokens);
        let share = |n: u64| {
            let p = n as f64 / total as f64 * 100.0;
            if p >= 10.0 {
                format!("{p:.0}%")
            } else if p >= 0.1 {
                format!("{p:.1}%")
            } else {
                "<0.1%".to_string()
            }
        };
        let pct = (usage.used_tokens as f64 / total as f64 * 100.0).round() as u64;
        let tone = context_ring_tone(usage.used_tokens, usage.context_window, usage.auto_compact_at);
        let pct_accent = match tone {
            RingTone::Low => colors::TEXT_SECONDARY(),
            RingTone::Warn => colors::ACCENT_AMBER(),
            RingTone::High => colors::ACCENT_RED(),
        };
        let compacting = self.active_session_id.as_ref().is_some_and(|id| self.context_ui.compacting.contains_key(id));

        let bar_w = CARD_W - 24.0;
        let mut x = 0.0f32;
        let mut segs: Vec<AnyElement> = Vec::new();
        for c in &usage.categories {
            let w = (c.tokens as f32 / total as f32 * bar_w).min(bar_w - x).max(0.0);
            if w <= 0.0 {
                continue;
            }
            segs.push(div().absolute().left(px(x)).top_0().h_full().w(px(w.max(1.0))).bg(category_color(&c.key)).into_any_element());
            x += w;
        }
        let mark = usage.auto_compact_at.map(|at| {
            let mx = (at as f32 / total as f32 * bar_w).clamp(1.0, bar_w - 1.0);
            div()
                .absolute()
                .left(px(mx - 1.0))
                .top(px(-3.0))
                .w(px(2.0))
                .h(px(12.0))
                .rounded(px(1.0))
                .bg(tint(colors::TEXT_PRIMARY(), 0.7))
        });

        let row = |dot: Rgba, label: String, tokens: u64, muted: bool, free_dot: bool| {
            div()
                .w_full()
                .flex()
                .items_center()
                .gap(px(8.0))
                .text_size(px(12.0))
                .text_color(if muted { colors::TEXT_MUTED() } else { colors::TEXT_SECONDARY() })
                .child(
                    div()
                        .flex_shrink_0()
                        .size(px(8.0))
                        .rounded(px(2.0))
                        .bg(dot)
                        .when(free_dot, |d| d.border_1().border_color(colors::BORDER_STRONG())),
                )
                .child(div().flex_1().min_w_0().truncate().child(label))
                .child(
                    div()
                        .flex_shrink_0()
                        .font_family(MONO_FONT)
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_PRIMARY())
                        .child(format_tokens(tokens)),
                )
                .child(
                    div()
                        .flex_shrink_0()
                        .w(px(40.0))
                        .flex()
                        .justify_end()
                        .font_family(MONO_FONT)
                        .text_size(px(11.0))
                        .text_color(colors::TEXT_MUTED())
                        .child(share(tokens)),
                )
        };

        let mut rows: Vec<AnyElement> = Vec::new();
        for c in &usage.categories {
            rows.push(row(category_color(&c.key), c.label.clone(), c.tokens, false, false).into_any_element());
            if c.key == "toolResults" {
                let tools: Vec<_> = usage.top_tools.iter().filter(|t| t.tokens > 0).take(3).collect();
                if !tools.is_empty() {
                    rows.push(
                        div()
                            .pl(px(16.0))
                            .flex()
                            .flex_wrap()
                            .gap_x(px(10.0))
                            .gap_y(px(2.0))
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_MUTED())
                            .children(tools.into_iter().map(|t| {
                                div()
                                    .flex()
                                    .gap(px(4.0))
                                    .child(div().font_family(MONO_FONT).text_color(colors::TEXT_SECONDARY()).child(t.name.clone()))
                                    .child(format_tokens(t.tokens))
                            }))
                            .into_any_element(),
                    );
                }
            }
        }
        rows.push(row(colors::BG_ACTIVE(), "Free".into(), free, true, true).into_any_element());

        let note = format!(
            "{}{}",
            match (usage.auto_compact_at, usage.vendor) {
                (Some(at), true) => format!("{} compacts at {}", usage.agent.clone().unwrap_or_else(|| "The agent".into()), format_tokens(at)),
                (Some(at), false) => format!("Compacts at {}", format_tokens(at)),
                (None, _) => "No auto-compact".into(),
            },
            if usage.approximate {
                " · approximate"
            } else if usage.source == "estimate" {
                " · estimated"
            } else {
                ""
            }
        );
        let can_drive = self.can_drive_principal();

        let card = div()
            .id("context-card")
            .relative()
            .top(px((1.0 - presence) * 6.0))
            .opacity(presence)
            .occlude()
            .w(px(CARD_W))
            .rounded(px(scale::RADIUS_FLOAT))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .shadow(popover_shadow(presence))
            .p(px(12.0))
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(rim_light(0.09))
            .on_hover(cx.listener(|this, over: &bool, _w, cx| this.set_ring_hover(None, Some(*over), cx)))
            .on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                if this.context_ui.pinned && !this.context_ui.ring_hovered {
                    this.context_ui.pinned = false;
                    cx.notify();
                }
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(div().text_size(px(12.5)).font_weight(FontWeight::SEMIBOLD).text_color(colors::TEXT_PRIMARY()).child("Context"))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .font_family(MONO_FONT)
                                    .text_size(px(11.0))
                                    .text_color(colors::TEXT_SECONDARY())
                                    .child(format!("{} / {}", format_tokens(usage.used_tokens), format_tokens(total))),
                            )
                            .child(
                                div()
                                    .px(px(6.0))
                                    .py(px(1.0))
                                    .rounded_full()
                                    .bg(if tone == RingTone::Low { colors::BG_ACTIVE() } else { tint(pct_accent, 0.14) })
                                    .border_1()
                                    .border_color(if tone == RingTone::Low { colors::BORDER_SUBTLE() } else { tint(pct_accent, 0.32) })
                                    .font_family(MONO_FONT)
                                    .text_size(px(10.5))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(pct_accent)
                                    .child(format!("{pct}%")),
                            ),
                    ),
            )
            .child(
                div()
                    .relative()
                    .w(px(bar_w))
                    .h(px(7.0))
                    .rounded_full()
                    .bg(colors::BG_VOID())
                    .border_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .child(div().absolute().inset(px(1.0)).rounded_full().overflow_hidden().children(segs))
                    .children(mark),
            )
            .child(div().flex().flex_col().gap(px(4.0)).children(rows))
            .child(
                div()
                    .pt(px(10.0))
                    .border_t_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(div().min_w_0().truncate().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(note))
                    .when(can_drive, |d| {
                        d.child(
                            div()
                                .id("context-compact-now")
                                .flex_shrink_0()
                                .h(px(scale::CONTROL_SM))
                                .px(px(10.0))
                                .flex()
                                .items_center()
                                .rounded(px(scale::RADIUS))
                                .border_1()
                                .border_color(colors::BORDER_STRONG())
                                .bg(colors::BG_ELEVATED())
                                .text_size(px(12.0))
                                .text_color(if compacting { colors::TEXT_MUTED() } else { colors::TEXT_PRIMARY() })
                                .when(!compacting, |d| {
                                    d.cursor_pointer()
                                        .hover(|s| s.border_color(colors::ACCENT_LEAF()).text_color(colors::ACCENT_LEAF()))
                                        .on_click(cx.listener(|this, _ev, _w, cx| {
                                            this.context_ui.pinned = false;
                                            this.run_compaction(String::new(), cx);
                                        }))
                                })
                                .child(if compacting { "Compacting…" } else { "Compact now" }),
                        )
                    }),
            );

        Some(
            deferred(
                anchored()
                    .position(point(bounds.right() - px(8.0), self.above_composer(bounds.top())))
                    .anchor(Corner::BottomRight)
                    .snap_to_window_with_margin(px(8.))
                    .child(card),
            )
            .with_priority(2)
            .into_any_element(),
        )
    }

    /// The transcript's divider where the context was compacted.
    pub(super) fn render_compaction_break(&self, c: &CompactionInfo, expanded: bool, cx: &mut Context<Self>) -> AnyElement {
        let has_summary = !c.summary.trim().is_empty();
        let id = c.id.clone();
        let session_id = self.active_session_id.clone().unwrap_or_default();
        let fade = |to_right: bool| {
            let (a, b) = if to_right { (0.0, 0.85) } else { (0.85, 0.0) };
            div().flex_1().h(px(1.0)).bg(gpui::linear_gradient(
                90.,
                gpui::linear_color_stop(tint(colors::BORDER_STRONG(), a), 0.),
                gpui::linear_color_stop(tint(colors::BORDER_STRONG(), b), 1.),
            ))
        };
        let pill = div()
            .flex_shrink_0()
            .h(px(24.0))
            .px(px(10.0))
            .rounded_full()
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(if expanded { colors::BORDER_STRONG() } else { colors::BORDER_SUBTLE() })
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_size(px(11.5))
            .text_color(if expanded { colors::TEXT_SECONDARY() } else { colors::TEXT_MUTED() })
            .when(has_summary, |d| {
                d.hover(|s| s.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()).text_color(colors::TEXT_PRIMARY()))
            })
            .child(icon(
                if is_clear(c) { Icon::Eraser } else { Icon::ArrowsInSimple },
                scale::ICON_SM,
                if expanded { colors::ACCENT_LEAF() } else { colors::TEXT_MUTED() },
            ))
            .child(compaction_label(c))
            .when(has_summary, |d| {
                d.child(icon(if expanded { Icon::CaretUp } else { Icon::CaretDown }, 10.5, colors::TEXT_MUTED()))
            });
        let rule = div()
            .id(SharedString::from(format!("compaction-{}", c.id)))
            .w_full()
            .py(px(6.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .child(fade(true))
            .child(pill)
            .child(fade(false))
            .when(has_summary, |d| {
                d.cursor_pointer()
                    .on_click(cx.listener(move |this, _ev, _w, cx| this.toggle_compaction_summary(&id, cx)))
            })
            .when_some(c.instructions.clone(), |d, ins| d.tooltip(tooltip(format!("Instructions: {ins}"), None)));
        div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(6.0))
            .child(rule)
            .when(expanded && has_summary, |d| {
                d.child(
                    div()
                        .relative()
                        .overflow_hidden()
                        .w_full()
                        .px(px(16.0))
                        .py(px(12.0))
                        .rounded(px(scale::RADIUS_FLOAT))
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .bg(colors::BG_SURFACE())
                        .child(rim_light(0.06))
                        .child(self.render_markdown_blocks(&format!("compaction:{}", c.id), GROUP_CHAT, &session_id, "", &c.summary, false, cx)),
                )
            })
            .into_any_element()
    }

    /// Where a running compaction will land.
    pub(super) fn render_compacting_break(&self) -> AnyElement {
        let leaf = colors::ACCENT_LEAF();
        let fade = |to_right: bool| {
            let (a, b) = if to_right { (0.0, 0.35) } else { (0.35, 0.0) };
            div().flex_1().h(px(1.0)).bg(gpui::linear_gradient(
                90.,
                gpui::linear_color_stop(tint(leaf, a), 0.),
                gpui::linear_color_stop(tint(leaf, b), 1.),
            ))
        };
        div()
            .w_full()
            .py(px(6.0))
            .flex()
            .items_center()
            .gap(px(10.0))
            .child(fade(true))
            .child(
                div()
                    .flex_shrink_0()
                    .h(px(24.0))
                    .px(px(11.0))
                    .rounded_full()
                    .bg(tint(leaf, 0.07))
                    .border_1()
                    .border_color(tint(leaf, 0.28))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .text_size(px(11.5))
                    .child(icon(Icon::ArrowsInSimple, scale::ICON_SM, leaf))
                    .child(shimmer_text("compacting-label", "Compacting context…", colors::TEXT_SECONDARY())),
            )
            .child(fade(false))
            .into_any_element()
    }
}

fn now_rfc3339() -> String {
    now_iso_utc()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ring_turns_amber_then_red_near_the_auto_compact_mark() {
        let at = |used| context_ring_tone(used, 200_000, Some(167_000));
        assert_eq!(at(40_000), RingTone::Low);
        assert_eq!(at(140_000), RingTone::Low);
        assert_eq!(at(152_000), RingTone::Warn);
        assert_eq!(at(163_000), RingTone::High);
        assert_eq!(context_ring_tone(190_000, 200_000, None), RingTone::High);
        assert_eq!(context_ring_tone(170_000, 200_000, None), RingTone::Warn);
        // A low mark (a capped 1M window) warns sooner.
        assert_eq!(context_ring_tone(340_000, 1_000_000, Some(400_000)), RingTone::Warn);
        assert_eq!(context_ring_tone(390_000, 1_000_000, Some(400_000)), RingTone::High);
    }

    #[test]
    fn clear_command_and_divider() {
        assert_eq!(parse_clear_command("/clear"), Some(false));
        assert_eq!(parse_clear_command("  /clear "), Some(false));
        assert_eq!(parse_clear_command("/clear keep"), Some(true));
        assert_eq!(parse_clear_command("/clear --keep"), Some(true));
        assert_eq!(parse_clear_command("/clear the cache"), None);
        assert_eq!(parse_clear_command("/clearing"), None);
        assert!(clear_keep_arg(" keep "));
        assert!(!clear_keep_arg(""));
        let c = CompactionInfo {
            id: "c".into(),
            timestamp: "2026-01-01T14:05:00Z".into(),
            kind: Some("clear".into()),
            trigger: "manual".into(),
            source: "teacode".into(),
            agent: None,
            compacted_count: 12,
            tokens_before: Some(38_000),
            tokens_after: None,
            summary: String::new(),
            instructions: None,
        };
        assert!(is_clear(&c));
        assert_eq!(compaction_label(&c), "Context cleared · 14:05");
    }

    #[test]
    fn compact_command_takes_trailing_instructions() {
        assert_eq!(parse_compact_command("/compact").as_deref(), Some(""));
        assert_eq!(parse_compact_command(" /compact focus on the API design ").as_deref(), Some("focus on the API design"));
        assert_eq!(parse_compact_command("/compacting"), None);
        assert_eq!(parse_compact_command("please /compact"), None);
    }

    #[test]
    fn divider_label_says_what_was_folded() {
        let c = CompactionInfo {
            id: "c".into(),
            timestamp: "2026-01-01T00:00:00Z".into(),
            kind: None,
            trigger: "manual".into(),
            source: "teacode".into(),
            agent: None,
            compacted_count: 142,
            tokens_before: Some(38_000),
            tokens_after: Some(4_000),
            summary: String::new(),
            instructions: None,
        };
        assert_eq!(compaction_label(&c), "Compacted · 142 messages · 38k → 4k tokens");
        let vendor = CompactionInfo { source: "vendor".into(), agent: Some("Claude Code".into()), compacted_count: 0, tokens_after: None, ..c };
        assert_eq!(compaction_label(&vendor), "Claude Code compacted · from 38k tokens");
        assert_eq!(format_tokens(950), "950");
        assert_eq!(format_tokens(4_200), "4.2k");
        assert_eq!(format_tokens(1_250_000), "1.3M");
    }
}
