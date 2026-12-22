//! A session that is gone, however it went: the daemon's `session.deleted`
//! event, the sidebar's delete, or the empty-session cleanup when leaving a
//! fresh one. Mirrors the PWA's `onSessionDeleted` in `packages/pwa/src/state/store.ts`.

use super::*;

/// The session to move to when `removed` goes: the one that takes its place
/// in the list, else the one before it. `ids` is the list as it was, with `removed` in it.
pub(super) fn neighbour_after_removal(ids: &[&str], removed: &str) -> Option<String> {
    let at = ids.iter().position(|id| *id == removed)?;
    ids.get(at + 1).or_else(|| at.checked_sub(1).and_then(|i| ids.get(i))).map(|id| id.to_string())
}

impl TeaCodeApp {
    /// Drops everything kept for the session: its row, details, live state,
    /// composer draft and attachments, panes and scroll positions.
    pub(super) fn forget_session(&mut self, id: &str) {
        self.sessions.retain(|x| x.id != id);
        self.session_status.forget_unlisted(&self.sessions);
        let sub_prefix = format!("{id}:");
        self.live_sessions.retain(|key, _| key != id && !key.starts_with(&sub_prefix));
        details_mut!(self).remove(id);
        self.newly_created_sessions.remove(id);
        self.drafts.remove(id);
        self.draft_attachments.remove(id);
        self.draft_file_mentions.remove(id);
        self.tilings.remove(id);
        self.conv_scrolls.remove(id);
        self.terminals.retain(|t| t.session_id != id);
        self.browsers.retain(|b| b.session_id != id);
        self.past_session_gone(id);
    }

    /// The daemon says a session was deleted (by anyone). If it is the one on
    /// screen, move to its neighbour as deleting it here does.
    pub(super) fn on_session_deleted(&mut self, id: String, cx: &mut Context<Self>) {
        let was_active = self.active_session_id.as_deref() == Some(id.as_str());
        let next = {
            let ids: Vec<&str> = self.sessions.iter().map(|s| s.id.as_str()).collect();
            neighbour_after_removal(&ids, &id)
        };
        self.forget_session(&id);
        if !was_active {
            cx.notify();
            return;
        }
        self.active_session_id = None;
        self.active_tab = None;
        self.pending_attachments.clear();
        match next {
            Some(next) => self.select_session(next, cx),
            None => {
                let label = self.pill_labeler();
                let instance = self.instance_labeler_for(&id);
                let device = self.device_labeler();
                self.chat_input.update(cx, |i, cx| {
                    i.set_media_tokens(Vec::new());
                    i.set_canonical("", label, instance, device, cx);
                });
            }
        }
        self.toast("Session deleted", false, cx);
    }
}

#[cfg(test)]
mod tests {
    use super::neighbour_after_removal;

    #[test]
    fn moves_to_the_session_that_takes_its_place() {
        assert_eq!(neighbour_after_removal(&["a", "b", "c"], "b").as_deref(), Some("c"));
        assert_eq!(neighbour_after_removal(&["a", "b", "c"], "a").as_deref(), Some("b"));
    }

    #[test]
    fn falls_back_to_the_one_before_the_last() {
        assert_eq!(neighbour_after_removal(&["a", "b", "c"], "c").as_deref(), Some("b"));
    }

    #[test]
    fn has_no_neighbour_when_it_was_alone_or_unlisted() {
        assert_eq!(neighbour_after_removal(&["a"], "a"), None);
        assert_eq!(neighbour_after_removal(&["a", "b"], "z"), None);
    }
}
