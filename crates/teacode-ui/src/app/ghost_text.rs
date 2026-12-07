//! Ghost text: the agent's guess at the user's next prompt, shown muted in
//! the empty composer (in place of the placeholder). Tab or Right takes it
//! into the composer; it is never sent by itself.
//!
//! The daemon only predicts while someone watches a session's composer:
//! `promptSuggestions.watch` starts and stops that, and `prompt.suggestion`
//! events bring new guesses (or take one back).

use super::*;

/// The text to put into the composer when `key` is pressed, if that takes
/// the suggestion: only Tab or Right, with an empty draft, a suggestion, no
/// IME composition and no picker open.
pub(crate) fn accept_suggestion(draft: &str, suggestion: Option<&str>, key: &str, composing: bool, picker_open: bool) -> Option<String> {
    if composing || picker_open || !draft.is_empty() || !matches!(key, "tab" | "right") {
        return None;
    }
    suggestion.map(str::trim_end).filter(|s| !s.trim().is_empty()).map(str::to_string)
}

#[derive(Default)]
pub(super) struct GhostState {
    /// The session whose suggestions the daemon is sending us.
    watching: Option<String>,
    /// The session whose composer was drawn last frame.
    shown: std::cell::RefCell<Option<String>>,
    /// The current suggestion per session.
    suggestions: HashMap<String, String>,
}

impl GhostState {
    /// Notes (while drawing) that `session`'s composer is on screen.
    pub fn note_shown(&self, session: Option<&str>) {
        *self.shown.borrow_mut() = session.map(str::to_string);
    }
}

impl TeaCodeApp {
    /// Once a frame: watch the session whose composer is shown (and stop
    /// watching one that isn't), then put its suggestion in the composer.
    pub(super) fn sync_ghost_text(&mut self, cx: &mut Context<Self>) {
        let shown = self.composer_x.ghost.shown.borrow_mut().take();
        if self.connected && shown != self.composer_x.ghost.watching {
            if let Some(prev) = self.composer_x.ghost.watching.take() {
                self.client.call("composer.unwatch", "promptSuggestions.watch", json!({ "sessionId": prev, "watching": false }));
            }
            if let Some(sid) = shown.clone() {
                self.client.call(format!("composer.suggest:{sid}"), "promptSuggestions.watch", json!({ "sessionId": sid, "watching": true }));
            }
            self.composer_x.ghost.watching = shown;
        } else if !self.connected {
            self.composer_x.ghost.watching = None;
        }
        let ghost = self.composer_ghost();
        self.chat_input.update(cx, |i, cx| i.set_ghost(ghost, cx));
    }

    /// The suggestion to show in the composer now, if any.
    fn composer_ghost(&self) -> Option<String> {
        if self.picker.is_some() || self.macro_picker.is_some() || self.command_picker.is_some() {
            return None;
        }
        let sid = self.active_session_id.as_deref()?;
        if self.active_subagent_id().is_some() {
            return None;
        }
        self.composer_x
            .ghost
            .suggestions
            .get(sid)
            .cloned()
            .or_else(|| mesh_demo::is_demo_mesh().then(|| mesh_demo::DEMO_PROMPT_SUGGESTION.to_string()))
    }

    pub(super) fn set_prompt_suggestion(&mut self, session_id: String, suggestion: Option<String>) {
        match suggestion.filter(|s| !s.trim().is_empty()) {
            Some(s) => {
                self.composer_x.ghost.suggestions.insert(session_id, s);
            }
            None => {
                self.composer_x.ghost.suggestions.remove(&session_id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::accept_suggestion;

    #[test]
    fn tab_or_right_takes_the_suggestion_only_when_empty() {
        let s = Some("Run the tests");
        assert_eq!(accept_suggestion("", s, "tab", false, false).as_deref(), Some("Run the tests"));
        assert_eq!(accept_suggestion("", s, "right", false, false).as_deref(), Some("Run the tests"));
        assert_eq!(accept_suggestion("x", s, "tab", false, false), None);
        assert_eq!(accept_suggestion("", s, "enter", false, false), None);
        assert_eq!(accept_suggestion("", s, "tab", true, false), None);
        assert_eq!(accept_suggestion("", s, "tab", false, true), None);
        assert_eq!(accept_suggestion("", None, "tab", false, false), None);
        assert_eq!(accept_suggestion("", Some("  "), "tab", false, false), None);
    }
}
