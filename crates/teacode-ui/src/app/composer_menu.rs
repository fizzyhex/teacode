//! The composer's settings chip and the head of its popover. One chip holds
//! the approval mode's glyph and the model the next message goes to (with its
//! reasoning); it opens one popover titled by the model's family ("Claude"):
//! the model (the `@` picker one step away), reasoning, then this session's
//! approval mode (approvals.rs draws that part). The PWA's ComposerChip.tsx,
//! ComposerSheet.tsx and lib/composer-chip.ts match it.
//!
//! The PWA also folds the chip to its glyph while a phone's composer is at
//! rest. The desktop doesn't: its window is wide, the composer keeps focus
//! while you read, and a row that changed shape on every click into the
//! transcript would be busier, not calmer.

use super::approvals::{mode_color, mode_icon};
use super::*;
use crate::protocol::{Mention, ReasoningLevel};

/// Model families by id or name, first match wins ("claude-opus-5-5" -> Claude).
const FAMILIES: &[(&[&str], &str)] = &[
    (&["claude", "opus", "sonnet", "haiku"], "Claude"),
    (&["gpt", "codex"], "GPT"),
    (&["gemini"], "Gemini"),
    (&["gemma"], "Gemma"),
    (&["qwen", "qwq"], "Qwen"),
    (&["llama"], "Llama"),
    (&["deepseek"], "DeepSeek"),
    (&["mistral", "devstral", "codestral", "magistral"], "Mistral"),
    (&["grok"], "Grok"),
    (&["kimi"], "Kimi"),
    (&["glm"], "GLM"),
];

/// Vendor agents whose own rows are one family, whatever the row says ("default", "opus").
fn agent_family(provider: &str) -> Option<&'static str> {
    Some(match provider.to_ascii_lowercase().as_str() {
        "claude-code" | "anthropic" => "Claude",
        "codex" | "openai-codex" | "openai" => "GPT",
        "gemini" => "Gemini",
        "qwen-code" => "Qwen",
        "kimi" => "Kimi",
        _ => return None,
    })
}

/// `o3`, `o4-mini`: OpenAI's reasoning ids.
fn is_o_series(id: &str) -> bool {
    let mut c = id.chars();
    matches!(c.next(), Some('o' | 'O')) && c.next().is_some_and(|d| d.is_ascii_digit())
}

/// `phi-4`, `phi4`.
fn is_phi(hay: &str) -> bool {
    hay.match_indices("phi").any(|(i, _)| {
        let rest = &hay[i + 3..];
        let rest = rest.strip_prefix('-').unwrap_or(rest);
        rest.chars().next().is_some_and(|d| d.is_ascii_digit())
    })
}

/// The popover's title: the model's family ("Claude", "GPT", "Qwen"), else the
/// provider's name. `provider_label` names providers ("OpenCode").
pub(super) fn model_family(id: &str, display_name: &str, provider: &str, provider_label: impl FnOnce(&str) -> String) -> String {
    let hay = format!("{id} {display_name}").to_lowercase();
    for (words, family) in FAMILIES {
        if words.iter().any(|w| hay.contains(w)) {
            return (*family).to_string();
        }
    }
    if is_o_series(id) {
        return "GPT".into();
    }
    if is_phi(&hay) {
        return "Phi".into();
    }
    agent_family(provider).map(str::to_string).unwrap_or_else(|| provider_label(provider))
}

/// Who the next message goes to, as the chip shows it.
pub(super) struct ComposerTarget {
    pub model: Option<ModelInfo>,
    pub name: Option<String>,
    pub reasoning: Option<ReasoningLevel>,
    /// A leading pill or `@agent` picks it (not the session's agent).
    pub picked: bool,
}

impl TeaCodeApp {
    pub(super) fn composer_target(&self, canonical: &str) -> ComposerTarget {
        let lead = self.leading_mentions_from_input(canonical);
        let mention: Option<Mention> =
            lead.first().cloned().or_else(|| self.active_detail().and_then(|d| d.active_agents.first().cloned()));
        let model = self.target_model_for_composer(canonical).cloned();
        let reasoning = model
            .as_ref()
            .filter(|m| m.supports_reasoning)
            .map(|m| m.clamp_reasoning(mention.as_ref().and_then(|x| x.reasoning).unwrap_or(m.default_reasoning)));
        let name = model.as_ref().map(crate::mentions::model_label).or_else(|| self.active_default_model_label());
        ComposerTarget { model, name, reasoning, picked: !lead.is_empty() }
    }

    /// The chip: the approval mode's glyph (the provider's mark for guests, who
    /// can't change approvals), the model, and its reasoning.
    pub(super) fn render_settings_chip(&self, canonical: &str, cx: &mut Context<Self>) -> Option<AnyElement> {
        let owner = self.is_owner();
        let t = self.composer_target(canonical);
        if !owner && t.name.is_none() {
            return None;
        }
        let mode = self.active_approval_mode();
        let open = self.approvals_ui.popover.is_some();
        let effort = t.reasoning.filter(|r| *r != ReasoningLevel::None).map(|r| r.label());
        let tip = match (&t.name, owner) {
            (Some(n), true) => format!("{n} · Approvals: {}", mode.label()),
            (Some(n), false) => n.clone(),
            (None, _) => format!("Approvals: {}", mode.label()),
        };
        let glyph = if owner {
            icon(mode_icon(mode), scale::ICON, mode_color(mode)).into_any_element()
        } else {
            t.model.as_ref().map(|m| self.provider_logo(&m.provider, 14.0)).unwrap_or_else(|| div().into_any_element())
        };
        Some(
            div()
                .id("composer-settings-chip")
                .flex_shrink(1.0)
                .min_w_0()
                .h(px(scale::CONTROL))
                .px(px(9.0))
                .rounded(px(scale::RADIUS))
                .flex()
                .items_center()
                .gap(px(7.0))
                .overflow_hidden()
                .bg(if open {
                    colors::BG_ACTIVE()
                } else if t.picked {
                    tint(colors::ACCENT_BLUE(), 0.08)
                } else {
                    colors::BG_SURFACE()
                })
                .border_1()
                .border_color(if t.picked {
                    tint(colors::ACCENT_BLUE(), 0.4)
                } else if open {
                    colors::BORDER_STRONG()
                } else {
                    colors::BORDER_SUBTLE()
                })
                .cursor_pointer()
                .hover(|s| s.bg(colors::BG_HOVER()).border_color(colors::BORDER_STRONG()))
                .when(!open, |d| d.tooltip(tooltip(tip, None)))
                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                    if !owner {
                        // Guests pick the model in the `@` picker; approvals aren't theirs.
                        this.begin_mention(window, cx);
                    } else if this.approvals_ui.popover.is_some() {
                        this.approvals_ui.popover = None;
                        cx.notify();
                    } else {
                        let pos = ev.position();
                        this.open_approvals_popover(point(pos.x, pos.y - px(16.)), cx);
                    }
                    cx.stop_propagation();
                }))
                .child(glyph)
                .when_some(t.name, |d, name| {
                    d.child(
                        div()
                            .min_w_0()
                            .max_w(px(220.0))
                            .truncate()
                            .text_size(px(12.0))
                            .text_color(if t.picked { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() })
                            .child(name),
                    )
                })
                .when_some(effort, |d, e| {
                    d.child(div().flex_shrink_0().text_size(px(11.5)).text_color(colors::TEXT_MUTED()).child(e))
                })
                .into_any_element(),
        )
    }

    /// The popover's head: the family as its title, the model (Change opens
    /// the `@` picker), reasoning, and the approvals heading over the modes.
    pub(super) fn render_composer_menu_head(&self, cx: &mut Context<Self>) -> AnyElement {
        let canonical = self.chat_input.read(cx).canonical_value();
        let t = self.composer_target(&canonical);
        let title = match &t.model {
            Some(m) => model_family(&m.id, &m.display_name, &m.provider, |p| self.provider_label(p)),
            None => "Model".to_string(),
        };
        let levels = t.model.as_ref().map(|m| m.reasoning_levels()).unwrap_or_default();
        let sub = t.model.as_ref().map(|m| {
            if m.context_window > 0 {
                format!("{} ctx · {}", format_tokens(m.context_window), m.id)
            } else {
                format!("@{}", m.agent_alias)
            }
        });
        div()
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(
                div()
                    .px(px(10.0))
                    .pt(px(6.0))
                    .pb(px(2.0))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .when_some(t.model.as_ref(), |d, m| d.child(self.provider_logo(&m.provider, 16.0)))
                    .child(div().text_size(px(13.5)).font_weight(FontWeight::SEMIBOLD).text_color(colors::TEXT_PRIMARY()).child(title)),
            )
            .child(
                div()
                    .id("composer-menu-model")
                    .px(px(10.0))
                    .py(px(7.0))
                    .rounded(px(scale::RADIUS))
                    .flex()
                    .items_center()
                    .gap(px(9.0))
                    .cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(|this, _ev, window, cx| {
                        this.approvals_ui.popover = None;
                        this.begin_mention(window, cx);
                        cx.stop_propagation();
                    }))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(12.5))
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(t.name.clone().unwrap_or_else(|| "Choose a model".into())),
                            )
                            .when_some(sub, |d, s| d.child(div().truncate().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(s))),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(2.0))
                            .text_size(px(11.5))
                            .text_color(colors::TEXT_SECONDARY())
                            .child("Change")
                            .child(icon(Icon::CaretRight, 11.0, colors::TEXT_MUTED())),
                    ),
            )
            .when(levels.len() > 1, |d| {
                let current = t.reasoning;
                d.child(
                    div()
                        .px(px(10.0))
                        .pb(px(4.0))
                        .flex()
                        .items_center()
                        .gap(px(10.0))
                        .child(div().flex_shrink_0().text_size(px(11.5)).text_color(colors::TEXT_SECONDARY()).child("Reasoning"))
                        .child(segmented_track().flex_1().children(levels.into_iter().map(|lvl| {
                            let selected = current == Some(lvl);
                            segment(SharedString::from(format!("composer-menu-effort-{}", lvl.label())), selected, true)
                                .flex_1()
                                .when(!selected, |d| {
                                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                                        this.set_composer_reasoning(lvl, cx);
                                        cx.stop_propagation();
                                    }))
                                })
                                .child(lvl.label())
                        }))),
                )
            })
            .child(div().mx(px(6.0)).my(px(2.0)).h(px(1.0)).bg(colors::BORDER_SUBTLE()))
            .child(
                div()
                    .px(px(10.0))
                    .pt(px(2.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(section_label("Approvals"))
                    .child(inline_action("composer-menu-approvals", "All settings", ActionTone::Quiet).on_click(cx.listener(
                        |this, _ev, _w, cx| {
                            this.approvals_ui.popover = None;
                            this.open_approvals_sheet(cx);
                            cx.stop_propagation();
                        },
                    ))),
            )
            .into_any_element()
    }

    /// Reasoning for the next message, as a leading pill (as the `@` picker
    /// would): the message's first pill takes the level, or one is added for
    /// the model it goes to.
    pub(super) fn set_composer_reasoning(&mut self, level: ReasoningLevel, cx: &mut Context<Self>) {
        let canonical = self.chat_input.read(cx).canonical_value();
        let Some(model) = self.composer_target(&canonical).model else { return };
        let handle = crate::mentions::format_model_handle(&crate::mentions::ModelHandle::of(&model, Some(level)));
        let label = crate::mentions::pill_label(&model);
        self.chat_input.update(cx, |i, cx| {
            let lead = i.value().len() - i.value().trim_start().len();
            let first = i.pills().iter().find(|p| p.start == lead).map(|p| p.start..p.end);
            i.insert_pill(first.unwrap_or(0..0), &handle, &label, cx);
        });
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fam(id: &str, name: &str, provider: &str) -> String {
        model_family(id, name, provider, |p| format!("<{p}>"))
    }

    #[test]
    fn names_the_family() {
        assert_eq!(fam("claude-opus-5-5", "Opus 5.5", "anthropic"), "Claude");
        assert_eq!(fam("gpt-5.5", "GPT-5.5", "openai"), "GPT");
        assert_eq!(fam("o4-mini", "o4 mini", "openai"), "GPT");
        assert_eq!(fam("qwen3.8-27b", "Qwen 27B", "local"), "Qwen");
        assert_eq!(fam("gemini-3-pro", "Gemini 3 Pro", "google"), "Gemini");
        assert_eq!(fam("phi-4", "Phi 4", "ollama"), "Phi");
    }

    #[test]
    fn agent_rows_keep_their_family() {
        assert_eq!(fam("default", "Default", "claude-code"), "Claude");
        assert_eq!(fam("default", "Default", "codex"), "GPT");
    }

    #[test]
    fn falls_back_to_the_provider() {
        assert_eq!(fam("default", "Default", "opencode"), "<opencode>");
    }

    #[test]
    fn o_series_needs_a_digit() {
        assert!(is_o_series("o3"));
        assert!(!is_o_series("opencode"));
        assert!(!is_o_series("ollama"));
    }
}
