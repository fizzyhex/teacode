//! Model pills: picking a model in the `@` picker puts an atomic pill in the
//! composer (`@Opus 5.5`, `@Qwen 9B · coi-sim`) standing for a stable handle
//! (`@model:"claude-code/opus"`, see `crate::mentions`). Sent and saved text
//! holds the handles; everything shown holds the labels.
//!
//! Shift+click in the picker adds a model without closing it (or takes its
//! pill back out when it is already there).

use super::*;
use crate::mentions::{self, ModelHandle, Pill};

/// State for the composer's pills, commands, ghost text and profile card.
#[derive(Default)]
pub(super) struct ComposerExtras {
    pub commands: agent_commands::CommandCatalog,
    pub ghost: ghost_text::GhostState,
    pub profile: Option<model_profile::ProfileCard>,
    pub banners: model_profile::BannerCache,
    /// Where a shift-click left a fresh `@` (or `$`) to keep its picker open.
    pub sticky_at: Option<usize>,
    /// Nickname saves in flight, by call tag: what to put back if one fails.
    pub nickname_undo: HashMap<String, model_profile::NicknameUndo>,
    pub nickname_seq: u64,
    /// Behaviour setting saves (stock mode, prose) in flight, by call tag.
    pub behavior_undo: HashMap<String, model_profile::BehaviorUndo>,
    /// Default model saves in flight, by call tag.
    pub default_undo: HashMap<String, model_profile::DefaultUndo>,
}

/// Whether a click keeps its menu open: Shift does (touch has no Shift).
pub(super) fn keep_menu_open(shift: bool) -> bool {
    shift
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum PillToggle {
    Add,
    /// The pill for this exact handle already there, to take out.
    Remove(Range<usize>),
}

/// A shift-click on a model: adds its pill, or removes the one already there.
pub(super) fn pill_toggle(pills: &[Pill], handle: &str) -> PillToggle {
    match pills.iter().find(|p| p.handle == handle) {
        Some(p) => PillToggle::Remove(p.range()),
        None => PillToggle::Add,
    }
}

impl TeaCodeApp {
    /// A pill label for each handle, against the current model list.
    pub(super) fn pill_labeler(&self) -> impl Fn(&ModelHandle) -> String + 'static {
        let models = self.models.clone();
        move |h| mentions::handle_label(&models, h)
    }

    /// Canonical text as it reads (each handle as `@label`).
    pub(super) fn display_text(&self, canonical: &str) -> String {
        if !canonical.contains(mentions::MODEL_HANDLE_PREFIX)
            && !canonical.contains(mentions::AGENT_HANDLE_PREFIX)
            && !canonical.contains(mentions::DEVICE_HANDLE_PREFIX)
        {
            return canonical.to_string();
        }
        self.message_display(canonical).text
    }

    /// Canonical text as it reads, model and instance handles as pills.
    pub(super) fn message_display(&self, canonical: &str) -> mentions::DisplayText {
        mentions::to_display_all(canonical, |h| mentions::handle_label(&self.models, h), self.instance_labeler(), self.device_labeler())
    }

    /// The mentions for the pills `canonical` text starts with: they pick who answers.
    pub(super) fn pill_mentions(&self, canonical: &str) -> Vec<Mention> {
        if !canonical.contains(mentions::MODEL_HANDLE_PREFIX) {
            return Vec::new();
        }
        mentions::leading_handles(canonical)
            .iter()
            .map(|h| mentions::mention_for_handle(&self.models, h))
            .collect()
    }

    /// Who a mention reached, for hover: `ClaudeCode · Opus 5.5 · med`.
    pub(super) fn mention_tip(&self, m: &Mention) -> String {
        let model = m
            .model
            .as_ref()
            .and_then(|id| self.models.iter().find(|x| &x.id == id && m.provider.as_deref().is_none_or(|p| p == x.provider)));
        let name = model.map(mentions::model_label).unwrap_or_else(|| self.model_label(m));
        let mut out = format!("{} · {name}", Self::base_alias(&m.agent));
        if let Some(r) = self.mention_reasoning_label(m) {
            out.push_str(" · ");
            out.push_str(r);
        }
        out
    }

    /// The `@` picker's pick, as a pill. `keep_open` (Shift): add another, or
    /// take this one back out, and leave the picker open with an empty query.
    pub(super) fn pick_model_pill(&mut self, entry: PickerEntry, range: Range<usize>, keep_open: bool, cx: &mut Context<Self>) {
        let Some(model) = self.models.get(entry.model_ix).cloned() else { return };
        let handle = mentions::format_model_handle(&ModelHandle::of(&model, entry.reasoning));
        let label = mentions::pill_label(&model);
        if !keep_open {
            self.composer_x.sticky_at = None;
            self.chat_input.update(cx, |i, cx| i.insert_pill(range, &handle, &label, cx));
            return;
        }
        let at = self.chat_input.update(cx, |i, cx| {
            i.replace_range(range.clone(), "", cx);
            let mut c = range.start;
            match pill_toggle(i.pills(), &handle) {
                PillToggle::Remove(r) => {
                    let before = i.value().len();
                    i.remove_pill(r.clone(), cx);
                    if r.end <= c {
                        c -= before - i.value().len();
                    }
                    i.ed.move_to(c);
                }
                PillToggle::Add => i.insert_pill(c..c, &handle, &label, cx),
            }
            // A fresh `@` keeps the picker open, its query empty.
            let c = i.cursor();
            let needs_space = i.value()[..c].chars().next_back().is_some_and(|ch| !ch.is_whitespace());
            i.insert(if needs_space { " @" } else { "@" }, cx);
            i.cursor() - 1
        });
        self.composer_x.sticky_at = Some(at);
        if let Some(p) = self.picker.as_mut() {
            p.mode = PickerMode::Insert { range: at..at + 1 };
            p.query.clear();
        }
        let count = self.picker_items().len();
        if let Some(p) = self.picker.as_mut() {
            p.highlighted = p.highlighted.min(count.saturating_sub(1));
        }
        cx.notify();
    }

    /// Takes back the `@` (or `$`) a shift-click left, once its picker has closed
    /// with nothing typed after it.
    pub(super) fn release_sticky_at(&mut self, cx: &mut Context<Self>) {
        let Some(at) = self.composer_x.sticky_at else { return };
        if self.picker.as_ref().is_some_and(|p| matches!(&p.mode, PickerMode::Insert { range } if range.start == at))
            || self.macro_picker.as_ref().is_some_and(|p| p.range.start == at)
        {
            return;
        }
        self.composer_x.sticky_at = None;
        let lone = {
            let v = self.chat_input.read(cx).value();
            matches!(v.get(at..at + 1), Some("@" | "$")) && v[at + 1..].chars().next().is_none_or(char::is_whitespace)
        };
        if lone {
            self.chat_input.update(cx, |i, cx| i.replace_range(at..at + 1, "", cx));
        }
    }

    /// Pills stay labelled by the model list (a nickname changed, a device renamed).
    pub(super) fn relabel_composer_pills(&mut self, cx: &mut Context<Self>) {
        let label = self.pill_labeler();
        let instance = self.instance_labeler();
        let device = self.device_labeler();
        self.chat_input.update(cx, |i, cx| i.relabel_pills(label, instance, device, cx));
    }

    /// Replies to `composer.*` calls: the command catalog, a watched
    /// session's current suggestion, a nickname save.
    pub(super) fn handle_composer_response(&mut self, tag: &str, result: Result<Value, String>, cx: &mut Context<Self>) {
        match (tag, result) {
            ("composer.commands", Ok(val)) => self.apply_agent_commands(val),
            ("composer.commands", Err(_)) => self.add_demo_agent_commands(),
            (t, Ok(val)) if t.starts_with("composer.suggest:") => {
                let sid = t["composer.suggest:".len()..].to_string();
                let suggestion = val.get("suggestion").and_then(Value::as_str).map(str::to_string);
                self.set_prompt_suggestion(sid, suggestion);
            }
            (t, Ok(_)) if t.starts_with("composer.nickname:") => {
                self.composer_x.nickname_undo.remove(t);
            }
            (t, Err(e)) if t.starts_with("composer.nickname:") => {
                self.undo_nickname(t, cx);
                self.toast(format!("Couldn't save the nickname: {e}"), true, cx);
            }
            (t, Ok(_)) if t.starts_with("composer.behavior:") => {
                self.composer_x.behavior_undo.remove(t);
            }
            (t, Err(e)) if t.starts_with("composer.behavior:") => {
                self.undo_behavior(t);
                self.toast(format!("Couldn't save the setting: {e}"), true, cx);
            }
            (t, Ok(_)) if t.starts_with("composer.default:") => {
                self.composer_x.default_undo.remove(t);
            }
            (t, Err(e)) if t.starts_with("composer.default:") => {
                self.undo_default_model(t);
                self.toast(format!("Couldn't save the default model: {e}"), true, cx);
            }
            _ => {}
        }
        cx.notify();
    }

    /// Loads canonical text into an input, handles as pills.
    pub(super) fn set_input_canonical(&self, input: &Entity<TextInput>, text: &str, cx: &mut Context<Self>) {
        let label = self.pill_labeler();
        let instance = self.instance_labeler();
        let device = self.device_labeler();
        input.update(cx, |i, cx| i.set_canonical(text, label, instance, device, cx));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shift_keeps_menus_open() {
        assert!(keep_menu_open(true));
        assert!(!keep_menu_open(false));
    }

    #[test]
    fn shift_click_toggles_an_exact_handle() {
        let d = mentions::to_display("@model:\"a/b\" @model:\"a/b#high\" hi", |_| "M".into());
        assert_eq!(pill_toggle(&d.pills, "@model:\"a/b\""), PillToggle::Remove(0..2));
        assert_eq!(pill_toggle(&d.pills, "@model:\"a/b#high\""), PillToggle::Remove(3..5));
        assert_eq!(pill_toggle(&d.pills, "@model:\"a/c\""), PillToggle::Add);
    }
}
