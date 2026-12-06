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
    canvas, fill, point, px, App, AvailableSpace, Bounds, CursorStyle, DispatchPhase,
    Element, ElementId, FocusHandle, FontStyle, FontWeight, GlobalElementId, Hitbox,
    HitboxBehavior, Hsla, InspectorElementId, IntoElement, LayoutId, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, Point, ScrollHandle, SharedString, Size, Style, Styled,
    TextAlign, TextRun, TextStyle, UnderlineStyle, WhiteSpace, Window, WrappedLine,
};

use crate::theme::{colors, MONO_FONT};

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

struct Block {
    order: usize,
    group: u8,
    text: SharedString,
    lines: Option<Rc<TextLines>>,
}

#[derive(Default)]
pub struct SelectionModel {
    pub anchor: Option<SelPoint>,
    pub head: Option<SelPoint>,
    pub dragging: bool,
    pub focus: Option<FocusHandle>,
    pub context_hit: Option<ContextHit>,
    blocks: HashMap<SharedString, Block>,
    ordered: Vec<SharedString>,
    pending_link: Option<(SharedString, usize)>,
    hovered_link: Option<(SharedString, usize)>,
}

pub type SharedSelection = Rc<RefCell<SelectionModel>>;

impl SelectionModel {
    pub fn new_shared() -> SharedSelection {
        Rc::new(RefCell::new(Self::default()))
    }

    /// Called at the start of each app render; blocks re-register in document order.
    pub fn begin_frame(&mut self) {
        self.blocks.clear();
        self.ordered.clear();
    }

    fn register(&mut self, key: SharedString, group: u8, text: SharedString) -> SharedString {
        let key = if self.blocks.contains_key(&key) {
            SharedString::from(format!("{}#{}", key, self.ordered.len()))
        } else {
            key
        };
        let order = self.ordered.len();
        self.ordered.push(key.clone());
        self.blocks.insert(key.clone(), Block { order, group, text, lines: None });
        key
    }

    pub fn clear(&mut self) {
        self.anchor = None;
        self.head = None;
        self.dragging = false;
    }

    fn normalized(&self) -> Option<((usize, usize), (usize, usize))> {
        let a = self.anchor.as_ref()?;
        let h = self.head.as_ref()?;
        let oa = (self.blocks.get(&a.key)?.order, a.offset);
        let oh = (self.blocks.get(&h.key)?.order, h.offset);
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
        if b.order < so || b.order > eo {
            return None;
        }
        let len = b.text.len();
        let start = if b.order == so { s_off.min(len) } else { 0 };
        let end = if b.order == eo { e_off.min(len) } else { len };
        // A block that is merely crossed (selection ends at its start) still shows nothing.
        (start < end || (b.order != eo && start <= end)).then_some(start..end)
    }

    pub fn selected_text(&self) -> Option<String> {
        let ((so, s_off), (eo, e_off)) = self.normalized()?;
        let mut out = String::new();
        for (i, key) in self.ordered.iter().enumerate().take(eo + 1).skip(so) {
            let text = &self.blocks[key].text;
            let a = if i == so { s_off.min(text.len()) } else { 0 };
            let b = if i == eo { e_off.min(text.len()) } else { text.len() };
            if a < b {
                out.push_str(&text[a..b]);
            }
            if i != eo {
                out.push('\n');
            }
        }
        let clean = crate::prompt_link::strip_swatches(&out);
        (!clean.is_empty()).then_some(clean)
    }

    pub fn block_text(&self, key: &str) -> Option<SharedString> {
        self.blocks.get(key).map(|b| b.text.clone())
    }

    /// Selects every block in `group` (Ctrl+A over the chat).
    pub fn select_all(&mut self, group: u8) {
        let keys: Vec<&SharedString> = self
            .ordered
            .iter()
            .filter(|k| self.blocks[*k].group == group)
            .collect();
        if let (Some(first), Some(last)) = (keys.first(), keys.last()) {
            let len = self.blocks[*last].text.len();
            self.anchor = Some(SelPoint { key: (*first).clone(), offset: 0 });
            self.head = Some(SelPoint { key: (*last).clone(), offset: len });
        }
    }

    /// Extends the head toward a window-space point while dragging.
    pub fn drag_to(&mut self, p: Point<Pixels>) -> bool {
        let Some(anchor) = &self.anchor else { return false };
        let Some(group) = self.blocks.get(&anchor.key).map(|b| b.group) else {
            return false;
        };
        let mut best: Option<SelPoint> = None;
        for key in &self.ordered {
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

// ---------------------------------------------------------------------------
// SelectableText element
// ---------------------------------------------------------------------------

type LinkHandler = Rc<dyn Fn(usize, Point<Pixels>, &mut Window, &mut App)>;

pub struct SelectableText {
    model: SharedSelection,
    key: SharedString,
    text: SharedString,
    spans: Vec<(Range<usize>, SpanStyle)>,
    links: Vec<Range<usize>>,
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
            on_link: None,
            measured: Rc::new(RefCell::new(None)),
        }
    }

    pub fn spans(mut self, spans: Vec<(Range<usize>, SpanStyle)>) -> Self {
        self.spans = spans;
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
}

impl IntoElement for SelectableText {
    type Element = Self;
    fn into_element(self) -> Self {
        self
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
        _cx: &mut App,
    ) -> Self::PrepaintState {
        let mut shaped = self.measured.borrow_mut().take()?;
        let line_height = shaped.line_height;
        let lines = shaped.lines_for(bounds.size.width, window);
        let lines = Rc::new(TextLines { lines, line_height, bounds });
        if let Some(b) = self.model.borrow_mut().blocks.get_mut(&self.key) {
            b.lines = Some(lines.clone());
        }
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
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

        // Inline backgrounds (code spans, pills), then selection, then glyphs.
        lines.paint(window, cx, true);
        if let Some(range) = self.model.borrow().range_for(&self.key) {
            let sel: Hsla = colors::SELECTION().into();
            for r in lines.selection_rects(range) {
                window.paint_quad(fill(r, sel));
            }
        }
        lines.paint(window, cx, false);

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
                            window.focus(&f);
                        }
                        cx.stop_propagation();
                        window.refresh();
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

        window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, _cx| {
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
                window.refresh();
            }
        });
    }
}

/// Window-level listener that extends a drag selection anywhere in the window
/// (gaps between blocks included) and auto-scrolls `scroll` near its edges.
pub fn drag_tracker(model: SharedSelection, scroll: Option<ScrollHandle>) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |_bounds, _, window, _cx| {
            let m2 = model.clone();
            window.on_mouse_event(move |ev: &MouseMoveEvent, phase, window, _cx| {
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
                if let Some(scroll) = &scroll {
                    let vb = scroll.bounds();
                    let mut off = scroll.offset();
                    let max = scroll.max_offset();
                    let edge = px(28.);
                    let mut moved = false;
                    if ev.position.y < vb.top() + edge && off.y < px(0.) {
                        off.y = (off.y + px(18.)).min(px(0.));
                        moved = true;
                    } else if ev.position.y > vb.bottom() - edge && -off.y < max.height {
                        off.y = (off.y - px(18.)).max(-max.height);
                        moved = true;
                    }
                    if moved {
                        scroll.set_offset(off);
                    }
                }
                if m.drag_to(ev.position) {
                    window.refresh();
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
}
