//! Tips: decisions left for the owner, from teacode's own detectors (a local
//! model server nothing starts at sign-in) or an agent's `tc tip`, drawn
//! inline in the transcript and lighter than a message: no frame or fill, a
//! small sparkle, the title, one line of why, the exact command in quiet mono,
//! then the action, "Not now" and "Don't show again".
//!
//! Placement: an agent's tip sits where the agent left it (by time, like an
//! ask). teacode's own, at most one, comes last in an idle session on this
//! device, in the bottom pad under the latest message's docked bar; while a
//! turn runs it steps aside, so it never moves as a reply streams in. It also
//! waits while the session has an agent tip still open (protocol `device_tip`),
//! so at most one decision shows. Running, the actions give way to "Running…"; a failure says why
//! and offers Try again. Done, a tip settles to one line: an agent's stays as a
//! trace of what was decided, teacode's own fades (the daemon drops it a
//! moment later). Dismissed, it leaves nothing. Tips are overlaid from the
//! daemon's tips.json: never in the session log or a model's context. The
//! PWA's TipNote.tsx is the same item.

use super::*;
use crate::protocol::{device_tip, session_tips, TipInfo, TipState};

#[derive(Default)]
pub(super) struct TipsUi {
    /// Every tip the daemon lists (open, running, just run, an agent's that succeeded).
    pub tips: Vec<TipInfo>,
}

/// How long teacode's own tip shows "done" before it has faded (the daemon drops it then).
const FLEETING_MS: u64 = 6_000;

impl TeaCodeApp {
    /// After connecting (owner only: tips run commands on this machine).
    pub(super) fn refresh_tips(&mut self) {
        if self.is_owner() {
            self.client.call("tips.list", "tips.list", json!({}));
        }
    }

    pub(super) fn apply_tips(&mut self, tips: Vec<TipInfo>, cx: &mut Context<Self>) {
        self.tips_ui.tips = tips;
        // Tips are rows of the conversation: rebuild them.
        self.details_rev += 1;
        cx.notify();
    }

    pub(super) fn handle_tips_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        match (tag, result) {
            ("tips.list", Ok(val)) => {
                if let Ok(tips) = serde_json::from_value::<Vec<TipInfo>>(val) {
                    self.apply_tips(tips, cx);
                }
            }
            // Older daemons have no tips.
            ("tips.list", Err(_)) => {}
            ("tip.accept", Ok(val)) => {
                if let Ok(tip) = serde_json::from_value::<TipInfo>(val) {
                    if let Some(t) = self.tips_ui.tips.iter_mut().find(|t| t.id == tip.id) {
                        *t = tip;
                    }
                    self.details_rev += 1;
                    cx.notify();
                }
            }
            (_, Err(err)) => {
                self.toast(err, true, cx);
                self.refresh_tips();
            }
            _ => {}
        }
    }

    /// The agent tips in the conversation drawn now (owner only).
    pub(super) fn transcript_tips(&self) -> Vec<TipInfo> {
        if !self.is_owner() {
            return Vec::new();
        }
        session_tips(&self.tips_ui.tips, self.active_session_id.as_deref(), self.active_subagent_id())
            .into_iter()
            .cloned()
            .collect()
    }

    /// teacode's own tip for this device, if one shows (owner only).
    pub(super) fn shown_device_tip(&self) -> Option<TipInfo> {
        if !self.is_owner() {
            return None;
        }
        device_tip(&self.tips_ui.tips, self.active_session_id.as_deref()).cloned()
    }

    fn accept_tip(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some(t) = self.tips_ui.tips.iter_mut().find(|t| t.id == id) {
            t.state = TipState::Running;
            t.result = None;
        }
        self.client.call("tip.accept", "tip.accept", json!({ "tipId": id }));
        self.details_rev += 1;
        cx.notify();
    }

    /// "Not now", or "Don't show again" with `forever`. Also closes a run's tip.
    fn dismiss_tip(&mut self, id: &str, forever: bool, cx: &mut Context<Self>) {
        self.tips_ui.tips.retain(|t| t.id != id);
        self.client.call("tip.dismiss", "tip.dismiss", json!({ "tipId": id, "forever": forever }));
        self.details_rev += 1;
        cx.notify();
    }

    pub(super) fn render_tip_note(&self, tip: &TipInfo, cx: &mut Context<Self>) -> AnyElement {
        let id = tip.id.clone();
        let leaf = colors::ACCENT_LEAF();
        let muted = colors::TEXT_MUTED();

        if tip.state == TipState::Done {
            let last = tip
                .result
                .as_ref()
                .and_then(|r| r.output.lines().map(str::trim).filter(|l| !l.is_empty()).last().map(str::to_string));
            let line = div()
                .id(SharedString::from(format!("tip-{id}")))
                .w_full()
                .min_w_0()
                .px(px(2.))
                .flex()
                .items_center()
                .gap(px(8.))
                .text_size(px(12.))
                .text_color(muted)
                .child(icon(Icon::Check, scale::ICON_SM, tint(colors::ACCENT_GREEN(), 0.7)))
                .child(div().flex_shrink_0().max_w(relative(0.6)).truncate().child(tip.title.clone()))
                .when_some(last, |d, t| d.child(div().min_w_0().truncate().opacity(0.75).child(format!("· {t}"))));
            // teacode's own fades out over its last moments; an agent's stays as a trace.
            if tip.source == "agent" || crate::theme::reduce_motion() {
                return line.into_any_element();
            }
            return line
                .with_animation(
                    SharedString::from(format!("tip-fade-{id}")),
                    Animation::new(Duration::from_millis(FLEETING_MS)),
                    |d, t| d.opacity(if t < 0.7 { 1.0 } else { (1.0 - (t - 0.7) / 0.3).max(0.0) }),
                )
                .into_any_element();
        }

        let waiting = tip.state == TipState::Open;
        let failed = tip.state == TipState::Failed;
        let running = tip.state == TipState::Running;
        let mono = |text: String, color: Rgba| {
            div()
                .w_full()
                .min_w_0()
                .mt(px(2.))
                .font_family(MONO_FONT)
                .text_size(px(11.5))
                .line_height(px(17.))
                .text_color(color)
                // The whole command is what the button runs: wrapped, never cut off to the side.
                .child(text)
        };
        let command = tip.action.as_ref().map(|a| mono(a.command.clone(), mix(muted, colors::TEXT_SECONDARY(), 0.15)));

        let outcome = if running {
            Some(
                div()
                    .mt(px(2.))
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(12.))
                    .text_color(muted)
                    .child(crate::brewing::brewing(format!("tip-brew-{id}"), 14.))
                    .child("Running…"),
            )
        } else if failed {
            let text = match tip.result.as_ref().and_then(|r| r.exit_code) {
                Some(c) => format!("Didn't work (exit {c})"),
                None => "Didn't work".to_string(),
            };
            Some(div().mt(px(2.)).text_size(px(12.)).text_color(mix(muted, colors::ACCENT_RED(), 0.6)).child(text))
        } else {
            None
        };
        let failure_output = tip
            .result
            .as_ref()
            .filter(|_| failed)
            .map(|r| r.output.trim().to_string())
            .filter(|o| !o.is_empty())
            .map(|o| mono(o, muted).max_h(px(96.)).overflow_hidden());

        let actions = (waiting || failed).then(|| {
            let mut row = div().mt(px(1.)).ml(px(-8.)).flex().flex_wrap().items_center().gap(px(2.));
            if let Some(action) = tip.action.as_ref() {
                let tid = id.clone();
                let label = if failed { "Try again".to_string() } else { action.label.clone() };
                row = row.child(
                    text_button(format!("tip-accept-{id}"), label, leaf)
                        .on_click(cx.listener(move |this, _e, _w, cx| this.accept_tip(&tid, cx))),
                );
            }
            let (later, never) = (id.clone(), id.clone());
            row = row
                .child(
                    text_button(format!("tip-later-{id}"), "Not now", muted)
                        .on_click(cx.listener(move |this, _e, _w, cx| this.dismiss_tip(&later, false, cx))),
                )
                .child(
                    text_button(format!("tip-never-{id}"), "Don't show again", muted)
                        .on_click(cx.listener(move |this, _e, _w, cx| this.dismiss_tip(&never, true, cx))),
                );
            if tip.source == "agent" {
                let who = tip.agent.clone().unwrap_or_else(|| "an agent".into());
                row = row.child(div().ml_auto().text_size(px(11.)).text_color(muted).child(format!("From {who}")));
            }
            row
        });

        div()
            .id(SharedString::from(format!("tip-{id}")))
            .w_full()
            .min_w_0()
            .px(px(2.))
            .py(px(2.))
            .flex()
            .items_start()
            .gap(px(8.))
            .child(div().flex_shrink_0().mt(px(3.)).child(icon(Icon::Sparkle, scale::ICON_SM, tint(leaf, 0.7))))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(div().text_size(px(13.)).text_color(colors::TEXT_SECONDARY()).child(tip.title.clone()))
                    .when_some(tip.why.clone(), |d, why| d.child(div().text_size(px(12.)).text_color(muted).child(why)))
                    .children(command)
                    .children(outcome)
                    .children(failure_output)
                    .children(actions),
            )
            .into_any_element()
    }
}

/// A quiet text-only button ("Start at sign-in", "Not now", "Don't show again").
fn text_button(id: impl Into<SharedString>, label: impl Into<SharedString>, color: Rgba) -> StatefulHoverDiv {
    div()
        .id(id.into())
        .flex_shrink_0()
        .h(px(scale::CONTROL_SM))
        .px(px(8.))
        .rounded(px(scale::RADIUS))
        .cursor_pointer()
        .flex()
        .items_center()
        .text_size(px(12.))
        .text_color(color)
        .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
        .active(|s| s.opacity(0.75))
        .child(label.into())
}
