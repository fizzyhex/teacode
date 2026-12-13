//! Subagent tabs close by themselves when their subagent hands back, unless
//! this window is showing them (the user is reading it): it's done, and its
//! parent's card ("Open …") brings it back. Each window decides for itself (it
//! is not the daemon's `subagent.close`, which would also stop the subagent and
//! hide it from every other client). A tab left open stays open: switching
//! away from it later doesn't close it.
//!
//! Subagents that had already finished when this window first loads their
//! session start closed the same way: only running ones come up as tabs.

use super::*;

/// Of `subagents` (id, status) in a session detail just loaded, the ones whose
/// tabs start closed: finished, not seen by this window before, and not shown now.
pub(super) fn closed_on_load<'a>(
    subagents: impl IntoIterator<Item = (&'a str, &'a str)>,
    known: impl Fn(&str) -> bool,
    showing: impl Fn(&str) -> bool,
) -> Vec<String> {
    subagents
        .into_iter()
        .filter(|(id, status)| *status != "running" && !known(id) && !showing(id))
        .map(|(id, _)| id.to_string())
        .collect()
}

impl TeaCodeApp {
    /// Whether this window shows subagent `id`'s tab: its session is the active
    /// one and the tab is the focused one or a pane of the split.
    pub(super) fn showing_subagent_tab(&self, session_id: &str, id: &str) -> bool {
        if !self.is_active(session_id) {
            return false;
        }
        let tab = ActiveTab::Subagent(id.to_string());
        self.active_tab.as_ref() == Some(&tab)
            || self.tilings.get(session_id).is_some_and(|t| t.layout.is_split() && t.layout.contains(&tab))
    }

    /// Closes subagent `id`'s tab in this window only (its subagent ended).
    pub(super) fn hide_subagent_tab(&mut self, session_id: &str, id: &str) {
        let key = (session_id.to_string(), id.to_string());
        if self.closed_subagent_tabs.contains(&key) {
            return;
        }
        if self.is_active(session_id) {
            self.drop_ghost_tab(format!("sub:{id}"));
        }
        self.closed_subagent_tabs.insert(key);
    }

    /// A subagent handed back: its tab closes unless it's being read.
    pub(super) fn on_subagent_handed_back(&mut self, session_id: &str, id: &str) {
        self.known_subagent_tabs.insert((session_id.to_string(), id.to_string()));
        if !self.showing_subagent_tab(session_id, id) {
            self.hide_subagent_tab(session_id, id);
        }
    }

    /// A session's detail arrived: subagents finished before this window saw them start closed.
    pub(super) fn settle_subagent_tabs(&mut self, detail: &SessionDetail) {
        let sid = detail.id.clone();
        let close = closed_on_load(
            detail.subagents.iter().map(|s| (s.id.as_str(), s.status.as_str())),
            |id| self.known_subagent_tabs.contains(&(sid.clone(), id.to_string())),
            |id| self.showing_subagent_tab(&sid, id),
        );
        for id in close {
            self.closed_subagent_tabs.insert((sid.clone(), id));
        }
        for s in &detail.subagents {
            self.known_subagent_tabs.insert((sid.clone(), s.id.clone()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::closed_on_load;

    #[test]
    fn finished_subagents_start_closed_unless_known_or_shown() {
        let subs = [("run", "running"), ("done", "completed"), ("seen", "completed"), ("shown", "failed"), ("halt", "stopped")];
        let close = closed_on_load(subs.iter().copied(), |id| id == "seen", |id| id == "shown");
        assert_eq!(close, vec!["done".to_string(), "halt".to_string()]);
    }
}
