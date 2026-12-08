//! Renaming a session in place: the title turns into a text input, in the
//! sidebar row or on the chat tab. Enter or leaving the field commits, Esc
//! cancels. The title changes at once and follows the daemon's
//! `session.updated` after (`session.rename`, owner only; a blank title hands
//! the name back to automatic titling).

use super::*;

/// Where the rename field replaces the title.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum RenameSite {
    Sidebar,
    Tab,
}

pub(super) struct SessionRename {
    pub input: Entity<TextInput>,
    /// The session being renamed, and where its field is.
    pub target: Option<(String, RenameSite)>,
    /// Commits when the field loses focus; alive only while renaming.
    blur: Option<Subscription>,
}

impl SessionRename {
    pub fn new(input: Entity<TextInput>) -> Self {
        Self { input, target: None, blur: None }
    }

    /// Whether `id`'s title is a field right now, at `site`.
    pub fn editing(&self, id: &str, site: RenameSite) -> bool {
        self.target.as_ref().is_some_and(|(t, s)| t == id && *s == site)
    }
}

/// What the field asks of the daemon: `None` when the typed title is the one
/// already shown (once trimmed), otherwise the trimmed title to send. An
/// empty one is sent too: it hands the title back to automatic titling.
pub(super) fn rename_request(current: &str, typed: &str) -> Option<String> {
    let typed = typed.trim();
    (typed != current.trim()).then(|| typed.to_string())
}

impl TeaCodeApp {
    /// The title shown for a session, as the sidebar and tab read it.
    fn shown_session_title(&self, id: &str) -> String {
        self.sessions.iter().find(|s| s.id == id).map(|s| s.title.clone()).unwrap_or_default()
    }

    /// Whether a session's title may be edited from here: listed, and its
    /// device (if it lives on a linked one) is reachable.
    fn can_rename_session(&self, id: &str) -> bool {
        self.connected && self.is_owner() && self.sessions.iter().any(|s| s.id == id && !s.offline)
    }

    pub(super) fn begin_rename_session(&mut self, id: String, site: RenameSite, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_rename_session(&id) {
            return;
        }
        // A rename already open is finished first (it commits like a blur).
        self.commit_session_rename(cx);
        self.context_menu = None;
        let current = self.shown_session_title(&id);
        self.session_rename.input.update(cx, |i, cx| {
            i.set_value(&current, cx);
            i.select_all(cx);
        });
        let handle = self.session_rename.input.read(cx).focus_handle.clone();
        self.session_rename.blur = Some(cx.on_blur(&handle, window, |this, _w, cx| this.commit_session_rename(cx)));
        self.session_rename.target = Some((id, site));
        handle.focus(window, cx);
        cx.notify();
    }

    /// Sends the typed title (if it changed) and closes the field.
    pub(super) fn commit_session_rename(&mut self, cx: &mut Context<Self>) {
        let Some((id, _)) = self.session_rename.target.take() else { return };
        self.session_rename.blur = None;
        let typed = self.session_rename.input.read(cx).value().to_string();
        let current = self.shown_session_title(&id);
        if let Some(title) = rename_request(&current, &typed) {
            // Shown now; the daemon's `session.updated` has the last word.
            if !title.is_empty() {
                if let Some(s) = self.sessions.iter_mut().find(|s| s.id == id) {
                    s.title = title.clone();
                }
                if let Some(d) = details_mut!(self).get_mut(&id) {
                    d.title = title.clone();
                }
            }
            self.client.call("session.rename", "session.rename", json!({ "id": id, "title": title }));
        }
        cx.notify();
    }

    pub(super) fn cancel_session_rename(&mut self, cx: &mut Context<Self>) {
        self.session_rename.target = None;
        self.session_rename.blur = None;
        cx.notify();
    }

    /// Enter and Esc in the field (the capture phase calls this first);
    /// true when the key was the rename's.
    pub(super) fn session_rename_key(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.session_rename.target.is_none() {
            return false;
        }
        let focused = self.session_rename.input.read(cx).focus_handle.is_focused(window);
        match key {
            "enter" if focused => self.commit_session_rename(cx),
            "escape" => self.cancel_session_rename(cx),
            _ => return false,
        }
        self.focus_composer(window, cx);
        true
    }

    /// F2: rename the session on screen, on its tab.
    pub(super) fn rename_active_session(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(id) = self.active_session_id.clone() else { return false };
        self.begin_rename_session(id, RenameSite::Tab, window, cx);
        self.session_rename.target.is_some()
    }

    /// The daemon refused the rename (or the call failed): say so and take the
    /// list back from the daemon, which drops the title shown optimistically.
    pub(super) fn on_rename_failed(&mut self, err: &str, cx: &mut Context<Self>) {
        self.toast(format!("Could not rename session: {err}"), true, cx);
        self.client.call("session.list", "session.list", json!({ "includePeers": true }));
    }

    /// The rename field: the input in a quiet box, where the title was.
    pub(super) fn render_rename_field(&self, id: SharedString) -> AnyElement {
        div()
            .id(id)
            .flex_1()
            .min_w_0()
            // Reaches over the row's own padding, so the text stays where the title was.
            .mx(px(-6.0))
            // ...and its own padding stays out of the row's height.
            .my(px(-3.0))
            .rounded(px(scale::RADIUS))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .px(px(6.0))
            .child(self.session_rename.input.clone())
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unchanged_title_sends_nothing() {
        assert_eq!(rename_request("Fix login", "Fix login"), None);
        assert_eq!(rename_request("Fix login", "  Fix login \n"), None);
        assert_eq!(rename_request("  Fix login ", "Fix login"), None);
    }

    #[test]
    fn a_new_title_goes_trimmed() {
        assert_eq!(rename_request("Fix login", "  Fix signup  "), Some("Fix signup".into()));
        assert_eq!(rename_request("New Session", "Release plan"), Some("Release plan".into()));
    }

    #[test]
    fn a_cleared_title_asks_for_automatic_titling() {
        assert_eq!(rename_request("Fix login", ""), Some(String::new()));
        assert_eq!(rename_request("Fix login", "   "), Some(String::new()));
    }

    #[test]
    fn case_changes_count() {
        assert_eq!(rename_request("fix login", "Fix login"), Some("Fix login".into()));
    }
}
