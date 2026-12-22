//! What was done before, for the home view: the daemon's `reflection.timeline` as rows of known
//! height, newest first, by local day. Only the data and its words; reflection.rs draws it.

use std::collections::HashSet;
use std::path::PathBuf;

use serde::Deserialize;

use crate::localtime::{civil_of_wall, to_local_wall, ClockFormat};
use crate::scene::Scene;
use crate::util::{format_burnt_tokens, parse_rfc3339};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TimelinePage {
    pub sessions: Vec<PastSession>,
    #[serde(default)]
    pub next_before: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct PastSession {
    pub id: String,
    #[serde(default)]
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub active_ms: f64,
    #[serde(default)]
    pub tokens: Option<PastTokens>,
    #[serde(default)]
    pub agents: Vec<PastAgent>,
    #[serde(default)]
    pub commits: Vec<PastCommit>,
    #[serde(default)]
    pub pictures: Vec<Picture>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct PastTokens {
    #[serde(default)]
    pub input: f64,
    #[serde(default)]
    pub output: f64,
    #[serde(default)]
    pub cache_read: f64,
    /// Some of the session's use wasn't recorded.
    #[serde(default)]
    pub partial: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub(super) struct PastAgent {
    pub label: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub(super) struct PastCommit {
    pub hash: String,
    pub subject: String,
    #[serde(default)]
    pub additions: Option<u64>,
    #[serde(default)]
    pub deletions: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Picture {
    pub path: PathBuf,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub session_title: String,
}

/// More commits than this are folded, unless that would hide a single one.
const COMMITS: usize = 3;

/// Heights in logical pixels.
const DAY_H: f32 = 30.0;
const DAY_AIR: f32 = 26.0;
const TITLE_H: f32 = 21.0;
const FACTS_H: f32 = 18.0;
const LINE_H: f32 = 22.0;
/// Between a session's words and its commits or pictures, and after the session.
const PART_AIR: f32 = 5.0;
const SESSION_AIR: f32 = 20.0;
pub(super) const THUMB_H: f32 = 48.0;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Row {
    Day { label: String, total: String },
    /// `ix` is the session's place in [`Timeline::sessions`].
    Session { ix: usize, start: String, scene: Scene, facts: String },
    Commit { ix: usize, commit: usize },
    /// The fold under a session's commits: how many it hides, or none when it is open.
    More { ix: usize, hidden: usize },
    Pictures { ix: usize },
}

/// A row, where it starts and how tall it is, its air underneath included.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Laid {
    pub row: Row,
    /// Free room over it (it is part of `h`).
    pub air: f32,
    pub top: f32,
    pub h: f32,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Timeline {
    pub sessions: Vec<PastSession>,
    pub next_before: Option<String>,
    /// Sessions whose commits are all listed.
    open: HashSet<String>,
    pub rows: Vec<Laid>,
    pub height: f32,
    /// The local day the rows were named on ("Today").
    day: i64,
}

fn day_of(wall: i64) -> i64 {
    wall.div_euclid(86_400)
}

fn wall_of(iso: &str) -> i64 {
    parse_rfc3339(iso).map_or(0, to_local_wall)
}

/// `Today`, `Yesterday`, `Monday 15 December`; with the year when it is another one.
fn day_label(day: i64, now: i64, clock: &ClockFormat) -> String {
    match day_of(now) - day {
        0 => "Today".into(),
        1 => "Yesterday".into(),
        _ => {
            let wall = day * 86_400;
            let (year, this) = (civil_of_wall(wall).0, civil_of_wall(now).0);
            if year == this { clock.date(wall) } else { format!("{} {year}", clock.date(wall)) }
        }
    }
}

/// `38 min`, `2 h 5 min`; nothing for no time at all.
fn time_spent(ms: f64) -> Option<String> {
    let minutes = (ms / 60_000.0).round() as u64;
    match (minutes / 60, minutes % 60) {
        (0, 0) => (ms >= 1000.0).then(|| "under a minute".into()),
        (0, m) => Some(format!("{m} min")),
        (h, 0) => Some(format!("{h} h")),
        (h, m) => Some(format!("{h} h {m} min")),
    }
}

fn tokens_used(n: f64, at_least: bool) -> Option<String> {
    let n = n as u64;
    let of = if at_least { "at least " } else { "" };
    (n > 0).then(|| format!("{of}{} tokens", format_burnt_tokens(n)))
}

fn commits_made(n: usize) -> Option<String> {
    match n {
        0 => None,
        1 => Some("1 commit".into()),
        n => Some(format!("{n} commits")),
    }
}

fn line(parts: impl IntoIterator<Item = Option<String>>) -> String {
    parts.into_iter().flatten().collect::<Vec<_>>().join("  ·  ")
}

impl PastTokens {
    fn all(&self) -> f64 {
        self.input + self.output + self.cache_read
    }
}

/// What is known of a session, in one line.
fn facts(s: &PastSession) -> String {
    let mut agents: Vec<&str> = Vec::new();
    for a in &s.agents {
        if !a.label.is_empty() && !agents.contains(&a.label.as_str()) {
            agents.push(&a.label);
        }
    }
    line([
        time_spent(s.active_ms),
        s.tokens.as_ref().and_then(|t| tokens_used(t.all(), t.partial)),
        commits_made(s.commits.len()),
        (!agents.is_empty()).then(|| agents.join(", ")),
    ])
}

/// A day's sums. Tokens nobody recorded make it "at least" too.
fn total(day: &[PastSession]) -> String {
    let tokens: f64 = day.iter().filter_map(|s| s.tokens.as_ref()).map(PastTokens::all).sum();
    let at_least = day.iter().any(|s| s.tokens.as_ref().is_none_or(|t| t.partial));
    line([
        time_spent(day.iter().map(|s| s.active_ms).sum()),
        tokens_used(tokens, at_least),
        commits_made(day.iter().map(|s| s.commits.len()).sum()),
    ])
}

impl Timeline {
    /// The newest page again: it replaces what it covers, and older sessions already here stay.
    pub fn refresh(&mut self, page: TimelinePage) {
        let known: HashSet<&str> = page.sessions.iter().map(|s| s.id.as_str()).collect();
        let older: Vec<PastSession> = match &page.next_before {
            // Both are the daemon's own UTC times, so they compare as text.
            Some(before) => {
                self.sessions.drain(..).filter(|s| s.updated_at.as_str() < before.as_str() && !known.contains(s.id.as_str())).collect()
            }
            None => Vec::new(),
        };
        if older.is_empty() {
            self.next_before = page.next_before;
        }
        self.sessions = page.sessions;
        self.sessions.extend(older);
    }

    /// The page after the last one.
    pub fn extend(&mut self, page: TimelinePage) {
        let known: HashSet<String> = self.sessions.iter().map(|s| s.id.clone()).collect();
        self.sessions.extend(page.sessions.into_iter().filter(|s| !known.contains(&s.id)));
        // The same place again would go on for ever.
        self.next_before = page.next_before.filter(|b| self.next_before.as_ref() != Some(b));
    }

    /// Whether there was such a session.
    pub fn forget(&mut self, id: &str) -> bool {
        let before = self.sessions.len();
        self.sessions.retain(|s| s.id != id);
        self.sessions.len() != before
    }

    pub fn toggle(&mut self, id: &str) {
        if !self.open.remove(id) {
            self.open.insert(id.to_string());
        }
    }

    /// The rows name another day than today "Today".
    pub fn outdated(&self, now: i64) -> bool {
        !self.rows.is_empty() && self.day != day_of(now)
    }

    /// Lays the rows out; `now` is the local wall clock.
    pub fn lay_out(&mut self, now: i64, clock: &ClockFormat) {
        self.day = day_of(now);
        self.rows.clear();
        let days: Vec<i64> = self.sessions.iter().map(|s| day_of(wall_of(&s.updated_at))).collect();
        let mut top = 0.0;
        let mut rows = Vec::new();
        let mut push = |row: Row, air: f32, h: f32| {
            rows.push(Laid { row, air, top, h: air + h });
            top += air + h;
        };
        let mut start = 0;
        while start < self.sessions.len() {
            let end = days[start..].iter().position(|d| *d != days[start]).map_or(days.len(), |n| start + n);
            // The rest of the last day may still be to come: no sum before it is all here.
            let whole = end < days.len() || self.next_before.is_none();
            let total = if whole { total(&self.sessions[start..end]) } else { String::new() };
            push(Row::Day { label: day_label(days[start], now, clock), total }, if start == 0 { 0.0 } else { DAY_AIR }, DAY_H + 8.0);
            for ix in start..end {
                let s = &self.sessions[ix];
                let began = wall_of(&s.created_at);
                let facts = facts(s);
                // One begun on another day says which.
                let at = if day_of(began) == days[ix] { clock.time(began) } else { clock.short_date(began) };
                let scene = Scene::at(civil_of_wall(began).3);
                let h = TITLE_H + if facts.is_empty() { 0.0 } else { FACTS_H };
                let folds = s.commits.len() > COMMITS + 1;
                let open = self.open.contains(&s.id);
                let listed = if folds && !open { COMMITS } else { s.commits.len() };
                push(Row::Session { ix, start: at, scene, facts }, if ix == start { 0.0 } else { SESSION_AIR }, h);
                for commit in 0..listed {
                    push(Row::Commit { ix, commit }, if commit == 0 { PART_AIR } else { 0.0 }, LINE_H);
                }
                if folds {
                    push(Row::More { ix, hidden: s.commits.len() - listed }, 0.0, LINE_H);
                }
                if !s.pictures.is_empty() {
                    push(Row::Pictures { ix }, PART_AIR + 3.0, THUMB_H);
                }
            }
            start = end;
        }
        self.height = top;
        self.rows = rows;
    }

    /// The rows that show between two heights.
    pub fn between(&self, from: f32, to: f32) -> std::ops::Range<usize> {
        let first = self.rows.partition_point(|r| r.top + r.h <= from);
        let last = self.rows.partition_point(|r| r.top < to);
        first..last.max(first)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::localtime::{test_offset, wall_of_civil};

    fn session(id: &str, created: &str, updated: &str) -> PastSession {
        PastSession {
            id: id.into(),
            title: id.into(),
            created_at: created.into(),
            updated_at: updated.into(),
            active_ms: 600_000.0,
            tokens: Some(PastTokens { input: 100_000.0, output: 20_000.0, cache_read: 900_000.0, partial: false }),
            ..Default::default()
        }
    }

    fn commits(n: usize) -> Vec<PastCommit> {
        (0..n).map(|i| PastCommit { hash: format!("{i:040}"), subject: format!("Change {i}"), ..Default::default() }).collect()
    }

    fn page(sessions: Vec<PastSession>, next: Option<&str>) -> TimelinePage {
        TimelinePage { sessions, next_before: next.map(Into::into) }
    }

    fn laid(sessions: Vec<PastSession>, next: Option<&str>) -> Timeline {
        let mut t = Timeline::default();
        t.refresh(page(sessions, next));
        t.lay_out(wall_of_civil(2026, 12, 22, 16, 0), &ClockFormat::new("HH:mm", false));
        t
    }

    fn days(t: &Timeline) -> Vec<(String, String)> {
        t.rows.iter().filter_map(|r| match &r.row { Row::Day { label, total } => Some((label.clone(), total.clone())), _ => None }).collect()
    }

    #[test]
    fn it_reads_what_the_daemon_sends() {
        let page: TimelinePage = serde_json::from_str(
            r#"{"sessions":[{"id":"a","title":"T","createdAt":"2026-12-21T22:32:33.371Z","updatedAt":"2026-12-21T23:00:59.371Z","activeMs":1146000,"prompts":2,
            "tokens":{"input":1,"output":2,"cacheRead":3,"partial":true},"agents":[{"label":"Codex","provider":"codex"}],
            "commits":[{"hash":"3a82a8f9","subject":"S","at":"2026-12-21T22:41:54.000Z","additions":41,"deletions":0},{"hash":"b","subject":"merge","at":"x"}],
            "pictures":[{"path":"C:\\p.png","at":"x","source":"made","sessionId":"a","sessionTitle":"T"}]},
            {"id":"b","title":"","createdAt":"x","updatedAt":"x","activeMs":0,"prompts":1,"agents":[],"commits":[],"pictures":[]}],"nextBefore":"2026-12-21T22:34:55.000Z"}"#,
        )
        .unwrap();
        assert_eq!(page.sessions[0].commits[1].additions, None);
        assert_eq!(facts(&page.sessions[0]), "19 min  ·  at least 6 tokens  ·  2 commits  ·  Codex");
        assert_eq!(facts(&page.sessions[1]), "", "what isn't known is left out");
        assert!(page.next_before.is_some());
    }

    #[test]
    fn sessions_go_under_the_local_day_they_were_last_used_on() {
        test_offset::with(2 * 3600, || {
            let t = laid(
                vec![
                    session("late", "2026-12-21T22:10:00Z", "2026-12-21T23:00:00Z"), // past midnight here
                    session("eve", "2026-12-21T20:00:00Z", "2026-12-21T21:30:00Z"),
                    session("long", "2026-12-14T08:00:00Z", "2026-12-15T09:00:00Z"),
                    session("old", "2025-11-02T08:00:00Z", "2025-11-02T09:00:00Z"),
                ],
                None,
            );
            let labels: Vec<String> = days(&t).into_iter().map(|d| d.0).collect();
            assert_eq!(labels, ["Today", "Yesterday", "Tuesday 15 December", "Sunday 2 November 2025"]);
            let starts: Vec<(&str, Scene)> =
                t.rows.iter().filter_map(|r| match &r.row { Row::Session { start, scene, .. } => Some((start.as_str(), *scene)), _ => None }).collect();
            assert_eq!(starts[0], ("00:10", Scene::Night));
            assert_eq!(starts[1], ("22:00", Scene::at(22)));
            assert_eq!(starts[2].0, "14 Dec", "begun on another day");
        });
    }

    #[test]
    fn a_day_sums_up_what_is_known() {
        test_offset::with(0, || {
            let mut part = session("b", "2026-12-22T08:00:00Z", "2026-12-22T09:00:00Z");
            part.tokens.as_mut().unwrap().partial = true;
            part.commits = commits(1);
            let whole = session("a", "2026-12-22T10:00:00Z", "2026-12-22T11:00:00Z");
            let mut unknown = whole.clone();
            unknown.tokens = None;
            assert_eq!(total(&[whole.clone(), whole.clone()]), "20 min  ·  2m tokens");
            assert_eq!(total(&[whole.clone(), part.clone()]), "20 min  ·  at least 2m tokens  ·  1 commit");
            assert_eq!(total(&[whole.clone(), unknown]), "20 min  ·  at least 1m tokens");
            // While more of its last day may come, that day has no sum yet.
            let early = session("c", "2026-12-21T08:00:00Z", "2026-12-21T09:00:00Z");
            let t = laid(vec![whole, early], Some("2026-12-21T09:00:00Z"));
            assert_eq!(days(&t).iter().map(|d| d.1.is_empty()).collect::<Vec<_>>(), [false, true]);
        });
    }

    #[test]
    fn times_read_naturally() {
        let t = |min: f64| time_spent(min * 60_000.0);
        assert_eq!(t(0.0), None);
        assert_eq!(t(0.3).unwrap(), "under a minute");
        assert_eq!((t(38.0).unwrap(), t(120.0).unwrap(), t(125.0).unwrap()), ("38 min".into(), "2 h".into(), "2 h 5 min".into()));
    }

    #[test]
    fn many_commits_are_folded() {
        let count = |n: usize, open: bool| {
            let mut s = session("a", "2026-12-22T08:00:00Z", "2026-12-22T09:00:00Z");
            s.commits = commits(n);
            let mut t = Timeline::default();
            t.refresh(page(vec![s], None));
            if open {
                t.toggle("a");
            }
            t.lay_out(wall_of_civil(2026, 12, 22, 16, 0), &ClockFormat::new("HH:mm", false));
            let listed = t.rows.iter().filter(|r| matches!(r.row, Row::Commit { .. })).count();
            let fold = t.rows.iter().find_map(|r| match r.row { Row::More { hidden, .. } => Some(hidden), _ => None });
            (listed, fold)
        };
        assert_eq!(count(3, false), (3, None));
        assert_eq!(count(4, false), (4, None), "a fold for one commit takes as much room as the commit");
        assert_eq!(count(9, false), (3, Some(6)));
        assert_eq!(count(9, true), (9, Some(0)));
    }

    #[test]
    fn pages_join_without_doubles() {
        let at = |id: &str, d: u32| session(id, "2026-12-01T00:00:00Z", &format!("2026-12-{d:02}T09:00:00Z"));
        let mut t = Timeline::default();
        t.refresh(page(vec![at("a", 20), at("b", 19)], Some("2026-12-19T09:00:00Z")));
        t.extend(page(vec![at("b", 19), at("c", 18), at("d", 17)], Some("2026-12-17T09:00:00Z")));
        let ids = |t: &Timeline| t.sessions.iter().map(|s| s.id.clone()).collect::<String>();
        assert_eq!(ids(&t), "abcd");
        // Back later: `c` was used again, `b` is gone, and what is older stays.
        t.refresh(page(vec![at("c", 21), at("a", 20)], Some("2026-12-18T12:00:00Z")));
        assert_eq!(ids(&t), "cad");
        assert_eq!(t.next_before.as_deref(), Some("2026-12-17T09:00:00Z"), "still from the oldest one on");
        t.extend(page(vec![], Some("2026-12-17T09:00:00Z")));
        assert_eq!(t.next_before, None, "a page that leads nowhere is the last");
        t.refresh(page(vec![at("e", 22)], None));
        assert_eq!(ids(&t), "e");
    }

    #[test]
    fn only_the_rows_in_view_are_found() {
        let many: Vec<PastSession> = (0..400).map(|i| {
            let day = 28 - i / 15;
            session(&format!("s{i}"), "2026-11-01T08:00:00Z", &format!("2026-11-{day:02}T09:00:00Z"))
        }).collect();
        let t = laid(many, None);
        assert!(t.rows.windows(2).all(|w| (w[0].top + w[0].h - w[1].top).abs() < 0.01), "no gaps");
        let (from, to) = (t.height / 2.0, t.height / 2.0 + 900.0);
        let seen = t.between(from, to);
        assert!(seen.len() < 40);
        assert!(t.rows[seen.start].top <= from && t.rows[seen.end - 1].top + t.rows[seen.end - 1].h >= to);
        assert_eq!(t.between(-500.0, 10.0), 0..1);
        assert!(t.between(t.height + 10.0, t.height + 900.0).is_empty());
    }
}
