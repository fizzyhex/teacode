//! `client.presence`: tell the daemon whether this window is in use and which
//! session it shows. The daemon's push gate holds phone notifications while
//! someone is at this machine; with an OS idle probe it mostly decides on its
//! own, and this report is what it falls back to (and how it knows a session
//! is already on screen). Mirrors the PWA's lib/presence.ts.

use std::cell::RefCell;
use std::time::{Duration, Instant};

use gpui::Window;
use serde_json::json;

use super::TeaCodeApp;

/// While the window stays active, re-report this often so the daemon sees fresh activity.
const HEARTBEAT: Duration = Duration::from_secs(60);

#[derive(Clone, PartialEq, Eq)]
struct Sent {
    active: bool,
    session_id: Option<String>,
    at: Instant,
}

thread_local! {
    static LAST: RefCell<Option<Sent>> = const { RefCell::new(None) };
}

/// What to send now, if anything: a change, or a heartbeat while active.
fn due(last: Option<&Sent>, active: bool, session_id: Option<&str>, now: Instant) -> bool {
    match last {
        None => true,
        Some(l) => {
            l.active != active
                || l.session_id.as_deref() != session_id
                || (active && now.duration_since(l.at) >= HEARTBEAT)
        }
    }
}

/// A new connection starts with no report: send one on the next frame.
pub(super) fn reset() {
    LAST.with(|l| *l.borrow_mut() = None);
}

impl TeaCodeApp {
    /// Called each frame; sends only when focus or the shown session changed (or for a heartbeat).
    pub(super) fn sync_presence(&mut self, window: &Window) {
        if !self.connected || self.principal.is_none() {
            return;
        }
        let active = window.is_window_active();
        let session_id = if active { self.active_session_id.clone() } else { None };
        let now = Instant::now();
        let send = LAST.with(|l| due(l.borrow().as_ref(), active, session_id.as_deref(), now));
        if !send {
            return;
        }
        LAST.with(|l| {
            *l.borrow_mut() = Some(Sent { active, session_id: session_id.clone(), at: now });
        });
        self.client.call(
            "client.presence",
            "client.presence",
            json!({ "focused": active, "visible": active, "sessionId": session_id }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_on_change_and_heartbeat_only() {
        let t0 = Instant::now();
        let last = Sent { active: true, session_id: Some("s1".into()), at: t0 };
        assert!(due(None, false, None, t0));
        assert!(!due(Some(&last), true, Some("s1"), t0 + Duration::from_secs(5)));
        assert!(due(Some(&last), false, None, t0));
        assert!(due(Some(&last), true, Some("s2"), t0));
        assert!(due(Some(&last), true, Some("s1"), t0 + HEARTBEAT));
        let idle = Sent { active: false, session_id: None, at: t0 };
        assert!(!due(Some(&idle), false, None, t0 + HEARTBEAT * 10));
    }
}
