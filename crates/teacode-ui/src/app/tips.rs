//! Tips: decisions left for the owner, from teacode's own detectors (a local
//! model server nothing starts at sign-in) or an agent's `tc tip`. One card at
//! a time sits over the composer: a title, one line of why, the exact command
//! the action runs, the action, "Not now" and "Don't show again". Accepted, it
//! shows the outcome in place: a success for a moment (the daemon then drops
//! it), a failure until closed. Tips are UI only, never a model's context.
//! The PWA's TipCard.tsx is the same card.

use super::providers::button;
use super::*;
use crate::protocol::{pick_tip, TipInfo, TipState};

#[derive(Default)]
pub(super) struct TipsUi {
    /// Every tip the daemon lists (open, running, just run).
    pub tips: Vec<TipInfo>,
}

impl TeaCodeApp {
    /// After connecting (owner only: tips run commands on this machine).
    pub(super) fn refresh_tips(&mut self) {
        if self.is_owner() {
            self.client.call("tips.list", "tips.list", json!({}));
        }
    }

    pub(super) fn apply_tips(&mut self, tips: Vec<TipInfo>, cx: &mut Context<Self>) {
        self.tips_ui.tips = tips;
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

    fn accept_tip(&mut self, id: &str, cx: &mut Context<Self>) {
        if let Some(t) = self.tips_ui.tips.iter_mut().find(|t| t.id == id) {
            t.state = TipState::Running;
            t.result = None;
        }
        self.client.call("tip.accept", "tip.accept", json!({ "tipId": id }));
        cx.notify();
    }

    /// "Not now", or "Don't show again" with `forever`. Also closes a run's card.
    fn dismiss_tip(&mut self, id: &str, forever: bool, cx: &mut Context<Self>) {
        self.tips_ui.tips.retain(|t| t.id != id);
        self.client.call("tip.dismiss", "tip.dismiss", json!({ "tipId": id, "forever": forever }));
        cx.notify();
    }

    pub(super) fn render_tip_card(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.is_owner() {
            return None;
        }
        let tip = pick_tip(&self.tips_ui.tips, self.active_session_id.as_deref())?.clone();
        let id = tip.id.clone();
        let waiting = tip.state == TipState::Open;
        let failed = tip.state == TipState::Failed;
        let running = tip.state == TipState::Running;
        let leaf = colors::ACCENT_LEAF();

        let close = (!running).then(|| {
            let tid = id.clone();
            row_icon_button(SharedString::from(format!("tip-close-{id}")), Icon::X, colors::TEXT_MUTED(), false)
                .mt(px(-3.))
                .mr(px(-4.))
                .tooltip(tooltip(if waiting { "Not now" } else { "Close" }, None))
                .on_click(cx.listener(move |this, _e, _w, cx| this.dismiss_tip(&tid, false, cx)))
        });

        let mono_block = |text: String, color: Rgba| {
            div()
                .w_full()
                .min_w_0()
                .max_h(px(120.))
                .overflow_hidden()
                .px(px(9.))
                .py(px(6.))
                .rounded(px(scale::RADIUS))
                .bg(colors::BG_VOID())
                .border_1()
                .border_color(colors::BORDER_SUBTLE())
                .font_family(MONO_FONT)
                .text_size(px(11.5))
                .text_color(color)
                // The whole command is what the button runs: wrapped, never cut off to the side.
                .child(text)
        };
        let command = tip
            .action
            .as_ref()
            .filter(|_| waiting || failed)
            .map(|a| mono_block(a.command.clone(), colors::TEXT_SECONDARY()));

        let outcome = match tip.state {
            TipState::Running => Some((None, colors::TEXT_SECONDARY(), "Running…".to_string(), None)),
            TipState::Done => {
                let last = tip
                    .result
                    .as_ref()
                    .and_then(|r| r.output.lines().map(str::trim).filter(|l| !l.is_empty()).last().map(str::to_string));
                Some((Some(Icon::Check), colors::ACCENT_GREEN(), "Done".to_string(), last))
            }
            TipState::Failed => {
                let code = tip.result.as_ref().and_then(|r| r.exit_code);
                let text = match code {
                    Some(c) => format!("Didn't work (exit {c})"),
                    None => "Didn't work".to_string(),
                };
                Some((Some(Icon::Warning), colors::ACCENT_RED(), text, None))
            }
            _ => None,
        }
        .map(|(glyph, color, text, detail)| {
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .min_w_0()
                .text_size(px(12.))
                .text_color(color)
                .when_some(glyph, |d, g| d.child(icon(g, scale::ICON_SM, color)))
                .child(text)
                .when_some(detail, |d, t| {
                    d.child(div().min_w_0().truncate().text_color(colors::TEXT_MUTED()).child(t))
                })
        });
        let failure_output = tip
            .result
            .as_ref()
            .filter(|_| failed)
            .map(|r| r.output.trim().to_string())
            .filter(|o| !o.is_empty())
            .map(|o| mono_block(o, colors::TEXT_MUTED()));

        let actions = (waiting || failed).then(|| {
            let mut row = div().flex().flex_wrap().items_center().gap(px(6.));
            if let Some(action) = tip.action.as_ref() {
                let tid = id.clone();
                let label = if failed { "Try again".to_string() } else { action.label.clone() };
                row = row.child(
                    button(format!("tip-accept-{id}"), None, label, true, leaf)
                        .on_click(cx.listener(move |this, _e, _w, cx| this.accept_tip(&tid, cx))),
                );
            }
            let (later, never) = (id.clone(), id.clone());
            row = row
                .child(
                    text_button(format!("tip-later-{id}"), "Not now")
                        .on_click(cx.listener(move |this, _e, _w, cx| this.dismiss_tip(&later, false, cx))),
                )
                .child(
                    text_button(format!("tip-never-{id}"), "Don't show again")
                        .on_click(cx.listener(move |this, _e, _w, cx| this.dismiss_tip(&never, true, cx))),
                );
            if tip.source == "agent" {
                let who = tip.agent.clone().unwrap_or_else(|| "an agent".into());
                row = row.child(
                    div()
                        .ml_auto()
                        .text_size(px(11.))
                        .text_color(colors::TEXT_MUTED())
                        .child(format!("From {who}")),
                );
            }
            row
        });

        Some(
            div()
                .id(SharedString::from(format!("tip-card-{id}")))
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .min_w_0()
                .relative()
                .pl(px(14.))
                .pr(px(12.))
                .pt(px(10.))
                .pb(px(9.))
                .rounded(px(12.))
                .bg(colors::BG_ELEVATED())
                .border_1()
                .border_color(if failed { tint(colors::ACCENT_RED(), 0.32) } else { tint(leaf, 0.24) })
                .shadow(float_shadow())
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(rim_light(0.06))
                .child(
                    div()
                        .flex()
                        .items_start()
                        .gap(px(10.))
                        .child(div().flex_shrink_0().mt(px(2.)).child(icon(Icon::Sparkle, scale::ICON, leaf)))
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .flex()
                                .flex_col()
                                .gap(px(2.))
                                .child(
                                    div()
                                        .text_size(px(13.))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(colors::TEXT_PRIMARY())
                                        .child(tip.title.clone()),
                                )
                                .when_some(tip.why.clone(), |d, why| {
                                    d.child(div().text_size(px(12.)).text_color(colors::TEXT_SECONDARY()).child(why))
                                }),
                        )
                        .children(close),
                )
                .children(command)
                .children(outcome)
                .children(failure_output)
                .children(actions)
                .into_any_element(),
        )
    }
}

/// A quiet text-only button ("Not now", "Don't show again").
fn text_button(id: impl Into<SharedString>, label: &'static str) -> StatefulHoverDiv {
    div()
        .id(id.into())
        .flex_shrink_0()
        .h(px(scale::CONTROL))
        .px(px(8.))
        .rounded(px(scale::RADIUS))
        .cursor_pointer()
        .flex()
        .items_center()
        .text_size(px(12.))
        .text_color(colors::TEXT_SECONDARY())
        .hover(|s| s.bg(colors::BG_HOVER()).text_color(colors::TEXT_PRIMARY()))
        .active(|s| s.opacity(0.75))
        .child(label)
}
