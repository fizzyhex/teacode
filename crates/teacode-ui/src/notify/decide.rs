//! When to notify: the pure decisions (window state × event × prefs), the
//! per-session mute, and burst coalescing.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::notify_content::NotifyKind;

/// How the main window is, as far as notifications care.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowState {
    /// Visible and the foreground window.
    Focused,
    /// Visible, but another app has focus.
    Unfocused,
    Minimised,
    /// Hidden to the tray, or no window at all (background mode).
    Hidden,
}

/// The notification prefs (see `UiPrefs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NotifyPrefs {
    pub notifications: bool,
    pub sound: bool,
    pub flash: bool,
}

/// A muted session stays quiet this long.
pub const MUTE_FOR: Duration = Duration::from_secs(60 * 60);
/// Events for one session this close together make one toast.
pub const COALESCE: Duration = Duration::from_millis(800);
/// Only the first toast of a burst plays a sound.
pub const SOUND_GAP: Duration = Duration::from_secs(6);

/// Whether an event becomes a toast. A focused window never toasts, whichever
/// session is open: the in-app indicators cover that. Hidden, minimised and
/// unfocused windows toast for every session.
pub fn should_toast(prefs: NotifyPrefs, window: WindowState, muted: bool) -> bool {
    prefs.notifications && !muted && window != WindowState::Focused
}

/// Whether a finished turn flashes the tray (and taskbar button): only when the
/// window isn't in front. Questions don't flash: the agent isn't done.
pub fn should_flash(prefs: NotifyPrefs, window: WindowState, kind: NotifyKind) -> bool {
    prefs.flash && window != WindowState::Focused && matches!(kind, NotifyKind::Handoff | NotifyKind::Failure)
}

/// Whether this toast plays the sound cue: sound on, and none in the last few seconds.
pub fn plays_sound(prefs: NotifyPrefs, last_sound: Option<Instant>, now: Instant) -> bool {
    prefs.sound && last_sound.is_none_or(|t| now.saturating_duration_since(t) >= SOUND_GAP)
}

/// Sessions muted from a toast ("Mute for 1 hour"), with when each mute ends.
#[derive(Debug, Default)]
pub struct Mutes(HashMap<String, Instant>);

impl Mutes {
    pub fn mute(&mut self, session: &str, now: Instant) {
        self.0.insert(session.to_string(), now + MUTE_FOR);
    }

    pub fn is_muted(&mut self, session: &str, now: Instant) -> bool {
        self.0.retain(|_, until| *until > now);
        self.0.contains_key(session)
    }
}

/// Holds each session's latest event briefly, so a burst (a failure and a
/// question, two quick turns) becomes one toast: the most important kind wins,
/// and the newest content of that kind.
#[derive(Debug)]
pub struct Coalescer<T> {
    pending: HashMap<String, (NotifyKind, Instant, T)>,
}

impl<T> Default for Coalescer<T> {
    fn default() -> Self {
        Self { pending: HashMap::new() }
    }
}

impl<T> Coalescer<T> {
    /// Queues an event; the toast goes out [`COALESCE`] after the first one of the burst.
    pub fn push(&mut self, session: &str, kind: NotifyKind, item: T, now: Instant) {
        match self.pending.get_mut(session) {
            Some((k, _, it)) if kind >= *k => {
                *k = kind;
                *it = item;
            }
            Some(_) => {}
            None => {
                self.pending.insert(session.to_string(), (kind, now + COALESCE, item));
            }
        }
    }

    /// Drops a session's queued event (it was answered or opened meanwhile).
    pub fn cancel(&mut self, session: &str) {
        self.pending.remove(session);
    }

    pub fn cancel_kind(&mut self, session: &str, kind: NotifyKind) {
        if self.pending.get(session).is_some_and(|(k, _, _)| *k == kind) {
            self.pending.remove(session);
        }
    }

    /// The events due now, oldest first.
    pub fn due(&mut self, now: Instant) -> Vec<(String, NotifyKind, T)> {
        let ready: Vec<String> = self.pending.iter().filter(|(_, (_, at, _))| *at <= now).map(|(s, _)| s.clone()).collect();
        let mut out: Vec<(Instant, String, NotifyKind, T)> = ready
            .into_iter()
            .filter_map(|s| self.pending.remove(&s).map(|(k, at, it)| (at, s, k, it)))
            .collect();
        out.sort_by_key(|(at, ..)| *at);
        out.into_iter().map(|(_, s, k, it)| (s, k, it)).collect()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use NotifyKind::*;
    use WindowState::*;

    const ON: NotifyPrefs = NotifyPrefs { notifications: true, sound: true, flash: true };

    #[test]
    fn toast_matrix() {
        for kind in [Handoff, Question, Failure] {
            let _ = kind; // every kind follows the same window rule
            assert!(!should_toast(ON, Focused, false));
            assert!(should_toast(ON, Unfocused, false));
            assert!(should_toast(ON, Minimised, false));
            assert!(should_toast(ON, Hidden, false));
        }
        let off = NotifyPrefs { notifications: false, ..ON };
        for w in [Focused, Unfocused, Minimised, Hidden] {
            assert!(!should_toast(off, w, false));
            assert!(!should_toast(ON, w, true), "muted sessions never toast");
        }
    }

    #[test]
    fn flash_matrix() {
        assert!(should_flash(ON, Minimised, Handoff));
        assert!(should_flash(ON, Hidden, Failure));
        assert!(should_flash(ON, Unfocused, Handoff));
        assert!(!should_flash(ON, Focused, Handoff));
        assert!(!should_flash(ON, Minimised, Question));
        assert!(!should_flash(NotifyPrefs { flash: false, ..ON }, Minimised, Handoff));
        // Flashing doesn't depend on toasts being on.
        assert!(should_flash(NotifyPrefs { notifications: false, sound: false, flash: true }, Hidden, Handoff));
    }

    #[test]
    fn sound_once_per_burst() {
        let now = Instant::now();
        assert!(plays_sound(ON, None, now));
        assert!(!plays_sound(ON, Some(now), now + Duration::from_secs(1)));
        assert!(plays_sound(ON, Some(now), now + SOUND_GAP));
        assert!(!plays_sound(NotifyPrefs { sound: false, ..ON }, None, now));
    }

    #[test]
    fn mutes_expire() {
        let now = Instant::now();
        let mut m = Mutes::default();
        m.mute("s1", now);
        assert!(m.is_muted("s1", now + Duration::from_secs(60)));
        assert!(!m.is_muted("s2", now));
        assert!(!m.is_muted("s1", now + MUTE_FOR + Duration::from_secs(1)));
    }

    #[test]
    fn coalescer_keeps_the_most_important() {
        let t0 = Instant::now();
        let mut c: Coalescer<&str> = Coalescer::default();
        c.push("s", Handoff, "first", t0);
        c.push("s", Question, "ask", t0 + Duration::from_millis(100));
        c.push("s", Handoff, "late handoff", t0 + Duration::from_millis(200));
        c.push("other", Failure, "boom", t0 + Duration::from_millis(300));
        assert!(c.due(t0 + Duration::from_millis(500)).is_empty());
        let due = c.due(t0 + COALESCE + Duration::from_millis(300));
        assert_eq!(due, vec![("s".to_string(), Question, "ask"), ("other".to_string(), Failure, "boom")]);
        assert!(c.is_empty());

        c.push("s", Question, "q", t0);
        c.cancel_kind("s", Handoff);
        assert!(!c.is_empty());
        c.cancel_kind("s", Question);
        assert!(c.is_empty());
    }
}
