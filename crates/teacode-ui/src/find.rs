//! Find in the conversation (Ctrl+F): where a query occurs in a block's text,
//! and the finder's state, which the selection model holds so every
//! [`crate::selection::SelectableText`] can paint its matches.

use std::collections::HashMap;
use std::ops::Range;

use gpui::SharedString;

/// Byte ranges of the non-overlapping occurrences of `query` in `text`, in
/// order. Without `case_sensitive`, letters match whatever their case.
pub fn find_in(text: &str, query: &str, case_sensitive: bool) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    if query.is_empty() || text.is_empty() {
        return out;
    }
    if case_sensitive {
        let mut at = 0;
        while let Some(i) = text[at..].find(query) {
            out.push(at + i..at + i + query.len());
            at += i + query.len();
        }
        return out;
    }
    // Fast path: ASCII on both sides folds byte for byte.
    if text.is_ascii() && query.is_ascii() {
        let (t, q) = (text.as_bytes(), query.as_bytes());
        let mut i = 0;
        while i + q.len() <= t.len() {
            if t[i..i + q.len()].eq_ignore_ascii_case(q) {
                out.push(i..i + q.len());
                i += q.len();
            } else {
                i += 1;
            }
        }
        return out;
    }
    let folded: Vec<char> = query.chars().flat_map(char::to_lowercase).collect();
    let starts: Vec<usize> = text.char_indices().map(|(i, _)| i).collect();
    let mut s = 0;
    while s < starts.len() {
        let mut want = folded.iter();
        let mut end = None;
        let mut pending: Vec<char> = Vec::new();
        for (i, c) in text[starts[s]..].char_indices() {
            pending.extend(c.to_lowercase());
            let mut ok = true;
            for p in pending.drain(..) {
                match want.next() {
                    Some(w) if *w == p => {}
                    _ => {
                        ok = false;
                        break;
                    }
                }
            }
            if !ok {
                break;
            }
            if want.len() == 0 {
                end = Some(starts[s] + i + c.len_utf8());
                break;
            }
        }
        match end {
            Some(e) => {
                out.push(starts[s]..e);
                s = starts.partition_point(|&b| b < e);
            }
            None => s += 1,
        }
    }
    out
}

/// One match: the block (selection key) it is in, and where.
#[derive(Clone, Debug, PartialEq)]
pub struct FindMatch {
    pub key: SharedString,
    pub range: Range<usize>,
}

/// The open finder's results, shared with the text blocks that paint them.
#[derive(Default)]
pub struct FindState {
    pub query: String,
    pub case_sensitive: bool,
    /// The conversation pane searched.
    pub pane: SharedString,
    pub matches: Vec<FindMatch>,
    pub current: Option<usize>,
    /// Ranges per block key, with whether each is the current match.
    by_key: HashMap<SharedString, Vec<(Range<usize>, bool)>>,
    /// What the matches were found in (see `SelectionModel::find_signature`).
    pub signature: u64,
    /// Scrolling to the current match still has to happen (attempts left).
    pub reveal: u8,
    /// The query just changed: start from the first match at or below the view.
    pub from_view: bool,
}

impl FindState {
    /// Sets the matches, keeping the current one when it still exists (else
    /// the nearest after it).
    pub fn set_matches(&mut self, matches: Vec<FindMatch>) {
        let keep = self.current.and_then(|c| self.matches.get(c)).cloned();
        self.current = if matches.is_empty() {
            None
        } else {
            Some(match keep {
                Some(k) => matches.iter().position(|m| *m == k).unwrap_or(0),
                None => 0,
            })
        };
        self.matches = matches;
        self.rebuild();
    }

    /// Moves to the next (or previous) match, wrapping round.
    pub fn step(&mut self, forward: bool) {
        let n = self.matches.len();
        if n == 0 {
            self.current = None;
            return;
        }
        self.current = Some(match self.current {
            None => 0,
            Some(c) if forward => (c + 1) % n,
            Some(c) => (c + n - 1) % n,
        });
        self.rebuild();
    }

    /// Makes match `ix` the current one.
    pub fn set_current(&mut self, ix: usize) {
        if ix < self.matches.len() {
            self.current = Some(ix);
            self.rebuild();
        }
    }

    fn rebuild(&mut self) {
        self.by_key.clear();
        for (i, m) in self.matches.iter().enumerate() {
            self.by_key.entry(m.key.clone()).or_default().push((m.range.clone(), Some(i) == self.current));
        }
    }

    pub fn ranges_for(&self, key: &str) -> Option<&[(Range<usize>, bool)]> {
        self.by_key.get(key).map(Vec::as_slice)
    }

    /// "3/17", "0/0" style counter text.
    pub fn counter(&self) -> String {
        match self.current {
            Some(c) => format!("{}/{}", c + 1, self.matches.len()),
            None => format!("0/{}", self.matches.len()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_occurrences() {
        assert_eq!(find_in("abcabc", "bc", true), vec![1..3, 4..6]);
        assert_eq!(find_in("aaaa", "aa", true), vec![0..2, 2..4]);
        assert_eq!(find_in("Hello hello HELLO", "hello", false), vec![0..5, 6..11, 12..17]);
        assert_eq!(find_in("Hello hello", "hello", true), vec![6..11]);
        assert!(find_in("abc", "", false).is_empty());
        assert!(find_in("", "a", false).is_empty());
    }

    #[test]
    fn folds_case_beyond_ascii() {
        let t = "Straße STRASSE Ünïcode ünïcode";
        assert_eq!(find_in(t, "ünïcode", false).len(), 2);
        let r = &find_in(t, "ÜNÏ", false)[0];
        assert_eq!(&t[r.clone()], "Ünï");
        assert_eq!(find_in("日本語の日本", "日本", false), vec![0..6, 12..18]);
    }

    #[test]
    fn steps_and_counts() {
        let mut f = FindState::default();
        assert_eq!(f.counter(), "0/0");
        let m = |k: &str, r: Range<usize>| FindMatch { key: k.to_string().into(), range: r };
        f.set_matches(vec![m("a", 0..1), m("a", 3..4), m("b", 0..2)]);
        assert_eq!(f.counter(), "1/3");
        f.step(false);
        assert_eq!(f.counter(), "3/3");
        assert_eq!(f.ranges_for("b"), Some(&[(0..2, true)][..]));
        f.step(true);
        assert_eq!(f.counter(), "1/3");
        // The current match survives a refresh that keeps it.
        f.step(true);
        f.set_matches(vec![m("z", 0..1), m("a", 0..1), m("a", 3..4)]);
        assert_eq!(f.counter(), "3/3");
        f.set_matches(vec![]);
        assert_eq!(f.counter(), "0/0");
    }
}
