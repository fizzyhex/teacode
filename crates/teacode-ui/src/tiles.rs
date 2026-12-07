//! Tab tiling: a two-level layout of columns, each a vertical stack of panes.
//!
//! The model is pure data. It knows nothing about GPUI, so the drop logic can
//! be simulated ahead of time: the drop preview is the *result* of a drop,
//! computed by applying it to a clone and reading back the landing rect.

/// Where a dragged tab lands relative to the pane under the pointer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Zone {
    Left,
    Right,
    Top,
    Bottom,
    /// Take over the pane (swap with it when the dragged tab is already tiled).
    Center,
    /// A new full-height column at the far left / right of the workspace.
    EdgeLeft,
    EdgeRight,
}

pub const MAX_COLUMNS: usize = 4;
pub const MAX_ROWS: usize = 3;

/// A rect in workspace fractions: x, y, w, h all in 0..=1.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frac {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Frac {
    pub const FULL: Frac = Frac { x: 0.0, y: 0.0, w: 1.0, h: 1.0 };

    pub fn lerp(self, to: Frac, t: f32) -> Frac {
        let l = |a: f32, b: f32| a + (b - a) * t;
        Frac { x: l(self.x, to.x), y: l(self.y, to.y), w: l(self.w, to.w), h: l(self.h, to.h) }
    }

    pub fn distance(self, to: Frac) -> f32 {
        (self.x - to.x).abs().max((self.y - to.y).abs()).max((self.w - to.w).abs()).max((self.h - to.h).abs())
    }

    /// A smaller rect with the same centre, for entrances that grow in place.
    pub fn shrunk(self, scale: f32) -> Frac {
        let (w, h) = (self.w * scale, self.h * scale);
        Frac { x: self.x + (self.w - w) / 2.0, y: self.y + (self.h - h) / 2.0, w, h }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Slot<T> {
    pub tab: T,
    pub weight: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Column<T> {
    pub slots: Vec<Slot<T>>,
    pub weight: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Layout<T> {
    pub columns: Vec<Column<T>>,
}

/// A divider between two neighbouring panes, addressed for resizing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Divider {
    /// Between column `i` and `i + 1`.
    Column(usize),
    /// Inside column `col`, between row `i` and `i + 1`.
    Row { col: usize, i: usize },
}

impl<T: Clone + PartialEq> Layout<T> {
    pub fn single(tab: T) -> Self {
        Layout { columns: vec![Column { slots: vec![Slot { tab, weight: 1.0 }], weight: 1.0 }] }
    }

    pub fn len(&self) -> usize {
        self.columns.iter().map(|c| c.slots.len()).sum()
    }

    pub fn is_split(&self) -> bool {
        self.len() > 1
    }

    pub fn tabs(&self) -> impl Iterator<Item = &T> {
        self.columns.iter().flat_map(|c| c.slots.iter().map(|s| &s.tab))
    }

    pub fn contains(&self, tab: &T) -> bool {
        self.position(tab).is_some()
    }

    pub fn position(&self, tab: &T) -> Option<(usize, usize)> {
        self.columns.iter().enumerate().find_map(|(ci, c)| {
            c.slots.iter().position(|s| &s.tab == tab).map(|ri| (ci, ri))
        })
    }

    /// Removes `tab`, collapsing its column if it empties. Returns where it was.
    pub fn remove(&mut self, tab: &T) -> Option<(usize, usize)> {
        let (ci, ri) = self.position(tab)?;
        self.columns[ci].slots.remove(ri);
        if self.columns[ci].slots.is_empty() {
            self.columns.remove(ci);
        }
        Some((ci, ri))
    }

    pub fn replace(&mut self, old: &T, new: T) -> bool {
        match self.position(old) {
            Some((ci, ri)) => {
                self.columns[ci].slots[ri].tab = new;
                true
            }
            None => false,
        }
    }

    /// The pane nearest to `(ci, ri)`, used to hand focus on after a close.
    pub fn nearest(&self, ci: usize, ri: usize) -> Option<&T> {
        let col = self.columns.get(ci.min(self.columns.len().checked_sub(1)?))?;
        col.slots.get(ri.min(col.slots.len().checked_sub(1)?)).map(|s| &s.tab)
    }

    /// Whether dropping `tab` on `target` at `zone` would change anything.
    #[cfg(test)]
    pub fn accepts(&self, tab: &T, target: &T, zone: Zone) -> bool {
        let mut probe = self.clone();
        if !probe.apply_drop(tab.clone(), target, zone) {
            return false;
        }
        !self.same_screen(&probe)
    }

    /// Whether two layouts put the same tabs in the same places. Compares what's
    /// on screen, not raw weights: re-inserting a pane where it already is
    /// rescales weights without changing any rect.
    pub fn same_screen(&self, other: &Self) -> bool {
        let (a, b) = (self.rects(), other.rects());
        a.len() == b.len() && a.iter().zip(&b).all(|((ta, ra), (tb, rb))| ta == tb && ra.distance(*rb) <= 1e-4)
    }

    /// Moves (or brings in) `tab` next to `target`. Returns false when the drop
    /// is a no-op or would exceed the grid limits.
    pub fn apply_drop(&mut self, tab: T, target: &T, zone: Zone) -> bool {
        if !self.contains(target) {
            return false;
        }
        match zone {
            Zone::Center => {
                if &tab == target {
                    return false;
                }
                match self.position(&tab) {
                    // Already tiled: trade places.
                    Some((sc, sr)) => {
                        let (tc, tr) = self.position(target).unwrap();
                        let moved = self.columns[sc].slots[sr].tab.clone();
                        self.columns[sc].slots[sr].tab = self.columns[tc].slots[tr].tab.clone();
                        self.columns[tc].slots[tr].tab = moved;
                    }
                    None => {
                        self.replace(target, tab);
                    }
                }
                true
            }
            Zone::Left | Zone::Right | Zone::EdgeLeft | Zone::EdgeRight => {
                if &tab == target && matches!(zone, Zone::Left | Zone::Right) {
                    return false;
                }
                let mut next = self.clone();
                next.remove(&tab);
                if next.columns.is_empty() {
                    return false;
                }
                if next.columns.len() >= MAX_COLUMNS {
                    return false;
                }
                let at = match zone {
                    Zone::EdgeLeft => 0,
                    Zone::EdgeRight => next.columns.len(),
                    _ => {
                        let (tc, _) = next.position(target).unwrap();
                        if zone == Zone::Left { tc } else { tc + 1 }
                    }
                };
                // The newcomer takes half of its neighbour's share, so the rest of
                // the layout keeps its proportions.
                let donor = match zone {
                    Zone::Left | Zone::Right => next.position(target).unwrap().0,
                    _ => at.min(next.columns.len() - 1),
                };
                let half = next.columns[donor].weight / 2.0;
                next.columns[donor].weight = half;
                next.columns.insert(at, Column { slots: vec![Slot { tab, weight: 1.0 }], weight: half });
                *self = next;
                true
            }
            Zone::Top | Zone::Bottom => {
                if &tab == target {
                    return false;
                }
                let mut next = self.clone();
                next.remove(&tab);
                let (tc, tr) = next.position(target).unwrap();
                if next.columns[tc].slots.len() >= MAX_ROWS {
                    return false;
                }
                let half = next.columns[tc].slots[tr].weight / 2.0;
                next.columns[tc].slots[tr].weight = half;
                let at = if zone == Zone::Top { tr } else { tr + 1 };
                next.columns[tc].slots.insert(at, Slot { tab, weight: half });
                *self = next;
                true
            }
        }
    }

    /// Each pane's rect in workspace fractions, in reading order.
    pub fn rects(&self) -> Vec<(T, Frac)> {
        let total: f32 = self.columns.iter().map(|c| c.weight.max(0.0)).sum::<f32>().max(f32::EPSILON);
        let mut out = Vec::with_capacity(self.len());
        let mut x = 0.0;
        for col in &self.columns {
            let w = col.weight.max(0.0) / total;
            let col_total: f32 = col.slots.iter().map(|s| s.weight.max(0.0)).sum::<f32>().max(f32::EPSILON);
            let mut y = 0.0;
            for slot in &col.slots {
                let h = slot.weight.max(0.0) / col_total;
                out.push((slot.tab.clone(), Frac { x, y, w, h }));
                y += h;
            }
            x += w;
        }
        out
    }

    pub fn rect_of(&self, tab: &T) -> Option<Frac> {
        self.rects().into_iter().find(|(t, _)| t == tab).map(|(_, r)| r)
    }

    /// Every resizable divider with its position: (divider, along, start, len)
    /// where `along` is the x (column) or y (row) of the line, and `start`/`len`
    /// span the perpendicular axis.
    pub fn dividers(&self) -> Vec<(Divider, Frac)> {
        let rects = self.rects();
        let mut out = Vec::new();
        let mut idx = 0;
        for (ci, col) in self.columns.iter().enumerate() {
            let first = rects[idx].1;
            if ci + 1 < self.columns.len() {
                out.push((Divider::Column(ci), Frac { x: first.x + first.w, y: 0.0, w: 0.0, h: 1.0 }));
            }
            for ri in 0..col.slots.len() {
                let r = rects[idx + ri].1;
                if ri + 1 < col.slots.len() {
                    out.push((Divider::Row { col: ci, i: ri }, Frac { x: r.x, y: r.y + r.h, w: r.w, h: 0.0 }));
                }
            }
            idx += col.slots.len();
        }
        out
    }

    /// Moves a divider so it sits at `at` (a workspace fraction along its axis),
    /// keeping each neighbour at least `min` (also a fraction) wide or tall.
    pub fn drag_divider(&mut self, divider: Divider, at: f32, min_x: f32, min_y: f32) {
        match divider {
            Divider::Column(i) => {
                if i + 1 >= self.columns.len() {
                    return;
                }
                let total: f32 = self.columns.iter().map(|c| c.weight).sum();
                let start: f32 = self.columns[..i].iter().map(|c| c.weight).sum::<f32>() / total;
                let end: f32 = self.columns[..=i + 1].iter().map(|c| c.weight).sum::<f32>() / total;
                let f = clamp_span(at, start + min_x, end - min_x);
                self.columns[i].weight = (f - start) * total;
                self.columns[i + 1].weight = (end - f) * total;
            }
            Divider::Row { col, i } => {
                let Some(c) = self.columns.get_mut(col) else { return };
                if i + 1 >= c.slots.len() {
                    return;
                }
                let total: f32 = c.slots.iter().map(|s| s.weight).sum();
                let start: f32 = c.slots[..i].iter().map(|s| s.weight).sum::<f32>() / total;
                let end: f32 = c.slots[..=i + 1].iter().map(|s| s.weight).sum::<f32>() / total;
                let f = clamp_span(at, start + min_y, end - min_y);
                c.slots[i].weight = (f - start) * total;
                c.slots[i + 1].weight = (end - f) * total;
            }
        }
    }

    /// Evens out the panes either side of a divider (double-click).
    pub fn equalize(&mut self, divider: Divider) {
        match divider {
            Divider::Column(_) => self.columns.iter_mut().for_each(|c| c.weight = 1.0),
            Divider::Row { col, .. } => {
                if let Some(c) = self.columns.get_mut(col) {
                    c.slots.iter_mut().for_each(|s| s.weight = 1.0);
                }
            }
        }
    }
}

fn clamp_span(v: f32, lo: f32, hi: f32) -> f32 {
    if lo > hi { (lo + hi) / 2.0 } else { v.clamp(lo, hi) }
}

/// Picks the drop zone for a pointer at `(u, v)` (fractions inside a pane of
/// `w`×`h` px). Edges win within a band; the middle takes the pane over.
/// Splits that would leave a half narrower than `min_px` are not offered.
pub fn zone_at(u: f32, v: f32, w: f32, h: f32, min_px: f32) -> Zone {
    const BAND: f32 = 0.3;
    let can_x = w >= min_px * 2.0;
    let can_y = h >= min_px * 2.0 * 0.6;
    let mut best: Option<(f32, Zone)> = None;
    let mut offer = |d: f32, z: Zone, ok: bool| {
        if ok && d < BAND && best.map_or(true, |(bd, _)| d < bd) {
            best = Some((d, z));
        }
    };
    // Normalise by aspect so a wide pane doesn't make its side bands huge.
    let sx = (w / h.max(1.0)).clamp(0.6, 1.6).sqrt();
    offer(u * sx, Zone::Left, can_x);
    offer((1.0 - u) * sx, Zone::Right, can_x);
    offer(v / sx, Zone::Top, can_y);
    offer((1.0 - v) / sx, Zone::Bottom, can_y);
    best.map_or(Zone::Center, |(_, z)| z)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(l: &Layout<&'static str>) -> Vec<Vec<&'static str>> {
        l.columns.iter().map(|c| c.slots.iter().map(|s| s.tab).collect()).collect()
    }

    #[test]
    fn split_right_halves_the_target() {
        let mut l = Layout::single("chat");
        assert!(l.apply_drop("term", &"chat", Zone::Right));
        assert_eq!(ids(&l), vec![vec!["chat"], vec!["term"]]);
        let r = l.rect_of(&"term").unwrap();
        assert!((r.x - 0.5).abs() < 1e-5 && (r.w - 0.5).abs() < 1e-5);
    }

    #[test]
    fn moving_a_tiled_tab_rebalances_and_never_duplicates() {
        let mut l = Layout::single("chat");
        l.apply_drop("a", &"chat", Zone::Right);
        l.apply_drop("b", &"a", Zone::Bottom);
        assert_eq!(ids(&l), vec![vec!["chat"], vec!["a", "b"]]);
        l.apply_drop("b", &"chat", Zone::Left);
        assert_eq!(ids(&l), vec![vec!["b"], vec!["chat"], vec!["a"]]);
        assert_eq!(l.len(), 3);
    }

    #[test]
    fn centre_swaps_tiled_tabs_and_replaces_untiled_ones() {
        let mut l = Layout::single("chat");
        l.apply_drop("a", &"chat", Zone::Right);
        l.apply_drop("a", &"chat", Zone::Center);
        assert_eq!(ids(&l), vec![vec!["a"], vec!["chat"]]);
        l.apply_drop("z", &"a", Zone::Center);
        assert_eq!(ids(&l), vec![vec!["z"], vec!["chat"]]);
    }

    #[test]
    fn noop_drops_are_rejected() {
        let mut l = Layout::single("chat");
        assert!(!l.accepts(&"chat", &"chat", Zone::Right));
        assert!(!l.accepts(&"chat", &"chat", Zone::Center));
        l.apply_drop("a", &"chat", Zone::Right);
        // Dropping `a` on chat's right edge is where it already is.
        assert!(!l.accepts(&"a", &"chat", Zone::Right));
        assert!(l.accepts(&"a", &"chat", Zone::Left));
    }

    #[test]
    fn limits_cap_columns_and_rows() {
        let mut l = Layout::single("0");
        for t in ["1", "2", "3"] {
            assert!(l.apply_drop(t, &"0", Zone::EdgeRight));
        }
        assert!(!l.apply_drop("4", &"0", Zone::EdgeRight));
        assert!(l.apply_drop("4", &"0", Zone::Bottom));
        assert!(l.apply_drop("5", &"0", Zone::Bottom));
        assert!(!l.apply_drop("6", &"0", Zone::Bottom));
    }

    #[test]
    fn remove_collapses_and_reports_nearest() {
        let mut l = Layout::single("chat");
        l.apply_drop("a", &"chat", Zone::Right);
        l.apply_drop("b", &"a", Zone::Bottom);
        let (ci, ri) = l.remove(&"a").unwrap();
        assert_eq!(l.nearest(ci, ri), Some(&"b"));
        l.remove(&"b");
        assert_eq!(ids(&l), vec![vec!["chat"]]);
        assert!(!l.is_split());
    }

    #[test]
    fn divider_drag_respects_minimums() {
        let mut l = Layout::single("chat");
        l.apply_drop("a", &"chat", Zone::Right);
        l.drag_divider(Divider::Column(0), 0.02, 0.2, 0.2);
        let r = l.rect_of(&"chat").unwrap();
        assert!((r.w - 0.2).abs() < 1e-4);
        l.equalize(Divider::Column(0));
        assert!((l.rect_of(&"chat").unwrap().w - 0.5).abs() < 1e-4);
    }

    #[test]
    fn zones_prefer_edges_and_respect_min_size() {
        assert_eq!(zone_at(0.05, 0.5, 1000.0, 800.0, 240.0), Zone::Left);
        assert_eq!(zone_at(0.95, 0.5, 1000.0, 800.0, 240.0), Zone::Right);
        assert_eq!(zone_at(0.5, 0.97, 1000.0, 800.0, 240.0), Zone::Bottom);
        assert_eq!(zone_at(0.5, 0.5, 1000.0, 800.0, 240.0), Zone::Center);
        // Too narrow to split sideways: the side band falls through to centre.
        assert_eq!(zone_at(0.05, 0.5, 300.0, 800.0, 240.0), Zone::Center);
    }
}
