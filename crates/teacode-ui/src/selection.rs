//! Browser-style text selection for read-only content.
//!
//! Every piece of selectable text is a [`SelectableText`] element registered
//! with a shared [`SelectionModel`] under a stable key, in document order.
//! A selection is an (anchor, head) pair of `(key, byte offset)` points, so it
//! can span many blocks (paragraphs, code blocks, messages) exactly like a web
//! page, survives re-renders while content streams in, and copies as plain text.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ops::Range;
use std::rc::Rc;

use gpui::{
    canvas, fill, point, px, size, AnyTooltip, App, AvailableSpace, BorderStyle, Bounds, CursorStyle, DispatchPhase,
    Element, ElementId, EntityId, FocusHandle, FontStyle, FontWeight, GlobalElementId, Hitbox,
    HitboxBehavior, Hsla, InspectorElementId, IntoElement, LayoutId, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, Point, SharedString, Size, StrikethroughStyle, Style, Styled,
    TextAlign, TextRun, TextStyle, TransformationMatrix, UnderlineStyle, WhiteSpace, Window, WrappedLine,
};

use crate::theme::{colors, tint, MONO_FONT};
use crate::widgets::Scrollable;

// ---------------------------------------------------------------------------
// Shared line geometry (also used by the text input)
// ---------------------------------------------------------------------------

/// Shaped, wrapped lines plus the bounds they were painted at.
pub struct TextLines {
    pub lines: Vec<WrappedLine>,
    pub line_height: Pixels,
    pub bounds: Bounds<Pixels>,
}

impl TextLines {
    pub fn len(&self) -> usize {
        let n = self.lines.len();
        self.lines.iter().map(|l| l.len()).sum::<usize>() + n.saturating_sub(1)
    }

    /// Closest byte offset for a window-space point (clamped into the text).
    pub fn index_for_point(&self, p: Point<Pixels>) -> usize {
        if p.y < self.bounds.top() {
            return 0;
        }
        let mut y = self.bounds.top();
        let mut start = 0;
        let last = self.lines.len().saturating_sub(1);
        for (i, line) in self.lines.iter().enumerate() {
            let h = line.size(self.line_height).height;
            if p.y < y + h || i == last {
                if i == last && p.y >= y + h {
                    return start + line.len();
                }
                let local_y = (p.y - y).max(px(0.)).min(h - px(1.));
                let local = point(p.x - self.bounds.left(), local_y);
                return start
                    + match line.closest_index_for_position(local, self.line_height) {
                        Ok(ix) | Err(ix) => ix.min(line.len()),
                    };
            }
            y += h;
            start += line.len() + 1;
        }
        self.len()
    }

    /// Window-space top-left of the glyph at `index`.
    pub fn position_for_index(&self, index: usize) -> Point<Pixels> {
        let mut y = self.bounds.top();
        let mut start = 0;
        for line in &self.lines {
            let end = start + line.len();
            if index <= end {
                let local = line
                    .position_for_index(index - start, self.line_height)
                    .unwrap_or_default();
                return point(self.bounds.left() + local.x, y + local.y);
            }
            y += line.size(self.line_height).height;
            start = end + 1;
        }
        point(self.bounds.left(), y)
    }

    /// Rectangles covering `range`, browser-style: partial first/last rows,
    /// full-width middle rows, and a small tail where a newline is selected.
    pub fn selection_rects(&self, range: Range<usize>) -> Vec<Bounds<Pixels>> {
        let mut out = Vec::new();
        let lh = self.line_height;
        let width = self.bounds.size.width;
        let mut y = self.bounds.top();
        let mut start = 0;
        for line in &self.lines {
            let end = start + line.len();
            let a = range.start.max(start);
            let b = range.end.min(end);
            let takes_newline = range.start <= end && range.end > end;
            if a < b || (takes_newline && a <= end) {
                let pa = line.position_for_index(a - start, lh).unwrap_or_default();
                let pb = line.position_for_index(b - start, lh).unwrap_or_default();
                let tail = if takes_newline { px(6.) } else { px(0.) };
                let left = self.bounds.left();
                if pa.y == pb.y {
                    out.push(Bounds::from_corners(
                        point(left + pa.x, y + pa.y),
                        point(left + pb.x + tail, y + pa.y + lh),
                    ));
                } else {
                    out.push(Bounds::from_corners(
                        point(left + pa.x, y + pa.y),
                        point(left + width, y + pa.y + lh),
                    ));
                    if pb.y > pa.y + lh {
                        out.push(Bounds::from_corners(
                            point(left, y + pa.y + lh),
                            point(left + width, y + pb.y),
                        ));
                    }
                    out.push(Bounds::from_corners(
                        point(left, y + pb.y),
                        point(left + pb.x + tail, y + pb.y + lh),
                    ));
                }
            }
            y += line.size(lh).height;
            start = end + 1;
        }
        out
    }

    /// Rounded, padded chips behind inline tokens (mentions, files, media),
    /// painted under the selection and glyphs. Each chip is its accent at a
    /// low alpha with a faint edge, so tokens read as objects rather than
    /// highlighted text.
    /// A chip's rows. A token starting right at a soft wrap is drawn on the
    /// next row, but its start index also names the end of the row before:
    /// drop that empty sliver. Chip tokens start with an ASCII sigil (`@`, `$`, `[`).
    /// The index of the character after the one at `index`.
    fn next_char(&self, index: usize) -> usize {
        let mut start = 0;
        for line in &self.lines {
            let end = start + line.len();
            if index < end {
                let local = index - start;
                let step = line.text.get(local..).and_then(|s| s.chars().next()).map_or(1, char::len_utf8);
                return index + step;
            }
            start = end + 1;
        }
        index + 1
    }

    fn chip_rects(&self, range: Range<usize>) -> Vec<Bounds<Pixels>> {
        let mut rects = self.selection_rects(range.clone());
        if rects.len() > 1 && range.len() > 1 {
            let second_glyph = self.position_for_index(self.next_char(range.start));
            if second_glyph.y >= rects[0].bottom() - px(0.5) {
                rects.remove(0);
            }
        }
        rects
    }

    pub fn paint_chips(&self, window: &mut Window, chips: &[(Range<usize>, Hsla)]) {
        self.paint_chips_with(window, chips, &[], None);
    }

    /// [`Self::paint_chips`], where `dashed[i]` draws chip `i` with a dashed
    /// edge (a file chip whose file isn't there any more) and chip `hot`, the
    /// one under the pointer, a shade stronger.
    pub fn paint_chips_with(&self, window: &mut Window, chips: &[(Range<usize>, Hsla)], dashed: &[bool], hot: Option<usize>) {
        let mut rects: Vec<(Bounds<Pixels>, Hsla, bool, bool)> = chips
            .iter()
            .enumerate()
            .flat_map(|(i, (range, accent))| {
                let d = dashed.get(i).copied().unwrap_or(false);
                let h = hot == Some(i);
                self.chip_rects(range.clone()).into_iter().map(move |r| (r, *accent, d, h))
            })
            .collect();
        rects.sort_by(|a, b| (a.0.top(), a.0.left()).partial_cmp(&(b.0.top(), b.0.left())).unwrap_or(std::cmp::Ordering::Equal));
        // Chips a single space apart would touch at full padding: share the gap.
        let pad_between = |l: &Bounds<Pixels>, r: &Bounds<Pixels>| {
            if l.top() != r.top() {
                return CHIP_PAD_X;
            }
            ((r.left() - l.right() - CHIP_GAP) / 2.).clamp(px(0.), CHIP_PAD_X)
        };
        for (i, (r, accent, dashed, hot)) in rects.iter().enumerate() {
            let left = if i > 0 { pad_between(&rects[i - 1].0, r) } else { CHIP_PAD_X };
            let right = rects.get(i + 1).map(|n| pad_between(r, &n.0)).unwrap_or(CHIP_PAD_X);
            let b = Bounds::from_corners(
                point(r.left() - left, r.top() + px(1.)),
                point(r.right() + right, r.bottom() - px(1.)),
            );
            // A file's chip: its accent is plain white.
            let neutral = accent.s < 0.05 && accent.l > 0.9;
            let (bg, edge) = match (*dashed, *hot, neutral) {
                (true, false, _) => (Hsla { a: 0.06, ..*accent }, Hsla { a: 0.36, ..*accent }),
                (true, true, _) => (Hsla { a: 0.12, ..*accent }, Hsla { a: 0.55, ..*accent }),
                (false, false, true) => (Hsla { a: 0.055, ..*accent }, Hsla { a: 0.12, ..*accent }),
                (false, true, true) => (Hsla { a: 0.105, ..*accent }, Hsla { a: 0.24, ..*accent }),
                (false, false, false) => (Hsla { a: 0.105, ..*accent }, Hsla { a: 0.26, ..*accent }),
                (false, true, false) => (Hsla { a: 0.18, ..*accent }, Hsla { a: 0.42, ..*accent }),
            };
            let mut quad = fill(b, bg).corner_radii(px(4.5)).border_widths(px(1.)).border_color(edge);
            if *dashed {
                quad.border_style = BorderStyle::Dashed;
            }
            window.paint_quad(quad);
        }
    }

    /// Icons drawn in the space their placeholder text leaves (see [`InlineIcon`]),
    /// at the placeholder's left edge and centred on its row.
    pub fn paint_icons(&self, window: &mut Window, cx: &mut App, icons: &[InlineIcon]) {
        for ic in icons {
            // The glyph after the placeholder's first one sits on the row it is drawn on.
            let a = self.position_for_index(ic.at.start);
            let next = self.position_for_index(self.next_char(ic.at.start).min(ic.at.end));
            let top = if next.y > a.y { next.y } else { a.y };
            let x = if next.y > a.y { self.bounds.left() } else { a.x };
            let s = ic.size;
            let origin = point((x + ic.inset).round(), (top + (self.line_height - s) / 2.).round());
            let _ = window.paint_svg(
                Bounds::new(origin, size(s, s)),
                ic.path.clone(),
                None,
                TransformationMatrix::unit(),
                ic.color,
                cx,
            );
        }
    }

    pub fn paint(&self, window: &mut Window, cx: &mut App, backgrounds_only: bool) {
        let mut origin = self.bounds.origin;
        for line in &self.lines {
            if backgrounds_only {
                let _ = line.paint_background(
                    origin,
                    self.line_height,
                    TextAlign::Left,
                    Some(self.bounds),
                    window,
                    cx,
                );
            } else {
                let _ = line.paint(origin, self.line_height, TextAlign::Left, Some(self.bounds), window, cx);
            }
            origin.y += line.size(self.line_height).height;
        }
    }
}

/// Shapes `text` for the measured-layout callback; returns lines and size.
pub fn shape(
    text: &SharedString,
    runs: &[TextRun],
    font_size: Pixels,
    line_height: Pixels,
    wrap_width: Option<Pixels>,
    window: &mut Window,
) -> (Vec<WrappedLine>, Size<Pixels>) {
    let lines: Vec<WrappedLine> = window
        .text_system()
        .shape_text(text.clone(), font_size, runs, wrap_width, None)
        .map(|l| l.into_iter().collect())
        .unwrap_or_default();
    let mut sz = Size::<Pixels>::default();
    for line in &lines {
        let s = line.size(line_height);
        sz.height += s.height;
        sz.width = sz.width.max(s.width).ceil();
    }
    if lines.is_empty() {
        sz.height = line_height;
    }
    (lines, sz)
}

// ---------------------------------------------------------------------------
// Span styling
// ---------------------------------------------------------------------------

#[derive(Clone, Default, Debug)]
pub struct SpanStyle {
    pub color: Option<Hsla>,
    pub background: Option<Hsla>,
    pub weight: Option<FontWeight>,
    pub mono: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
}

/// Builds contiguous runs covering all of `text` from sorted, non-overlapping spans.
pub fn build_runs(text: &str, base: &TextStyle, spans: &[(Range<usize>, SpanStyle)]) -> Vec<TextRun> {
    let mut runs = Vec::new();
    let mut ix = 0;
    for (range, st) in spans {
        if range.start < ix || range.end > text.len() || range.start >= range.end {
            continue;
        }
        if ix < range.start {
            runs.push(base.to_run(range.start - ix));
        }
        let mut run = base.to_run(range.len());
        if let Some(c) = st.color {
            run.color = c;
        }
        run.background_color = st.background;
        if let Some(w) = st.weight {
            run.font.weight = w;
        }
        if st.mono {
            run.font.family = MONO_FONT.into();
        }
        if st.italic {
            run.font.style = FontStyle::Italic;
        }
        if st.underline {
            run.underline = Some(UnderlineStyle {
                color: Some(run.color),
                thickness: px(1.),
                wavy: false,
            });
        }
        if st.strikethrough {
            run.strikethrough = Some(StrikethroughStyle { color: Some(run.color.alpha(0.7)), thickness: px(1.) });
        }
        runs.push(run);
        ix = range.end;
    }
    if ix < text.len() || runs.is_empty() {
        runs.push(base.to_run(text.len() - ix));
    }
    runs
}

// ---------------------------------------------------------------------------
// Selection model
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub struct SelPoint {
    pub key: SharedString,
    pub offset: usize,
}

/// What the pointer was over when the user right-clicked selectable text.
#[derive(Clone, Debug)]
pub struct ContextHit {
    pub key: SharedString,
    pub link: Option<usize>,
}

/// The view scope blocks register into when no other scope is active.
pub const ROOT_SCOPE: &str = "root";

struct Block {
    /// The view that registered it (see [`SelectionModel::begin_scope`]).
    scope: SharedString,
    /// The virtualized list row it belongs to, as `(pane, item)`.
    item: Option<(SharedString, SharedString)>,
    /// Registration sequence: document order within a scope or row.
    seq: u64,
    group: u8,
    text: SharedString,
    lines: Option<Rc<TextLines>>,
}

/// Shared selection state for every [`SelectableText`].
///
/// Blocks come in two kinds. Plain blocks belong to the view that rendered
/// them and are re-registered each time that view renders. Blocks of a
/// virtualized list row persist, with the text they last had, while the row
/// is scrolled out of view and not rendered: a selection can start or end off
/// screen, and Select All covers the whole conversation.
#[derive(Default)]
pub struct SelectionModel {
    pub anchor: Option<SelPoint>,
    pub head: Option<SelPoint>,
    pub dragging: bool,
    pub focus: Option<FocusHandle>,
    pub context_hit: Option<ContextHit>,
    /// The app's root view. A selection change can repaint blocks in any
    /// view, so it notifies this one, which every other view follows.
    pub root_view: Option<EntityId>,
    blocks: HashMap<SharedString, Block>,
    /// Block keys in document order; `None` when it must be rebuilt.
    ordered: RefCell<Option<Rc<Vec<SharedString>>>>,
    scope: SharedString,
    item: Option<(SharedString, SharedString)>,
    seq: u64,
    scope_ranks: HashMap<SharedString, u32>,
    /// Pane rank and row positions, per list pane.
    panes: HashMap<SharedString, (u32, HashMap<SharedString, u32>)>,
    /// Panes ranked since the current scope began.
    panes_ranked: u32,
    pending_link: Option<(SharedString, usize)>,
    hovered_link: Option<(SharedString, usize)>,
    /// When the pointer came to rest on `hovered_link`, and where: its tooltip
    /// (if it has one) shows after [`LINK_TIP_DELAY`] at that spot.
    hovered_at: Option<(std::time::Instant, Point<Pixels>)>,
    /// The open finder (Ctrl+F) and its matches, painted by the blocks.
    pub find: Option<crate::find::FindState>,
}

/// How long the pointer rests on a link before its tooltip shows (as `.tooltip`).
const LINK_TIP_DELAY: std::time::Duration = std::time::Duration::from_millis(500);

pub type SharedSelection = Rc<RefCell<SelectionModel>>;

impl SelectionModel {
    pub fn new_shared() -> SharedSelection {
        Rc::new(RefCell::new(Self::default()))
    }

    /// Called at the start of each app render: re-registers the root view's blocks.
    pub fn begin_frame(&mut self) {
        self.begin_scope(ROOT_SCOPE);
    }

    /// Called when a view starts rendering. Its plain blocks are dropped to be
    /// registered again; its list rows keep their text but forget where they
    /// were painted until they are painted again.
    pub fn begin_scope(&mut self, scope: &'static str) {
        let scope = SharedString::new_static(scope);
        self.blocks.retain(|_, b| b.scope != scope || b.item.is_some());
        for b in self.blocks.values_mut() {
            if b.scope == scope {
                b.lines = None;
            }
        }
        let next = self.scope_ranks.len() as u32;
        self.scope_ranks.entry(scope.clone()).or_insert(next);
        self.scope = scope;
        self.item = None;
        self.panes_ranked = 0;
        self.invalidate_order();
    }

    /// Declares the rows of list `pane`, top to bottom. Blocks of rows that
    /// are gone are dropped.
    pub fn set_pane_items(&mut self, pane: &SharedString, items: impl IntoIterator<Item = SharedString>) {
        let rows: HashMap<SharedString, u32> = items.into_iter().enumerate().map(|(i, k)| (k, i as u32)).collect();
        self.blocks.retain(|_, b| match &b.item {
            Some((p, item)) if p == pane => rows.contains_key(item),
            _ => true,
        });
        let rank = self.panes_ranked;
        self.panes_ranked += 1;
        self.panes.insert(pane.clone(), (rank, rows));
        self.invalidate_order();
    }

    /// Drops the rows of every list pane of the current scope not in `live`.
    pub fn retain_panes(&mut self, live: &[SharedString]) {
        let scope = self.scope.clone();
        self.blocks.retain(|_, b| match &b.item {
            Some((p, _)) if b.scope == scope => live.contains(p),
            _ => true,
        });
        let still_used: std::collections::HashSet<SharedString> =
            self.blocks.values().filter_map(|b| b.item.as_ref().map(|(p, _)| p.clone())).collect();
        self.panes.retain(|p, _| live.contains(p) || still_used.contains(p));
        self.invalidate_order();
    }

    /// Starts (re-)registering the blocks of one list row in view `scope`.
    pub fn begin_item(&mut self, scope: &'static str, pane: &SharedString, item: &SharedString) {
        let id = (pane.clone(), item.clone());
        self.blocks.retain(|_, b| b.item.as_ref() != Some(&id));
        self.scope = SharedString::new_static(scope);
        self.item = Some(id);
        self.invalidate_order();
    }

    pub fn end_item(&mut self) {
        self.item = None;
    }

    fn register(&mut self, key: SharedString, group: u8, text: SharedString) -> SharedString {
        self.seq += 1;
        let key = if self.blocks.contains_key(&key) {
            SharedString::from(format!("{}#{}", key, self.seq))
        } else {
            key
        };
        let block = Block {
            scope: self.scope.clone(),
            item: self.item.clone(),
            seq: self.seq,
            group,
            text,
            lines: None,
        };
        self.blocks.insert(key.clone(), block);
        self.invalidate_order();
        key
    }

    fn invalidate_order(&self) {
        *self.ordered.borrow_mut() = None;
    }

    /// Document position of a block: view, then pane and row, then sequence.
    fn order_of(&self, b: &Block) -> (u32, u32, u32, u64) {
        let scope = self.scope_ranks.get(&b.scope).copied().unwrap_or(u32::MAX);
        match &b.item {
            None => (scope, 0, 0, b.seq),
            Some((pane, item)) => {
                let (rank, row) = self
                    .panes
                    .get(pane)
                    .map(|(rank, rows)| (*rank, rows.get(item).copied().unwrap_or(u32::MAX)))
                    .unwrap_or((u32::MAX - 1, u32::MAX));
                (scope, rank.saturating_add(1), row, b.seq)
            }
        }
    }

    fn ordered(&self) -> Rc<Vec<SharedString>> {
        if let Some(o) = self.ordered.borrow().as_ref() {
            return o.clone();
        }
        let mut keys: Vec<(_, SharedString)> = self.blocks.iter().map(|(k, b)| (self.order_of(b), k.clone())).collect();
        keys.sort_by(|a, b| a.0.cmp(&b.0));
        let o = Rc::new(keys.into_iter().map(|(_, k)| k).collect::<Vec<_>>());
        *self.ordered.borrow_mut() = Some(o.clone());
        o
    }

    /// Repaints every view showing selectable text after the selection changed.
    pub fn repaint(&self, window: &mut Window, cx: &mut App) {
        match self.root_view {
            Some(root) => cx.notify(root),
            None => window.refresh(),
        }
    }

    pub fn clear(&mut self) {
        self.anchor = None;
        self.head = None;
        self.dragging = false;
    }

    #[allow(clippy::type_complexity)]
    fn normalized(&self) -> Option<(((u32, u32, u32, u64), usize), ((u32, u32, u32, u64), usize))> {
        let a = self.anchor.as_ref()?;
        let h = self.head.as_ref()?;
        let oa = (self.order_of(self.blocks.get(&a.key)?), a.offset);
        let oh = (self.order_of(self.blocks.get(&h.key)?), h.offset);
        if oa == oh {
            return None;
        }
        Some(if oa <= oh { (oa, oh) } else { (oh, oa) })
    }

    pub fn has_selection(&self) -> bool {
        self.normalized().is_some()
    }

    pub fn range_for(&self, key: &str) -> Option<Range<usize>> {
        let ((so, s_off), (eo, e_off)) = self.normalized()?;
        let b = self.blocks.get(key)?;
        let order = self.order_of(b);
        if order < so || order > eo {
            return None;
        }
        let len = b.text.len();
        let start = if order == so { s_off.min(len) } else { 0 };
        let end = if order == eo { e_off.min(len) } else { len };
        // A block that is merely crossed (selection ends at its start) still shows nothing.
        (start < end || (order != eo && start <= end)).then_some(start..end)
    }

    pub fn selected_text(&self) -> Option<String> {
        let ((so, s_off), (eo, e_off)) = self.normalized()?;
        let mut out = String::new();
        for key in self.ordered().iter() {
            let b = &self.blocks[key];
            let order = self.order_of(b);
            if order < so || order > eo {
                continue;
            }
            let text = &b.text;
            let a = if order == so { s_off.min(text.len()) } else { 0 };
            let z = if order == eo { e_off.min(text.len()) } else { text.len() };
            if a < z {
                out.push_str(&text[a..z]);
            }
            if order != eo {
                out.push('\n');
            }
        }
        let clean = crate::prompt_link::strip_swatches(&out);
        // Chips pad their text and leave room for icons with blank,
        // non-breaking characters (figure and narrow no-break spaces): copy the words.
        let clean: String = clean
            .chars()
            .filter(|c| !matches!(c, '\u{2007}' | '\u{202F}'))
            .map(|c| if c == '\u{a0}' { ' ' } else { c })
            .collect();
        (!clean.is_empty()).then_some(clean)
    }

    /// Blocks of list pane `pane` in `group`, in document order.
    fn pane_blocks<'a>(&'a self, pane: &'a str, group: u8) -> impl Iterator<Item = (&'a SharedString, &'a Block)> + 'a {
        let ordered = self.ordered();
        let keys: Vec<SharedString> = ordered.iter().cloned().collect();
        keys.into_iter().filter_map(move |k| {
            let (key, b) = self.blocks.get_key_value(&k)?;
            (b.group == group && b.item.as_ref().is_some_and(|(p, _)| p == pane)).then_some((key, b))
        })
    }

    /// A cheap fingerprint of what pane `pane` shows (block keys and text lengths):
    /// the finder searches again when it changes.
    pub fn find_signature(&self, pane: &str, group: u8) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        for (k, b) in self.pane_blocks(pane, group) {
            k.hash(&mut h);
            b.text.len().hash(&mut h);
        }
        h.finish()
    }

    /// Every occurrence of `query` in pane `pane`'s text, in document order.
    pub fn find_matches(&self, pane: &str, group: u8, query: &str, case_sensitive: bool) -> Vec<crate::find::FindMatch> {
        let mut out = Vec::new();
        for (k, b) in self.pane_blocks(pane, group) {
            for range in crate::find::find_in(&b.text, query, case_sensitive) {
                out.push(crate::find::FindMatch { key: k.clone(), range });
            }
        }
        out
    }

    /// The list row a block belongs to, and its lines when it was painted last frame.
    pub fn block_place(&self, key: &str) -> Option<(SharedString, Option<Rc<TextLines>>)> {
        let b = self.blocks.get(key)?;
        Some((b.item.as_ref()?.1.clone(), b.lines.clone()))
    }

    pub fn block_text(&self, key: &str) -> Option<SharedString> {
        self.blocks.get(key).map(|b| b.text.clone())
    }

    /// Selects every block in `group` (Ctrl+A over the chat).
    pub fn select_all(&mut self, group: u8) {
        let ordered = self.ordered();
        let keys: Vec<&SharedString> = ordered.iter().filter(|k| self.blocks[*k].group == group).collect();
        if let (Some(first), Some(last)) = (keys.first(), keys.last()) {
            let len = self.blocks[*last].text.len();
            self.anchor = Some(SelPoint { key: (*first).clone(), offset: 0 });
            self.head = Some(SelPoint { key: (*last).clone(), offset: len });
        }
    }

    /// Extends the head toward a window-space point while dragging. Only
    /// blocks painted in the current frame take part.
    pub fn drag_to(&mut self, p: Point<Pixels>) -> bool {
        let Some(anchor) = &self.anchor else { return false };
        let Some(group) = self.blocks.get(&anchor.key).map(|b| b.group) else {
            return false;
        };
        let mut best: Option<SelPoint> = None;
        for key in self.ordered().iter() {
            let b = &self.blocks[key];
            if b.group != group {
                continue;
            }
            let Some(lines) = &b.lines else { continue };
            if lines.bounds.top() <= p.y {
                let offset = if p.y > lines.bounds.bottom() {
                    b.text.len()
                } else {
                    lines.index_for_point(p)
                };
                best = Some(SelPoint { key: key.clone(), offset });
            } else {
                if best.is_none() {
                    best = Some(SelPoint { key: key.clone(), offset: 0 });
                }
                break;
            }
        }
        if best.is_some() && best != self.head {
            self.head = best;
            return true;
        }
        false
    }
}

pub fn word_range(text: &str, offset: usize) -> Range<usize> {
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let offset = offset.min(text.len());
    let start = text[..offset]
        .char_indices()
        .rev()
        .take_while(|(_, c)| is_word(*c))
        .last()
        .map(|(i, _)| i)
        .unwrap_or(offset);
    let end = text[offset..]
        .char_indices()
        .take_while(|(_, c)| is_word(*c))
        .last()
        .map(|(i, c)| offset + i + c.len_utf8())
        .unwrap_or(offset);
    if start == end {
        // Clicked on punctuation/space: select that single character.
        let next = text[offset..].chars().next().map(|c| offset + c.len_utf8()).unwrap_or(offset);
        return offset..next;
    }
    start..end
}

/// How far a chip reaches past its glyphs on either side.
pub const CHIP_PAD_X: Pixels = px(2.);
/// The least clear space kept between two neighbouring chips.
pub const CHIP_GAP: Pixels = px(2.);

/// Text style for a token drawn as a chip in `accent`.
pub fn chip_text(accent: gpui::Rgba) -> SpanStyle {
    let color = if accent == colors::ACCENT_BLUE() {
        crate::theme::mix(accent, colors::TEXT_PRIMARY(), 0.18)
    } else {
        accent
    };
    SpanStyle { color: Some(color.into()), weight: Some(FontWeight::SEMIBOLD), ..Default::default() }
}

/// Text style for a subtle neutral path/file chip.
pub fn subtle_chip_text() -> SpanStyle {
    SpanStyle { color: Some(colors::TEXT_CODE().into()), weight: Some(FontWeight::MEDIUM), ..Default::default() }
}

/// Line-number suffix inside a subtle path/file chip.
pub fn subtle_chip_suffix_text() -> SpanStyle {
    SpanStyle { color: Some(colors::TEXT_MUTED().into()), weight: Some(FontWeight::NORMAL), ..Default::default() }
}

/// A file chip's `:12-40` line suffix: lighter, so the file name reads first.
pub fn chip_suffix_text(accent: gpui::Rgba) -> SpanStyle {
    SpanStyle { color: Some(Hsla::from(accent).alpha(0.72)), weight: Some(FontWeight::NORMAL), ..Default::default() }
}

// ---------------------------------------------------------------------------
// SelectableText element
// ---------------------------------------------------------------------------

type LinkHandler = Rc<dyn Fn(usize, Point<Pixels>, &mut Window, &mut App)>;

/// An icon inside a run of text: drawn over `at`, a run of blank,
/// non-breaking characters left in the text to make room for it.
#[derive(Clone, Debug)]
pub struct InlineIcon {
    pub at: Range<usize>,
    pub path: SharedString,
    pub color: Hsla,
    pub size: Pixels,
    /// How far right of the placeholder's start the icon sits.
    pub inset: Pixels,
}

pub struct SelectableText {
    model: SharedSelection,
    key: SharedString,
    text: SharedString,
    spans: Vec<(Range<usize>, SpanStyle)>,
    links: Vec<Range<usize>>,
    /// Hover text per link (same order as `links`).
    link_tips: Vec<Option<(SharedString, Option<&'static str>)>>,
    chips: Vec<(Range<usize>, Hsla)>,
    dashed_chips: Vec<bool>,
    icons: Vec<InlineIcon>,
    on_link: Option<LinkHandler>,
    measured: Rc<RefCell<Option<Shaped>>>,
}

/// Every shaping taffy asked for during layout, keyed by wrap width. Taffy
/// probes widths (including 0 on the first frame), so prepaint must pick the
/// shaping that matches the final bounds rather than the last one measured.
pub struct Shaped {
    pub text: SharedString,
    pub runs: Vec<TextRun>,
    pub font_size: Pixels,
    pub line_height: Pixels,
    pub wraps: bool,
    pub entries: Vec<(Option<Pixels>, Vec<WrappedLine>, Size<Pixels>)>,
}

impl Shaped {
    pub fn measure(&mut self, wrap_width: Option<Pixels>, window: &mut Window) -> Size<Pixels> {
        let wrap_width = if self.wraps { wrap_width } else { None };
        if let Some((_, _, sz)) = self.entries.iter().find(|(w, _, _)| *w == wrap_width) {
            return *sz;
        }
        let (lines, sz) = shape(&self.text, &self.runs, self.font_size, self.line_height, wrap_width, window);
        self.entries.push((wrap_width, lines, sz));
        sz
    }

    /// Lines laid out for `width`, reusing a compatible measurement when possible.
    pub fn lines_for(&mut self, width: Pixels, window: &mut Window) -> Vec<WrappedLine> {
        let fits = |(ww, _, sz): &(Option<Pixels>, Vec<WrappedLine>, Size<Pixels>)| match ww {
            None => true,
            Some(w) => (*w - width).abs() < px(0.5) || (*w >= width && sz.width <= width + px(0.5)),
        };
        if !self.wraps {
            if let Some(ix) = self.entries.iter().position(|e| e.0.is_none()) {
                return self.entries.swap_remove(ix).1;
            }
            return shape(&self.text, &self.runs, self.font_size, self.line_height, None, window).0;
        }
        if let Some(ix) = self.entries.iter().position(|e| e.0.is_some() && fits(e)) {
            return self.entries.swap_remove(ix).1;
        }
        shape(&self.text, &self.runs, self.font_size, self.line_height, Some(width), window).0
    }
}

impl SelectableText {
    pub fn new(model: &SharedSelection, key: impl Into<SharedString>, group: u8, text: impl Into<SharedString>) -> Self {
        let text: SharedString = text.into();
        let key = model.borrow_mut().register(key.into(), group, text.clone());
        Self {
            model: model.clone(),
            key,
            text,
            spans: Vec::new(),
            links: Vec::new(),
            link_tips: Vec::new(),
            chips: Vec::new(),
            dashed_chips: Vec::new(),
            icons: Vec::new(),
            on_link: None,
            measured: Rc::new(RefCell::new(None)),
        }
    }

    pub fn spans(mut self, spans: Vec<(Range<usize>, SpanStyle)>) -> Self {
        self.spans = spans;
        self
    }

    /// Tokens drawn as rounded chips (see [`TextLines::paint_chips`]).
    pub fn chips(mut self, chips: Vec<(Range<usize>, Hsla)>) -> Self {
        self.chips = chips;
        self
    }

    /// Which chips (same order as [`Self::chips`]) get a dashed edge.
    pub fn dashed_chips(mut self, dashed: Vec<bool>) -> Self {
        self.dashed_chips = dashed;
        self
    }

    /// Icons drawn inside the text (see [`InlineIcon`]).
    pub fn icons(mut self, icons: Vec<InlineIcon>) -> Self {
        self.icons = icons;
        self
    }

    /// Hover text (and an optional hint) per link, in the order given to [`Self::links`].
    pub fn link_tips(mut self, tips: Vec<Option<(SharedString, Option<&'static str>)>>) -> Self {
        self.link_tips = tips;
        self
    }

    pub fn links(mut self, links: Vec<Range<usize>>, on_link: impl Fn(usize, Point<Pixels>, &mut Window, &mut App) + 'static) -> Self {
        self.links = links;
        self.on_link = Some(Rc::new(on_link));
        self
    }

    fn link_at(links: &[Range<usize>], ix: usize) -> Option<usize> {
        links.iter().position(|r| ix >= r.start && ix < r.end)
    }

    /// Shows the hovered link's tooltip once the pointer has rested on it.
    fn request_link_tip(&self, bounds: Bounds<Pixels>, lines: &Rc<TextLines>, window: &mut Window, cx: &mut App) {
        if self.link_tips.is_empty() {
            return;
        }
        let (ix, at, pos) = {
            let m = self.model.borrow();
            let Some((k, ix)) = m.hovered_link.as_ref() else { return };
            let Some((at, pos)) = m.hovered_at else { return };
            if *k != self.key || m.dragging || m.has_selection() {
                return;
            }
            (*ix, at, pos)
        };
        let Some(Some((text, hint))) = self.link_tips.get(ix) else { return };
        if at.elapsed() < LINK_TIP_DELAY {
            return;
        }
        let mouse = window.mouse_position();
        if !bounds.contains(&mouse) || Self::link_at(&self.links, lines.index_for_point(mouse)) != Some(ix) {
            return;
        }
        let view = (crate::widgets::tooltip(text.clone(), *hint))(window, cx);
        // Under the row the pointer is on, so the tip never covers the chip.
        let row_top = lines.position_for_index(lines.index_for_point(pos)).y;
        let anchor = point(pos.x, row_top + lines.line_height - px(4.));
        let (links, lines) = (self.links.clone(), lines.clone());
        window.set_tooltip(AnyTooltip {
            view,
            mouse_position: anchor,
            check_visible_and_update: Rc::new(move |_, window, _| {
                let p = window.mouse_position();
                bounds.contains(&p) && Self::link_at(&links, lines.index_for_point(p)) == Some(ix)
            }),
        });
    }
}

impl Element for SelectableText {
    type RequestLayoutState = ();
    type PrepaintState = Option<(Hitbox, Rc<TextLines>)>;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        _cx: &mut App,
    ) -> (LayoutId, ()) {
        let style = window.text_style();
        let font_size = style.font_size.to_pixels(window.rem_size());
        let line_height = style.line_height.to_pixels(font_size.into(), window.rem_size());
        let shaped = Shaped {
            text: self.text.clone(),
            runs: build_runs(&self.text, &style, &self.spans),
            font_size,
            line_height,
            wraps: style.white_space == WhiteSpace::Normal,
            entries: Vec::new(),
        };
        *self.measured.borrow_mut() = Some(shaped);
        let measured = self.measured.clone();
        let id = window.request_measured_layout(Style::default(), move |known, available, window, _cx| {
            let wrap_width = known.width.or(match available.width {
                AvailableSpace::Definite(w) => Some(w),
                _ => None,
            });
            match measured.borrow_mut().as_mut() {
                Some(shaped) => shaped.measure(wrap_width, window),
                None => Size::default(),
            }
        });
        (id, ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let mut shaped = self.measured.borrow_mut().take()?;
        let line_height = shaped.line_height;
        let lines = shaped.lines_for(bounds.size.width, window);
        let lines = Rc::new(TextLines { lines, line_height, bounds });
        if let Some(b) = self.model.borrow_mut().blocks.get_mut(&self.key) {
            b.lines = Some(lines.clone());
        }
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
        self.request_link_tip(bounds, &lines, window, cx);
        Some((hitbox, lines))
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _: &mut (),
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some((hitbox, lines)) = prepaint.take() else { return };

        // Inline backgrounds (code spans, pills, chips), then selection, then glyphs.
        lines.paint(window, cx, true);
        // The chip under the pointer, when it is a link (as the PWA's hover).
        let hot = {
            let m = self.model.borrow();
            m.hovered_link
                .as_ref()
                .filter(|(k, _)| *k == self.key)
                .and_then(|(_, ix)| self.links.get(*ix))
                .and_then(|lr| self.chips.iter().position(|(cr, _)| cr == lr))
        };
        lines.paint_chips_with(window, &self.chips, &self.dashed_chips, hot);
        if let Some(found) = self.model.borrow().find.as_ref().and_then(|f| f.ranges_for(&self.key)) {
            let (other, current): (Hsla, Hsla) = (tint(colors::ACCENT_AMBER(), 0.22).into(), tint(colors::ACCENT_AMBER(), 0.55).into());
            for (range, is_current) in found {
                for r in lines.selection_rects(range.clone()) {
                    window.paint_quad(fill(r, if *is_current { current } else { other }).corner_radii(px(2.)));
                }
            }
        }
        if let Some(range) = self.model.borrow().range_for(&self.key) {
            let sel: Hsla = colors::SELECTION().into();
            for r in lines.selection_rects(range) {
                window.paint_quad(fill(r, sel));
            }
        }
        lines.paint(window, cx, false);
        lines.paint_icons(window, cx, &self.icons);

        // Cursor: pointer over links, I-beam elsewhere.
        let over_link = hitbox.is_hovered(window)
            && Self::link_at(&self.links, lines.index_for_point(window.mouse_position())).is_some();
        window.set_cursor_style(
            if over_link { CursorStyle::PointingHand } else { CursorStyle::IBeam },
            &hitbox,
        );

        let key = self.key.clone();
        let links = Rc::new(std::mem::take(&mut self.links));
        let model = self.model.clone();

        window.on_mouse_event({
            let (key, links, model, lines, hitbox) =
                (key.clone(), links.clone(), model.clone(), lines.clone(), hitbox.clone());
            move |ev: &MouseDownEvent, phase, window, cx| {
                if phase != DispatchPhase::Bubble || !hitbox.is_hovered(window) {
                    return;
                }
                let ix = lines.index_for_point(ev.position);
                let link = Self::link_at(&links, ix);
                let mut m = model.borrow_mut();
                match ev.button {
                    MouseButton::Left => {
                        let text = m.blocks.get(&key).map(|b| b.text.clone()).unwrap_or_default();
                        match ev.click_count {
                            2 => {
                                let r = word_range(&text, ix);
                                m.anchor = Some(SelPoint { key: key.clone(), offset: r.start });
                                m.head = Some(SelPoint { key: key.clone(), offset: r.end });
                                m.dragging = false;
                            }
                            n if n >= 3 => {
                                m.anchor = Some(SelPoint { key: key.clone(), offset: 0 });
                                m.head = Some(SelPoint { key: key.clone(), offset: text.len() });
                                m.dragging = false;
                            }
                            _ => {
                                let pt = SelPoint { key: key.clone(), offset: ix };
                                if ev.modifiers.shift && m.anchor.is_some() {
                                    m.head = Some(pt);
                                } else {
                                    m.anchor = Some(pt.clone());
                                    m.head = Some(pt);
                                }
                                m.dragging = true;
                            }
                        }
                        m.pending_link = link.map(|l| (key.clone(), l));
                        let focus = m.focus.clone();
                        drop(m);
                        if let Some(f) = focus {
                            window.focus(&f, cx);
                        }
                        cx.stop_propagation();
                        model.borrow().repaint(window, cx);
                    }
                    MouseButton::Right => {
                        m.context_hit = Some(ContextHit { key: key.clone(), link });
                    }
                    _ => {}
                }
            }
        });

        window.on_mouse_event({
            let (key, links, model, lines, hitbox) =
                (key.clone(), links.clone(), model.clone(), lines.clone(), hitbox.clone());
            let on_link = self.on_link.clone();
            move |ev: &MouseUpEvent, phase, window, cx| {
                if phase != DispatchPhase::Bubble || ev.button != MouseButton::Left {
                    return;
                }
                let mut m = model.borrow_mut();
                let Some((pkey, plink)) = m.pending_link.clone() else { return };
                if pkey != key || !hitbox.is_hovered(window) {
                    return;
                }
                m.pending_link = None;
                let ix = lines.index_for_point(ev.position);
                if m.has_selection() || Self::link_at(&links, ix) != Some(plink) {
                    return;
                }
                m.clear();
                drop(m);
                if let Some(cb) = &on_link {
                    let anchor = links
                        .get(plink)
                        .map(|r| {
                            let p = lines.position_for_index(r.start);
                            point(p.x, p.y + lines.line_height + px(6.))
                        })
                        .unwrap_or(ev.position);
                    cb(plink, anchor, window, cx);
                }
            }
        });

        let view = window.current_view();
        let has_tips = self.link_tips.iter().any(Option::is_some);
        window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, cx| {
            if phase != DispatchPhase::Bubble {
                return;
            }
            let hovered = hitbox.is_hovered(window);
            let link = if hovered { Self::link_at(&links, lines.index_for_point(ev.position)) } else { None };
            let mut m = model.borrow_mut();
            let mine = m.hovered_link.as_ref().is_some_and(|(k, _)| *k == key);
            let next = link.map(|l| (key.clone(), l));
            if (mine && next.as_ref() != m.hovered_link.as_ref()) || (!mine && next.is_some()) {
                m.hovered_link = next;
                m.hovered_at = link.map(|_| (std::time::Instant::now(), ev.position));
                drop(m);
                cx.notify(view);
                // Wake once the tooltip is due (the pointer may not move again).
                if has_tips && link.is_some() {
                    window
                        .spawn(cx, async move |cx| {
                            cx.background_executor().timer(LINK_TIP_DELAY + std::time::Duration::from_millis(10)).await;
                            let _ = cx.update(|_, cx| cx.notify(view));
                        })
                        .detach();
                }
            }
        });
    }
}

/// Window-level listener that extends a drag selection anywhere in the window
/// (gaps between blocks included) and auto-scrolls `scroll` near its edges.
pub fn drag_tracker<S: Scrollable>(model: SharedSelection, scroll: Option<S>) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |_bounds, _, window, _cx| {
            let m2 = model.clone();
            window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, cx| {
                if phase != DispatchPhase::Capture {
                    return;
                }
                let mut m = m2.borrow_mut();
                if !m.dragging {
                    return;
                }
                if ev.pressed_button != Some(MouseButton::Left) {
                    m.dragging = false;
                    return;
                }
                let mut moved = false;
                if let Some(scroll) = &scroll {
                    let vb = scroll.bounds();
                    let mut off = scroll.offset();
                    let max = scroll.max_offset();
                    let edge = px(28.);
                    if ev.position.y < vb.top() + edge && off.y < px(0.) {
                        off.y = (off.y + px(18.)).min(px(0.));
                        moved = true;
                    } else if ev.position.y > vb.bottom() - edge && -off.y < max.y {
                        off.y = (off.y - px(18.)).max(-max.y);
                        moved = true;
                    }
                    if moved {
                        scroll.set_offset(off);
                    }
                }
                if m.drag_to(ev.position) || moved {
                    m.repaint(window, cx);
                }
            });
            let m3 = model.clone();
            window.on_mouse_event(move |ev: &MouseUpEvent, phase, _window, _cx| {
                if phase == DispatchPhase::Capture && ev.button == MouseButton::Left {
                    m3.borrow_mut().dragging = false;
                }
            });
        },
    )
    .absolute()
    .size(px(0.))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_range_selects_word_or_single_punctuation() {
        let t = "hello world, ok";
        assert_eq!(word_range(t, 1), 0..5);
        assert_eq!(word_range(t, 5), 0..5);
        assert_eq!(word_range(t, 8), 6..11);
        // Boundary after a word belongs to that word; punctuation alone selects itself.
        assert_eq!(word_range(t, 11), 6..11);
        assert_eq!(&t[word_range(t, 12)], " ");
    }

    #[test]
    fn selection_spans_blocks_in_document_order() {
        let mut m = SelectionModel::default();
        m.register("a".into(), 0, "first block".into());
        m.register("b".into(), 0, "second".into());
        m.register("c".into(), 0, "third one".into());
        // Drag backwards: head before anchor.
        m.anchor = Some(SelPoint { key: "c".into(), offset: 5 });
        m.head = Some(SelPoint { key: "a".into(), offset: 6 });
        assert_eq!(m.range_for("a"), Some(6..11));
        assert_eq!(m.range_for("b"), Some(0..6));
        assert_eq!(m.range_for("c"), Some(0..5));
        assert_eq!(m.selected_text().unwrap(), "block\nsecond\nthird");
    }

    #[test]
    fn duplicate_keys_are_made_unique_and_select_all_respects_groups() {
        let mut m = SelectionModel::default();
        let k1 = m.register("x".into(), 0, "aa".into());
        let k2 = m.register("x".into(), 0, "bb".into());
        m.register("term".into(), 2, "zz".into());
        assert_ne!(k1, k2);
        m.select_all(0);
        assert_eq!(m.selected_text().unwrap(), "aa\nbb");
    }

    /// Registers the blocks of one list row, as the conversation list does.
    fn row(m: &mut SelectionModel, pane: &SharedString, item: &str, blocks: &[(&str, &str)]) {
        m.begin_item("workspace", pane, &item.into());
        for (key, text) in blocks {
            m.register((*key).into(), 0, (*text).into());
        }
        m.end_item();
    }

    #[test]
    fn list_rows_keep_their_text_off_screen_and_order_by_row() {
        let pane: SharedString = "s1/chat".into();
        let mut m = SelectionModel::default();
        m.begin_scope("workspace");
        m.set_pane_items(&pane, ["r1".into(), "r2".into(), "r3".into()]);
        // Rows render in any order (the list walks up from the scroll top).
        row(&mut m, &pane, "r3", &[("c", "third")]);
        row(&mut m, &pane, "r1", &[("a1", "one"), ("a2", "uno")]);
        row(&mut m, &pane, "r2", &[("b", "two")]);
        m.select_all(0);
        assert_eq!(m.selected_text().unwrap(), "one\nuno\ntwo\nthird");

        // Later frames re-render only the visible row; the others persist.
        m.begin_frame();
        m.begin_scope("workspace");
        m.set_pane_items(&pane, ["r1".into(), "r2".into(), "r3".into()]);
        row(&mut m, &pane, "r2", &[("b", "two!")]);
        assert_eq!(m.selected_text().unwrap(), "one\nuno\ntwo!\nthird");
    }

    #[test]
    fn re_rendering_a_view_drops_its_plain_blocks_but_not_others() {
        let pane: SharedString = "p".into();
        let mut m = SelectionModel::default();
        m.begin_frame();
        m.register("popout".into(), 1, "pinned".into());
        m.begin_scope("workspace");
        m.register("term".into(), 2, "$ ls".into());
        m.set_pane_items(&pane, ["r".into()]);
        row(&mut m, &pane, "r", &[("x", "chat")]);

        // The root re-renders alone: the workspace's blocks are untouched.
        m.begin_frame();
        assert!(m.block_text("popout").is_none());
        assert_eq!(m.block_text("term").as_deref(), Some("$ ls"));
        assert_eq!(m.block_text("x").as_deref(), Some("chat"));

        // The workspace re-renders: its plain blocks go, its rows stay.
        m.begin_scope("workspace");
        assert!(m.block_text("term").is_none());
        assert_eq!(m.block_text("x").as_deref(), Some("chat"));
    }

    #[test]
    fn rows_and_panes_that_are_gone_are_dropped() {
        let (p1, p2): (SharedString, SharedString) = ("p1".into(), "p2".into());
        let mut m = SelectionModel::default();
        m.begin_scope("workspace");
        m.set_pane_items(&p1, ["a".into(), "b".into()]);
        row(&mut m, &p1, "a", &[("ka", "A")]);
        row(&mut m, &p1, "b", &[("kb", "B")]);
        m.set_pane_items(&p2, ["c".into()]);
        row(&mut m, &p2, "c", &[("kc", "C")]);

        m.set_pane_items(&p1, ["b".into()]);
        assert!(m.block_text("ka").is_none());
        assert_eq!(m.block_text("kb").as_deref(), Some("B"));

        m.retain_panes(&[p1.clone()]);
        assert!(m.block_text("kc").is_none());
        assert_eq!(m.block_text("kb").as_deref(), Some("B"));
    }
}
