//! Markdown documents in tabs: a live-preview editor over a markdown file.
//!
//! [`DocEditor`] owns the buffer, selection, undo history and the file it
//! saves to. The app lays the document out (it owns the renderers for visual
//! cards, code blocks and images) and draws every source line with a
//! [`LineElement`]. Lines and widgets register their geometry as they lay
//! out, so the editor can map pointer positions and vertical caret moves back
//! onto the source text.

use std::cell::{Cell, RefCell};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, SystemTime};

use gpui::{
    point, px, quad, size, App, AvailableSpace, BorderStyle, Bounds, ClipboardItem, Context,
    CursorStyle, Element, ElementId, Entity, EntityInputHandler, EventEmitter, FocusHandle,
    Focusable, FontStyle, FontWeight, GlobalElementId, Hitbox, HitboxBehavior, Hsla,
    InspectorElementId, KeyDownEvent, LayoutId, MouseButton, MouseDownEvent, PathBuilder, Pixels,
    Point, ScrollHandle, SharedString, StrikethroughStyle, Style, TextRun, UTF16Selection,
    UnderlineStyle, Window,
};

use crate::input::{clamp_boundary, next_char, next_word, prev_char, prev_word, Editor};
use crate::live_md::{self, DispMap, LineKind, Segment, StyledLine};
use crate::selection::{word_range, Shaped, SpanStyle, TextLines};
use crate::theme::{colors, pill_bg, tint, MONO_FONT};
use crate::scroll::ScrollCtl;
use crate::widgets::ScrollbarState;

/// Quiet time after the last keystroke before a document is written to disk.
pub const AUTOSAVE: Duration = Duration::from_millis(450);

#[derive(Clone, Debug, PartialEq)]
pub enum DocKind {
    /// An agent response from the chat. Having it open is what "pinned" means.
    Section { display_path: String },
    /// A note the user writes, kept in the session's `notes/` folder.
    Note,
    /// Any other markdown file.
    File,
}

pub enum DocEvent {
    /// A link on a rendered line was clicked.
    FollowLink { label: String, target: String, image: bool, anchor: Point<Pixels> },
    /// Written to disk; `new_file` when this save gave a new note its file.
    Saved { new_file: bool },
    SaveFailed(String),
}

/// Where a line (or widget) was last laid out.
pub struct LineGeom {
    /// Absolute source range: one line, or a whole widget segment.
    pub src: Range<usize>,
    pub bounds: Bounds<Pixels>,
    /// Text layout and styling; `None` for widgets.
    pub text: Option<(Rc<TextLines>, Rc<StyledLine>)>,
}

pub struct DocEditor {
    pub id: String,
    pub kind: DocKind,
    /// The file; a new note gets one on its first save.
    pub path: Option<PathBuf>,
    notes_dir: Option<PathBuf>,
    pub ed: Editor,
    pub focus_handle: FocusHandle,
    pub scroll: ScrollHandle,
    pub bar: ScrollbarState,
    pub smooth: ScrollCtl,
    saved: String,
    crlf: bool,
    disk_mtime: Option<SystemTime>,
    save_gen: u64,
    version: u64,
    /// Edited since the agent last heard about it (sections only matter).
    pub unannounced_edit: bool,
    marked: Option<Range<usize>>,
    preferred_x: Option<Pixels>,
    pub selecting: bool,
    pub reveal_cursor: Cell<bool>,
    pub geoms: RefCell<Vec<LineGeom>>,
    structure: RefCell<Option<(u64, Rc<Vec<Range<usize>>>, Rc<Vec<Segment>>)>>,
    styled_cache: RefCell<HashMap<u64, Rc<StyledLine>>>,
    /// Each row's height the last time it was drawn, keyed by everything that
    /// decides it (see `row_key`). Rows far off screen stand in as spacers of
    /// this height, so a keystroke lays out a screenful, not the whole file.
    row_heights: RefCell<HashMap<u64, Pixels>>,
}

impl EventEmitter<DocEvent> for DocEditor {}

impl Focusable for DocEditor {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

fn mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|m| m.modified()).ok()
}

impl DocEditor {
    fn blank(id: String, kind: DocKind, cx: &mut Context<Self>) -> Self {
        Self {
            id,
            kind,
            path: None,
            notes_dir: None,
            ed: Editor::new(),
            focus_handle: cx.focus_handle(),
            scroll: ScrollHandle::new(),
            bar: ScrollbarState::default(),
            smooth: ScrollCtl::default(),
            saved: String::new(),
            crlf: false,
            disk_mtime: None,
            save_gen: 0,
            version: 0,
            unannounced_edit: false,
            marked: None,
            preferred_x: None,
            selecting: false,
            reveal_cursor: Cell::new(false),
            geoms: RefCell::new(Vec::new()),
            structure: RefCell::new(None),
            styled_cache: RefCell::new(HashMap::new()),
            row_heights: RefCell::new(HashMap::new()),
        }
    }

    /// A document over `path`, whose contents (`raw`) the caller has read.
    pub fn open(id: String, kind: DocKind, path: PathBuf, raw: String, cx: &mut Context<Self>) -> Self {
        let mut doc = Self::blank(id, kind, cx);
        doc.crlf = raw.contains("\r\n");
        let text = raw.replace("\r\n", "\n");
        doc.ed.text = text.clone();
        doc.saved = text;
        doc.disk_mtime = mtime(&path);
        doc.path = Some(path);
        doc
    }

    /// An empty note that becomes `notes_dir/<title>.md` once there's something in it.
    pub fn new_note(id: String, notes_dir: PathBuf, cx: &mut Context<Self>) -> Self {
        let mut doc = Self::blank(id, DocKind::Note, cx);
        doc.notes_dir = Some(notes_dir);
        // A note opens on its title line.
        doc.ed.text = "# ".into();
        doc.ed.move_to(2);
        doc.saved = doc.ed.text.clone();
        doc
    }

    pub fn text(&self) -> &str {
        &self.ed.text
    }

    /// The 1-based lines the selection covers, or `None` with nothing
    /// selected. A selection ending at a line's very start leaves that line out.
    pub fn selected_line_numbers(&self) -> Option<(u32, u32)> {
        let sel = self.ed.sel.clone();
        if sel.is_empty() {
            return None;
        }
        let t = &self.ed.text;
        let line_of = |ix: usize| t[..ix.min(t.len())].matches('\n').count() as u32 + 1;
        let end = if t[..sel.end].ends_with('\n') { sel.end - 1 } else { sel.end };
        Some((line_of(sel.start), line_of(end).max(line_of(sel.start))))
    }

    /// Selects lines `first..=last` (1-based, clamped to the file) and
    /// scrolls the first into view.
    pub fn select_lines(&mut self, first: u32, last: u32, cx: &mut Context<Self>) {
        let t = &self.ed.text;
        let starts: Vec<usize> = std::iter::once(0).chain(t.match_indices('\n').map(|(i, _)| i + 1)).collect();
        let n = starts.len() as u32;
        let (a, b) = (first.clamp(1, n), last.clamp(1, n).max(first.clamp(1, n)));
        let start = starts[(a - 1) as usize];
        let end = starts.get(b as usize).map(|s| s - 1).unwrap_or(t.len());
        self.ed.select_range(start..end);
        self.ed.reversed = true;
        self.preferred_x = None;
        self.moved(cx);
    }

    pub fn is_dirty(&self) -> bool {
        match self.path {
            Some(_) => self.ed.text != self.saved,
            None => !self.is_blank(),
        }
    }

    /// Nothing written yet (a new note's empty title line doesn't count).
    pub fn is_blank(&self) -> bool {
        self.ed.text.trim().trim_start_matches('#').trim().is_empty()
    }

    /// The first heading or line, as the tab names the document.
    pub fn title(&self) -> String {
        for line in self.ed.text.lines() {
            let t = line.trim().trim_start_matches('#').trim();
            let t = t.strip_prefix("- [ ] ").or_else(|| t.strip_prefix("- [x] ")).unwrap_or(t);
            let clean: String = t.chars().filter(|c| !matches!(c, '*' | '_' | '`')).collect();
            let clean = clean.trim();
            if !clean.is_empty() {
                return truncate_chars(clean, 48);
            }
        }
        self.path
            .as_ref()
            .and_then(|p| p.file_stem())
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "Untitled".into())
    }

    /// Lines and segments for the current text.
    pub fn structure(&self) -> (Rc<Vec<Range<usize>>>, Rc<Vec<Segment>>) {
        let mut s = self.structure.borrow_mut();
        if let Some((v, l, g)) = s.as_ref() {
            if *v == self.version {
                return (l.clone(), g.clone());
            }
        }
        let lines = Rc::new(live_md::line_ranges(&self.ed.text));
        let segs = Rc::new(live_md::segments(&self.ed.text, &lines));
        *s = Some((self.version, lines.clone(), segs.clone()));
        (lines, segs)
    }

    /// A styled line, cached by its text and state.
    pub fn styled(&self, src: &str, active: bool, prev_blank: bool, decorate: live_md::Decorate) -> Rc<StyledLine> {
        let mut h = DefaultHasher::new();
        src.hash(&mut h);
        active.hash(&mut h);
        prev_blank.hash(&mut h);
        let key = h.finish();
        let mut cache = self.styled_cache.borrow_mut();
        if cache.len() > 4096 {
            cache.clear();
        }
        cache.entry(key).or_insert_with(|| Rc::new(live_md::style_line(src, active, prev_blank, decorate))).clone()
    }

    /// A row's height from when it was last drawn with this key.
    pub fn row_height(&self, key: u64) -> Option<Pixels> {
        self.row_heights.borrow().get(&key).copied()
    }

    pub fn set_row_height(&self, key: u64, h: Pixels) {
        let mut heights = self.row_heights.borrow_mut();
        if heights.len() > 65536 {
            heights.clear();
        }
        heights.insert(key, h);
    }

    // -----------------------------------------------------------------------
    // Saving & reloading
    // -----------------------------------------------------------------------

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.version += 1;
        self.unannounced_edit = true;
        self.preferred_x = None;
        self.reveal_cursor.set(true);
        self.schedule_save(cx);
        cx.notify();
    }

    fn moved(&mut self, cx: &mut Context<Self>) {
        self.reveal_cursor.set(true);
        cx.notify();
    }

    fn schedule_save(&mut self, cx: &mut Context<Self>) {
        self.save_gen += 1;
        let gen = self.save_gen;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(AUTOSAVE).await;
            let _ = this.update(cx, |doc, cx| {
                if doc.save_gen == gen {
                    doc.save_now(cx);
                }
            });
        })
        .detach();
    }

    /// Writes pending changes. A new note with nothing in it stays unwritten.
    pub fn save_now(&mut self, cx: &mut Context<Self>) -> bool {
        if !self.is_dirty() {
            return true;
        }
        let new_file = self.path.is_none();
        if new_file {
            let Some(dir) = self.notes_dir.clone() else { return false };
            self.path = Some(unique_note_path(&dir, &self.title()));
        }
        let Some(path) = self.path.clone() else { return false };
        let out = if self.crlf { self.ed.text.replace('\n', "\r\n") } else { self.ed.text.clone() };
        let res = match path.parent() {
            Some(parent) => std::fs::create_dir_all(parent).and_then(|_| std::fs::write(&path, out)),
            None => std::fs::write(&path, out),
        };
        match res {
            Ok(()) => {
                self.saved = self.ed.text.clone();
                self.disk_mtime = mtime(&path);
                cx.emit(DocEvent::Saved { new_file });
                cx.notify();
                true
            }
            Err(e) => {
                let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                cx.emit(DocEvent::SaveFailed(format!("Couldn't save {name}: {e}")));
                false
            }
        }
    }

    /// Picks up changes made outside (the agent, another editor). Unsaved
    /// typing wins: it reaches the disk a moment later anyway.
    pub fn poll_disk(&mut self, cx: &mut Context<Self>) {
        let Some(path) = self.path.clone() else { return };
        let Some(m) = mtime(&path) else { return };
        if Some(m) == self.disk_mtime {
            return;
        }
        self.disk_mtime = Some(m);
        let Ok(raw) = std::fs::read_to_string(&path) else { return };
        let text = raw.replace("\r\n", "\n");
        if text == self.ed.text {
            self.saved = text;
            return;
        }
        if self.ed.text != self.saved {
            return;
        }
        self.saved = text.clone();
        self.apply_external(&text);
        self.version += 1;
        cx.notify();
    }

    /// Replaces the buffer with `new`, touching only the part that differs so
    /// the caret and undo history stay meaningful.
    fn apply_external(&mut self, new: &str) {
        let old = self.ed.text.clone();
        let mut pre = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b).count();
        while !old.is_char_boundary(pre) || !new.is_char_boundary(pre) {
            pre -= 1;
        }
        let max_suf = old.len().min(new.len()) - pre;
        let mut suf = old.bytes().rev().zip(new.bytes().rev()).take(max_suf).take_while(|(a, b)| a == b).count();
        while !old.is_char_boundary(old.len() - suf) || !new.is_char_boundary(new.len() - suf) {
            suf -= 1;
        }
        let (old_end, new_end) = (old.len() - suf, new.len() - suf);
        let map = |i: usize| {
            if i <= pre {
                i
            } else if i >= old_end {
                i - old_end + new_end
            } else {
                new_end
            }
        };
        let (a, h) = (map(self.ed.anchor()), map(self.ed.cursor()));
        self.ed.replace(Some(pre..old_end), &new[pre..new_end]);
        self.ed.sel = a.min(h)..a.max(h);
        self.ed.reversed = h < a;
    }

    // -----------------------------------------------------------------------
    // Geometry
    // -----------------------------------------------------------------------

    fn geom_index_at(geoms: &[LineGeom], p: Point<Pixels>) -> Option<usize> {
        if geoms.is_empty() {
            return None;
        }
        Some(geoms.iter().position(|g| p.y < g.bounds.bottom()).unwrap_or(geoms.len() - 1))
    }

    fn index_in_geom(g: &LineGeom, p: Point<Pixels>) -> usize {
        match &g.text {
            Some((lines, styled)) => g.src.start + styled.map.to_src(lines.index_for_point(p)).min(g.src.len()),
            None => g.src.start,
        }
    }

    /// The source offset under a window point (clamped into the document).
    pub fn index_for_point(&self, p: Point<Pixels>) -> Option<usize> {
        let geoms = self.geoms.borrow();
        let g = &geoms[Self::geom_index_at(&geoms, p)?];
        Some(Self::index_in_geom(g, p).min(self.ed.text.len()))
    }

    /// Window position of offset `ix`, with the height of its line.
    pub fn point_for_index(&self, ix: usize) -> Option<(Point<Pixels>, Pixels)> {
        let geoms = self.geoms.borrow();
        geoms.iter().find_map(|g| {
            let (lines, styled) = g.text.as_ref()?;
            (ix >= g.src.start && ix <= g.src.end)
                .then(|| (lines.position_for_index(styled.map.to_disp(ix - g.src.start)), lines.line_height))
        })
    }

    // -----------------------------------------------------------------------
    // Editing
    // -----------------------------------------------------------------------

    pub fn insert(&mut self, s: &str, cx: &mut Context<Self>) {
        self.ed.replace(None, s);
        self.changed(cx);
    }

    fn line_at(&self, ix: usize) -> Range<usize> {
        self.ed.line_bounds(ix.min(self.ed.text.len()))
    }

    /// Whole lines covered by the selection.
    fn selected_lines(&self) -> Range<usize> {
        let s = self.ed.sel.clone();
        let end = if s.end > s.start && self.ed.text[..s.end].ends_with('\n') { s.end - 1 } else { s.end };
        self.line_at(s.start).start..self.line_at(end).end
    }

    /// Applies a line-local edit `(range, replacement)` to every selected line,
    /// as one undo step, keeping the selection on the same text.
    fn edit_lines(&mut self, f: impl Fn(&str) -> Option<(Range<usize>, String)>, cx: &mut Context<Self>) {
        let block = self.selected_lines();
        let mut edits: Vec<(Range<usize>, String)> = Vec::new();
        let mut start = block.start;
        for line in self.ed.text[block.clone()].split('\n') {
            if let Some((r, new)) = f(line) {
                edits.push((start + r.start..start + r.end, new));
            }
            start += line.len() + 1;
        }
        if edits.is_empty() {
            return;
        }
        let mut out = String::with_capacity(block.len() + 16);
        let mut at = block.start;
        for (r, new) in &edits {
            out.push_str(&self.ed.text[at..r.start]);
            out.push_str(new);
            at = r.end;
        }
        out.push_str(&self.ed.text[at..block.end]);
        let map = |i: usize| {
            let mut shift: isize = 0;
            for (r, new) in &edits {
                if i >= r.end {
                    shift += new.len() as isize - r.len() as isize;
                } else if i > r.start {
                    return (r.start as isize + shift + new.len() as isize) as usize;
                }
            }
            (i as isize + shift) as usize
        };
        let (a, h) = (map(self.ed.anchor()), map(self.ed.cursor()));
        self.ed.replace(Some(block), &out);
        self.ed.sel = a.min(h)..a.max(h);
        self.ed.reversed = h < a;
        self.changed(cx);
    }

    fn newline(&mut self, plain: bool, cx: &mut Context<Self>) {
        if !plain && self.ed.sel.is_empty() {
            let c = self.ed.cursor();
            let lb = self.line_at(c);
            let line = self.ed.text[lb.clone()].to_string();
            if let Some((prefix, empty)) = live_md::continuation(&line) {
                let content = lb.start + live_md::line_prefix(&line, false).1.min(line.len());
                if c >= content {
                    if empty {
                        // Enter on an empty item ends the list.
                        self.ed.replace(Some(lb), "");
                    } else {
                        self.ed.replace(None, &format!("\n{prefix}"));
                    }
                    self.changed(cx);
                    return;
                }
            }
        }
        self.ed.replace(None, "\n");
        self.changed(cx);
    }

    fn backspace(&mut self, word: bool, cx: &mut Context<Self>) {
        if self.ed.sel.is_empty() && !word {
            // Right after a list/quote marker, Backspace removes the marker.
            let c = self.ed.cursor();
            let lb = self.line_at(c);
            let line = &self.ed.text[lb.clone()];
            let (kind, content) = live_md::line_prefix(line, false);
            let marker_kind = matches!(kind, LineKind::Bullet | LineKind::Ordered | LineKind::Task(_) | LineKind::Quote);
            if marker_kind && content > 0 && c == lb.start + content {
                self.ed.replace(Some(lb.start..c), "");
                self.changed(cx);
                return;
            }
        }
        if self.ed.backspace(word) {
            self.changed(cx);
        }
    }

    fn indent(&mut self, outdent: bool, cx: &mut Context<Self>) {
        let lb = self.line_at(self.ed.cursor());
        let in_list = !matches!(
            live_md::line_prefix(&self.ed.text[lb.clone()], false).0,
            LineKind::Para | LineKind::Blank | LineKind::Heading(_)
        );
        let multi = self.ed.text[self.ed.sel.clone()].contains('\n');
        if !outdent && !in_list && !multi {
            self.insert("    ", cx);
            return;
        }
        self.edit_lines(
            |line| {
                if outdent {
                    let n = if line.starts_with('\t') { 1 } else { line.bytes().take(2).take_while(|&b| b == b' ').count() };
                    (n > 0).then(|| (0..n, String::new()))
                } else {
                    (!line.is_empty()).then(|| (0..0, "  ".to_string()))
                }
            },
            cx,
        );
    }

    fn move_lines(&mut self, up: bool, cx: &mut Context<Self>) {
        let block = self.selected_lines();
        let text = self.ed.text.clone();
        let (a, h) = (self.ed.anchor(), self.ed.cursor());
        if up {
            if block.start == 0 {
                return;
            }
            let prev = self.line_at(block.start - 1);
            let new = format!("{}\n{}", &text[block.clone()], &text[prev.clone()]);
            let shift = prev.len() + 1;
            self.ed.replace(Some(prev.start..block.end), &new);
            self.ed.sel = a.min(h) - shift..a.max(h) - shift;
        } else {
            if block.end >= text.len() {
                return;
            }
            let next = self.line_at(block.end + 1);
            let new = format!("{}\n{}", &text[next.clone()], &text[block.clone()]);
            let shift = next.len() + 1;
            self.ed.replace(Some(block.start..next.end), &new);
            self.ed.sel = a.min(h) + shift..a.max(h) + shift;
        }
        self.ed.reversed = h < a;
        self.changed(cx);
    }

    /// Ctrl+B / Ctrl+I / Ctrl+E / Ctrl+Shift+X: wrap or unwrap the selection.
    fn toggle_wrap(&mut self, m: &str, cx: &mut Context<Self>) {
        let sel = self.ed.sel.clone();
        let t = &self.ed.text;
        let n = m.len();
        if sel.is_empty() {
            let c = sel.start;
            if t[..c].ends_with(m) && t[c..].starts_with(m) {
                self.ed.replace(Some(c - n..c + n), "");
                self.ed.move_to(c - n);
            } else {
                self.ed.replace(None, &format!("{m}{m}"));
                self.ed.move_to(c + n);
            }
        } else {
            let inner = t[sel.clone()].to_string();
            if inner.len() >= 2 * n && inner.starts_with(m) && inner.ends_with(m) {
                let stripped = inner[n..inner.len() - n].to_string();
                self.ed.replace(Some(sel.clone()), &stripped);
                self.ed.select_range(sel.start..sel.start + stripped.len());
            } else if sel.start >= n && t[..sel.start].ends_with(m) && t[sel.end..].starts_with(m) {
                self.ed.replace(Some(sel.start - n..sel.end + n), &inner);
                self.ed.select_range(sel.start - n..sel.end - n);
            } else {
                self.ed.replace(Some(sel.clone()), &format!("{m}{inner}{m}"));
                self.ed.select_range(sel.start + n..sel.end + n);
            }
        }
        self.changed(cx);
    }

    fn insert_link(&mut self, cx: &mut Context<Self>) {
        let sel = self.ed.sel.clone();
        let inner = self.ed.text[sel.clone()].to_string();
        if inner.starts_with("http://") || inner.starts_with("https://") {
            self.ed.replace(None, &format!("[]({inner})"));
            self.ed.move_to(sel.start + 1);
        } else {
            self.ed.replace(None, &format!("[{inner}]()"));
            let c = if inner.is_empty() { sel.start + 1 } else { sel.start + inner.len() + 3 };
            self.ed.move_to(c);
        }
        self.changed(cx);
    }

    /// Ticks or unticks the task on the line starting at `line_start`.
    pub fn toggle_task(&mut self, line_start: usize, cx: &mut Context<Self>) {
        let lb = self.line_at(line_start);
        if let Some((at, checked)) = live_md::task_mark(&self.ed.text[lb.clone()]) {
            let (a, h, rev) = (self.ed.sel.start, self.ed.sel.end, self.ed.reversed);
            self.ed.replace(Some(lb.start + at..lb.start + at + 1), if checked { " " } else { "x" });
            self.ed.sel = a..h;
            self.ed.reversed = rev;
            self.version += 1;
            self.unannounced_edit = true;
            self.schedule_save(cx);
            cx.notify();
        }
    }

    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        self.ed.select_all();
        cx.notify();
    }

    pub fn copy(&self, cx: &mut Context<Self>) {
        if let Some(t) = self.ed.selected_text() {
            cx.write_to_clipboard(ClipboardItem::new_string(t.to_string()));
        }
    }

    pub fn cut(&mut self, cx: &mut Context<Self>) {
        if let Some(t) = self.ed.selected_text().map(str::to_string) {
            cx.write_to_clipboard(ClipboardItem::new_string(t));
            self.ed.replace(None, "");
            self.changed(cx);
        }
    }

    /// Pastes text, or images and files from the clipboard as markdown
    /// (images are copied next to the document so the links travel with it).
    pub fn paste(&mut self, cx: &mut Context<Self>) {
        let files = crate::media::read_files_from_clipboard(cx);
        if !files.is_empty() {
            let mut out = Vec::new();
            if !files.media.is_empty() && self.path.is_none() {
                self.save_now(cx);
            }
            let dir = self.path.as_ref().and_then(|p| p.parent().map(Path::to_path_buf));
            for m in files.media {
                let name = m
                    .original_filename
                    .clone()
                    .or_else(|| m.preview_path.file_name().map(|n| n.to_string_lossy().into_owned()))
                    .unwrap_or_else(|| "image.png".into());
                let source = m.source_path.clone().unwrap_or(m.preview_path.clone());
                match &dir {
                    Some(dir) => {
                        let dest = unique_path(&dir.join("attachments"), &name);
                        let copied = std::fs::create_dir_all(dir.join("attachments")).and_then(|_| std::fs::copy(&source, &dest));
                        if copied.is_ok() {
                            let file = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(name);
                            out.push(format!("![{}](attachments/{})", alt_from(&file), link_path(&file)));
                        }
                    }
                    None => out.push(format!("![{}](<{}>)", alt_from(&name), source.to_string_lossy().replace('\\', "/"))),
                }
            }
            for p in files.paths {
                let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                out.push(format!("[{name}](<{}>)", p.to_string_lossy().replace('\\', "/")));
            }
            if !out.is_empty() {
                self.insert(&out.join("\n"), cx);
            }
            return;
        }
        if let Some(text) = cx.read_from_clipboard().and_then(|i| i.text()) {
            self.insert(&text.replace("\r\n", "\n"), cx);
        }
    }

    pub fn undo(&mut self, cx: &mut Context<Self>) {
        if self.ed.undo() {
            self.changed(cx);
        }
    }

    pub fn redo(&mut self, cx: &mut Context<Self>) {
        if self.ed.redo() {
            self.changed(cx);
        }
    }

    // -----------------------------------------------------------------------
    // Caret movement
    // -----------------------------------------------------------------------

    fn go(&mut self, to: usize, extend: bool, cx: &mut Context<Self>) {
        if extend {
            self.ed.select_to(to);
        } else {
            self.ed.move_to(to);
        }
        self.moved(cx);
    }

    /// Home: first to where the line's content starts (after a list marker or
    /// indent), then to the very start.
    fn home(&mut self, extend: bool, cx: &mut Context<Self>) {
        let c = self.ed.cursor();
        let lb = self.line_at(c);
        let line = &self.ed.text[lb.clone()];
        let (kind, content) = live_md::line_prefix(line, false);
        let content = match kind {
            LineKind::Para | LineKind::Blank | LineKind::Table | LineKind::Rule => line.len() - line.trim_start().len(),
            _ => content.min(line.len()),
        };
        let target = if c == lb.start + content || content == 0 { lb.start } else { lb.start + content };
        self.go(target, extend, cx);
    }

    /// Up/Down (and PageUp/PageDown with `page`), across lines and widgets.
    fn vertical(&mut self, down: bool, extend: bool, page: Option<Pixels>, cx: &mut Context<Self>) {
        let Some((caret, lh)) = self.point_for_index(self.ed.cursor()) else {
            // Not laid out yet: fall back to the neighbouring source line.
            let lb = self.line_at(self.ed.cursor());
            let target = if down {
                if lb.end >= self.ed.text.len() { self.ed.text.len() } else { self.line_at(lb.end + 1).start }
            } else if lb.start == 0 {
                0
            } else {
                self.line_at(lb.start - 1).start
            };
            self.go(target, extend, cx);
            return;
        };
        let x = *self.preferred_x.get_or_insert(caret.x);
        let step = page.unwrap_or(lh);
        let y = if down { caret.y + step + lh * 0.5 } else { caret.y - step + lh * 0.5 };
        let target = {
            let geoms = self.geoms.borrow();
            let inside = geoms.iter().find(|g| y >= g.bounds.top() && y < g.bounds.bottom());
            match inside {
                Some(g) if g.text.is_some() => Self::index_in_geom(g, point(x, y)),
                Some(g) => if down { g.src.start } else { g.src.end },
                None if down => match geoms.iter().find(|g| g.bounds.top() >= y) {
                    Some(g) if g.text.is_some() => Self::index_in_geom(g, point(x, g.bounds.top() + px(1.))),
                    Some(g) => g.src.start,
                    None => self.ed.text.len(),
                },
                None => match geoms.iter().rev().find(|g| g.bounds.bottom() <= y) {
                    Some(g) if g.text.is_some() => Self::index_in_geom(g, point(x, g.bounds.bottom() - px(1.))),
                    Some(g) => g.src.end,
                    None => 0,
                },
            }
        };
        let keep = self.preferred_x;
        self.go(target.min(self.ed.text.len()), extend, cx);
        self.preferred_x = keep;
        if page.is_some() {
            let mut off = self.scroll.offset();
            let max = self.scroll.max_offset().y;
            off.y = if down { (off.y - step).max(-max) } else { (off.y + step).min(px(0.)) };
            self.scroll.set_offset(off);
        }
    }

    // -----------------------------------------------------------------------
    // Input
    // -----------------------------------------------------------------------

    /// Handles a key press; returns whether it was consumed.
    pub fn key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let ks = &ev.keystroke;
        let m = ks.modifiers;
        let ctrl = m.control || m.platform;
        let key = ks.key.as_str();
        let keep_x = matches!(key, "up" | "down" | "pageup" | "pagedown");
        let viewport = self.scroll.bounds().size.height - px(48.);

        let handled = if ctrl && !m.alt {
            match key {
                "a" => {
                    self.select_all(cx);
                    true
                }
                "c" => {
                    self.copy(cx);
                    true
                }
                "x" if m.shift => {
                    self.toggle_wrap("~~", cx);
                    true
                }
                "x" => {
                    self.cut(cx);
                    true
                }
                "v" => {
                    self.paste(cx);
                    true
                }
                "z" if m.shift => {
                    self.redo(cx);
                    true
                }
                "z" => {
                    self.undo(cx);
                    true
                }
                "y" => {
                    self.redo(cx);
                    true
                }
                "s" => {
                    self.save_now(cx);
                    true
                }
                "b" => {
                    self.toggle_wrap("**", cx);
                    true
                }
                "i" => {
                    self.toggle_wrap("*", cx);
                    true
                }
                "e" => {
                    self.toggle_wrap("`", cx);
                    true
                }
                "k" => {
                    self.insert_link(cx);
                    true
                }
                "enter" => {
                    self.edit_lines(|line| Some(live_md::cycle_task(line)), cx);
                    true
                }
                "0" | "1" | "2" | "3" | "4" | "5" | "6" => {
                    let level = key.parse::<u8>().unwrap_or(0);
                    self.edit_lines(|line| Some(live_md::set_heading(line, level)), cx);
                    true
                }
                "backspace" => {
                    self.backspace(true, cx);
                    true
                }
                "delete" => {
                    if self.ed.delete(true) {
                        self.changed(cx);
                    }
                    true
                }
                "left" | "right" => {
                    let c = self.ed.cursor();
                    let t = if key == "left" { prev_word(&self.ed.text, c) } else { next_word(&self.ed.text, c) };
                    self.go(t, m.shift, cx);
                    true
                }
                "home" | "end" => {
                    let t = if key == "home" { 0 } else { self.ed.text.len() };
                    self.go(t, m.shift, cx);
                    true
                }
                _ => false,
            }
        } else if m.alt && !ctrl && matches!(key, "up" | "down") {
            self.move_lines(key == "up", cx);
            true
        } else if !m.alt {
            match key {
                "enter" => {
                    self.newline(m.shift, cx);
                    true
                }
                "tab" => {
                    self.indent(m.shift, cx);
                    true
                }
                "backspace" => {
                    self.backspace(false, cx);
                    true
                }
                "delete" => {
                    if self.ed.delete(false) {
                        self.changed(cx);
                    }
                    true
                }
                "left" | "right" => {
                    let c = self.ed.cursor();
                    let t = if !m.shift && !self.ed.sel.is_empty() {
                        if key == "left" { self.ed.sel.start } else { self.ed.sel.end }
                    } else if key == "left" {
                        prev_char(&self.ed.text, c)
                    } else {
                        next_char(&self.ed.text, c)
                    };
                    self.go(t, m.shift, cx);
                    true
                }
                "up" | "down" => {
                    self.vertical(key == "down", m.shift, None, cx);
                    true
                }
                "pageup" | "pagedown" => {
                    self.vertical(key == "pagedown", m.shift, Some(viewport.max(px(80.))), cx);
                    true
                }
                "home" => {
                    self.home(m.shift, cx);
                    true
                }
                "end" => {
                    let t = self.line_at(self.ed.cursor()).end;
                    self.go(t, m.shift, cx);
                    true
                }
                "escape" if !self.ed.sel.is_empty() => {
                    let c = self.ed.cursor();
                    self.ed.move_to(c);
                    cx.notify();
                    true
                }
                _ => false,
            }
        } else {
            false
        };
        if handled && !keep_x {
            self.preferred_x = None;
        }
        let _ = window;
        handled
    }

    /// A left or right press over the document; returns whether it was consumed.
    pub fn mouse_down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let p = ev.position;
        enum Hit {
            Widget,
            Box(usize),
            Link { label: String, target: String, image: bool, anchor: Point<Pixels> },
            Text(usize),
        }
        let focused = self.focus_handle.is_focused(window);
        let hit = {
            let geoms = self.geoms.borrow();
            let Some(gi) = Self::geom_index_at(&geoms, p) else { return false };
            let g = &geoms[gi];
            match &g.text {
                None if g.bounds.contains(&p) => Hit::Widget,
                None => Hit::Text(g.src.start),
                Some((lines, styled)) => {
                    let disp = lines.index_for_point(p);
                    let over_text = lines.bounds.contains(&p)
                        && p.x <= lines.position_for_index(styled.display.len()).x + px(2.);
                    let active = focused && self.ed.sel.start <= g.src.end && self.ed.sel.end >= g.src.start;
                    let ctrl = ev.modifiers.control || ev.modifiers.platform;
                    let in_box = styled
                        .checkbox
                        .as_ref()
                        .is_some_and(|cb| checkbox_rect(lines, cb.start).dilate(px(3.)).contains(&p));
                    let link = styled
                        .links
                        .iter()
                        .find(|l| over_text && disp >= l.disp.start && disp < l.disp.end)
                        .filter(|_| ev.button == MouseButton::Left && ev.click_count == 1 && !ev.modifiers.shift && (!active || ctrl));
                    if in_box && ev.button == MouseButton::Left {
                        Hit::Box(g.src.start)
                    } else if let Some(l) = link {
                        let at = lines.position_for_index(l.disp.start);
                        Hit::Link {
                            label: l.label.clone(),
                            target: l.target.clone(),
                            image: l.image,
                            anchor: point(at.x, at.y + lines.line_height + px(6.)),
                        }
                    } else {
                        Hit::Text(Self::index_in_geom(g, p))
                    }
                }
            }
        };
        match hit {
            Hit::Widget => false,
            Hit::Box(line_start) => {
                self.toggle_task(line_start, cx);
                true
            }
            Hit::Link { label, target, image, anchor } => {
                cx.emit(DocEvent::FollowLink { label, target, image, anchor });
                true
            }
            Hit::Text(ix) => {
                window.focus(&self.focus_handle, cx);
                let ix = clamp_boundary(&self.ed.text, ix);
                match ev.button {
                    MouseButton::Left => match ev.click_count {
                        2 => self.ed.select_range(word_range(&self.ed.text, ix)),
                        n if n >= 3 => {
                            let lb = self.line_at(ix);
                            let end = if lb.end < self.ed.text.len() { lb.end + 1 } else { lb.end };
                            self.ed.select_range(lb.start..end);
                        }
                        _ if ev.modifiers.shift => self.ed.select_to(ix),
                        _ => {
                            self.ed.move_to(ix);
                            self.selecting = true;
                        }
                    },
                    MouseButton::Right => {
                        if !(self.ed.sel.start <= ix && ix <= self.ed.sel.end && !self.ed.sel.is_empty()) {
                            self.ed.move_to(ix);
                        }
                    }
                    _ => {}
                }
                self.preferred_x = None;
                cx.notify();
                true
            }
        }
    }

    /// Extends a drag selection to `p`.
    pub fn drag_to(&mut self, p: Point<Pixels>, cx: &mut Context<Self>) {
        if let Some(ix) = self.index_for_point(p) {
            if ix != self.ed.cursor() {
                self.ed.select_to(ix);
                cx.notify();
            }
        }
    }

    /// Puts the caret at `ix` and focuses the editor (editing a widget's source).
    pub fn edit_at(&mut self, ix: usize, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus_handle, cx);
        self.ed.move_to(ix.min(self.ed.text.len()));
        self.moved(cx);
    }

    fn utf16_to_utf8(&self, u16ix: usize) -> usize {
        let mut u8ix = 0;
        let mut n = 0;
        for ch in self.ed.text.chars() {
            if n >= u16ix {
                break;
            }
            n += ch.len_utf16();
            u8ix += ch.len_utf8();
        }
        u8ix
    }

    fn utf8_to_utf16(&self, u8ix: usize) -> usize {
        self.ed.text[..u8ix.min(self.ed.text.len())].chars().map(char::len_utf16).sum()
    }

    fn range_from_utf16(&self, r: &Range<usize>) -> Range<usize> {
        self.utf16_to_utf8(r.start)..self.utf16_to_utf8(r.end)
    }

    fn range_to_utf16(&self, r: &Range<usize>) -> Range<usize> {
        self.utf8_to_utf16(r.start)..self.utf8_to_utf16(r.end)
    }

    pub fn marked_range(&self) -> Option<Range<usize>> {
        self.marked.clone()
    }
}

impl EntityInputHandler for DocEditor {
    fn text_for_range(&mut self, range: Range<usize>, actual: &mut Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        let r = self.range_from_utf16(&range);
        actual.replace(self.range_to_utf16(&r));
        Some(self.ed.text[r].to_string())
    }

    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: self.range_to_utf16(&self.ed.sel), reversed: self.ed.reversed })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked.as_ref().map(|r| self.range_to_utf16(r))
    }

    fn unmark_text(&mut self, _: &mut Window, _: &mut Context<Self>) {
        self.marked = None;
    }

    fn replace_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, _: &mut Window, cx: &mut Context<Self>) {
        let range = range.map(|r| self.range_from_utf16(&r)).or(self.marked.take());
        self.ed.replace(range, &text.replace("\r\n", "\n"));
        self.marked = None;
        self.changed(cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        new_sel: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range.map(|r| self.range_from_utf16(&r)).or(self.marked.clone()).unwrap_or(self.ed.sel.clone());
        self.ed.replace(Some(range.clone()), text);
        self.marked = (!text.is_empty()).then(|| range.start..range.start + text.len());
        if let Some(ns) = new_sel {
            let base16 = self.utf8_to_utf16(range.start);
            let r = self.range_from_utf16(&(base16 + ns.start..base16 + ns.end));
            self.ed.select_range(r);
        }
        self.changed(cx);
    }

    fn bounds_for_range(&mut self, range: Range<usize>, _: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let r = self.range_from_utf16(&range);
        let (a, lh) = self.point_for_index(r.start)?;
        let b = self.point_for_index(r.end).map(|(p, _)| p).unwrap_or(a);
        Some(Bounds::from_corners(a, point(b.x.max(a.x + px(1.)), b.y.max(a.y) + lh)))
    }

    fn character_index_for_point(&mut self, p: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        let ix = self.index_for_point(p)?;
        Some(self.utf8_to_utf16(ix))
    }
}

// ---------------------------------------------------------------------------
// File naming
// ---------------------------------------------------------------------------

fn truncate_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n - 1).collect::<String>().trim_end())
    }
}

/// `My Plan: v2!` → `my-plan-v2`.
pub fn slug(title: &str) -> String {
    let mut out = String::new();
    for c in title.chars() {
        if c.is_alphanumeric() {
            out.extend(c.to_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 48 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() || out == "untitled" { "note".into() } else { out }
}

fn unique_path(dir: &Path, file: &str) -> PathBuf {
    let p = Path::new(file);
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let mut candidate = dir.join(format!("{stem}{ext}"));
    let mut n = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem}-{n}{ext}"));
        n += 1;
    }
    candidate
}

fn unique_note_path(dir: &Path, title: &str) -> PathBuf {
    unique_path(dir, &format!("{}.md", slug(title)))
}

fn alt_from(file: &str) -> String {
    Path::new(file).file_stem().map(|s| s.to_string_lossy().replace(['-', '_'], " ")).unwrap_or_default()
}

fn link_path(file: &str) -> String {
    if file.contains(' ') { format!("<{file}>") } else { file.to_string() }
}

// ---------------------------------------------------------------------------
// Line element
// ---------------------------------------------------------------------------

/// How a line reads: its type size, rhythm and colour.
#[derive(Clone, Copy)]
pub struct LineLook {
    pub font_size: Pixels,
    pub line_height: Pixels,
    pub color: Hsla,
    pub weight: FontWeight,
    pub mono: bool,
}

/// The square a task's box is drawn in.
pub fn checkbox_rect(lines: &TextLines, disp: usize) -> Bounds<Pixels> {
    let p = lines.position_for_index(disp);
    let s = px(15.);
    Bounds::new(point(p.x + px(1.), p.y + (lines.line_height - s) / 2.), size(s, s))
}

/// One source line, drawn with live-preview styling, plus caret and selection.
pub struct LineElement {
    pub editor: Entity<DocEditor>,
    pub src: Range<usize>,
    pub styled: Rc<StyledLine>,
    pub look: LineLook,
    /// Extra styles for display ranges (link kinds), applied over the flags.
    pub overrides: Vec<(Range<usize>, SpanStyle)>,
    /// Shown, dim, while the document is empty.
    pub placeholder: Option<SharedString>,
    /// Display index of the caret, when this line holds it and the editor is focused.
    pub caret: Option<usize>,
    /// Display range to highlight (`end` past the text paints the newline).
    pub selection: Option<Range<usize>>,
    pub focused: bool,
    /// Where to record this row's height (see `DocEditor::row_height`), and
    /// what the row adds around the text (its gap and padding).
    pub row: Option<(u64, Pixels)>,
    measured: Rc<RefCell<Option<Shaped>>>,
}

impl LineElement {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        editor: Entity<DocEditor>,
        src: Range<usize>,
        styled: Rc<StyledLine>,
        look: LineLook,
        overrides: Vec<(Range<usize>, SpanStyle)>,
        placeholder: Option<SharedString>,
        caret: Option<usize>,
        selection: Option<Range<usize>>,
        focused: bool,
        row: Option<(u64, Pixels)>,
    ) -> Self {
        Self { editor, src, styled, look, overrides, placeholder, caret, selection, focused, row, measured: Rc::new(RefCell::new(None)) }
    }

    fn runs(&self, window: &Window) -> (SharedString, Vec<TextRun>) {
        let mut base = window.text_style();
        base.color = self.look.color;
        base.font_weight = self.look.weight;
        if self.look.mono {
            base.font_family = MONO_FONT.into();
        }
        if let Some(ph) = &self.placeholder {
            let mut run = base.to_run(ph.len());
            run.color = colors::TEXT_MUTED().into();
            return (ph.clone(), vec![run]);
        }
        let text = &self.styled.display;
        if text.is_empty() {
            return (SharedString::default(), vec![base.to_run(0)]);
        }
        // Cut the line at every style boundary, then style each piece.
        let mut cuts: Vec<usize> = vec![0, text.len()];
        for (r, _) in &self.styled.spans {
            cuts.extend([r.start, r.end]);
        }
        for (r, _) in &self.overrides {
            cuts.extend([r.start, r.end]);
        }
        cuts.retain(|&c| c <= text.len() && text.is_char_boundary(c));
        cuts.sort_unstable();
        cuts.dedup();
        let mut runs = Vec::with_capacity(cuts.len());
        for w in cuts.windows(2) {
            let (a, b) = (w[0], w[1]);
            if a == b {
                continue;
            }
            let flags = self
                .styled
                .spans
                .iter()
                .filter(|(r, _)| r.start <= a && b <= r.end)
                .fold(0u8, |acc, (_, f)| acc | f);
            let mut run = base.to_run(b - a);
            if flags & live_md::BOLD != 0 {
                run.font.weight = if self.look.weight >= FontWeight::SEMIBOLD { FontWeight::BOLD } else { FontWeight::SEMIBOLD };
            }
            if flags & live_md::ITALIC != 0 {
                run.font.style = FontStyle::Italic;
            }
            if flags & live_md::CODE != 0 {
                run.font.family = MONO_FONT.into();
                run.background_color = Some(colors::BG_ACTIVE().into());
                run.color = gpui::rgb(0xe4e4e7).into();
            }
            if flags & live_md::STRIKE != 0 {
                run.strikethrough = Some(StrikethroughStyle { thickness: px(1.), color: Some(colors::TEXT_SECONDARY().into()) });
                run.color = colors::TEXT_SECONDARY().into();
            }
            if flags & live_md::LINK != 0 {
                run.color = colors::ACCENT_BLUE().into();
            }
            if flags & live_md::GLYPH != 0 {
                run.color = colors::TEXT_SECONDARY().into();
            }
            if flags & live_md::MARKER != 0 {
                run.color = colors::TEXT_MUTED().into();
                run.background_color = None;
                run.font.weight = self.look.weight;
            }
            for (r, st) in &self.overrides {
                if r.start <= a && b <= r.end && flags & live_md::MARKER == 0 {
                    if let Some(c) = st.color {
                        run.color = c;
                    }
                    if st.background.is_some() {
                        run.background_color = st.background;
                    }
                    if let Some(w) = st.weight {
                        run.font.weight = w;
                    }
                    if st.underline {
                        run.underline = Some(UnderlineStyle { color: Some(run.color), thickness: px(1.), wavy: false });
                    }
                }
            }
            runs.push(run);
        }
        (SharedString::from(text.clone()), runs)
    }
}

pub struct LinePrepaint {
    hitbox: Hitbox,
    lines: Rc<TextLines>,
}

impl Element for LineElement {
    type RequestLayoutState = ();
    type PrepaintState = Option<LinePrepaint>;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&InspectorElementId>, window: &mut Window, _: &mut App) -> (LayoutId, ()) {
        let (text, runs) = self.runs(window);
        *self.measured.borrow_mut() = Some(Shaped {
            text,
            runs,
            font_size: self.look.font_size,
            line_height: self.look.line_height,
            wraps: true,
            entries: Vec::new(),
        });
        let measured = self.measured.clone();
        let id = window.request_measured_layout(Style::default(), move |known, available, window, _| {
            let wrap = known.width.or(match available.width {
                AvailableSpace::Definite(w) => Some(w),
                _ => None,
            });
            let mut sz = measured.borrow_mut().as_mut().map(|s| s.measure(wrap, window)).unwrap_or_default();
            sz.width = wrap.unwrap_or(sz.width);
            sz
        });
        (id, ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        cx: &mut App,
    ) -> Option<LinePrepaint> {
        let mut shaped = self.measured.borrow_mut().take()?;
        let lines = Rc::new(TextLines { lines: shaped.lines_for(bounds.size.width, window), line_height: shaped.line_height, bounds });
        // The placeholder is drawn, but the line is empty for hit-testing.
        let styled = if self.placeholder.is_some() { Rc::new(placeholder_line()) } else { self.styled.clone() };
        let geom_lines = if self.placeholder.is_some() {
            Rc::new(TextLines { lines: Vec::new(), line_height: shaped.line_height, bounds })
        } else {
            lines.clone()
        };
        let editor = self.editor.read(cx);
        editor.geoms.borrow_mut().push(LineGeom { src: self.src.clone(), bounds, text: Some((geom_lines, styled)) });
        if let Some((key, extra)) = self.row {
            editor.set_row_height(key, bounds.size.height + extra);
        }
        let hitbox = window.insert_hitbox(bounds, HitboxBehavior::Normal);
        Some(LinePrepaint { hitbox, lines })
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        prepaint: &mut Option<LinePrepaint>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(LinePrepaint { hitbox, lines }) = prepaint.take() else { return };
        let styled = &self.styled;

        // Links read as links: a hand over them wherever a click follows them.
        let hovered = hitbox.is_hovered(window);
        let mouse = window.mouse_position();
        let ctrl = window.modifiers().control || window.modifiers().platform;
        let editing = self.caret.is_some() || self.selection.is_some();
        let over_link = hovered && self.placeholder.is_none() && (!editing || ctrl) && {
            let d = lines.index_for_point(mouse);
            let within = mouse.x <= lines.position_for_index(styled.display.len()).x + px(2.);
            within && styled.links.iter().any(|l| d >= l.disp.start && d < l.disp.end)
        };
        let over_box = hovered
            && styled.checkbox.as_ref().is_some_and(|cb| checkbox_rect(&lines, cb.start).dilate(px(3.)).contains(&mouse));
        window.set_cursor_style(if over_link || over_box { CursorStyle::PointingHand } else { CursorStyle::IBeam }, &hitbox);

        lines.paint(window, cx, true);
        if let Some(sel) = self.selection.clone() {
            let c: Hsla = if self.focused { colors::SELECTION().into() } else { tint(colors::SELECTION(), 0.22).into() };
            for r in lines.selection_rects(sel) {
                window.paint_quad(gpui::fill(r, c));
            }
        }
        lines.paint(window, cx, false);

        if let Some(cb) = &styled.checkbox {
            let checked = matches!(styled.kind, LineKind::Task(true));
            let r = checkbox_rect(&lines, cb.start);
            let border = if checked || over_box { colors::ACCENT_GREEN() } else { colors::BORDER_STRONG() };
            let bg = if checked { pill_bg(colors::ACCENT_GREEN()) } else { colors::BG_SURFACE() };
            window.paint_quad(quad(r, px(4.), bg, px(1.), border, BorderStyle::default()));
            if checked {
                let (o, s) = (r.origin, r.size.width);
                let mut path = PathBuilder::stroke(px(1.6));
                path.move_to(point(o.x + s * 0.26, o.y + s * 0.53));
                path.line_to(point(o.x + s * 0.43, o.y + s * 0.70));
                path.line_to(point(o.x + s * 0.75, o.y + s * 0.33));
                if let Ok(path) = path.build() {
                    window.paint_path(path, colors::ACCENT_GREEN());
                }
            }
        }

        if styled.kind == LineKind::Rule && styled.display.is_empty() {
            let y = bounds.top() + bounds.size.height / 2.;
            window.paint_quad(gpui::fill(Bounds::new(point(bounds.left(), y), size(bounds.size.width, px(1.))), colors::BORDER_STRONG()));
        }

        if let Some(c) = self.caret {
            let p = if self.placeholder.is_some() { bounds.origin } else { lines.position_for_index(c) };
            let h = self.look.line_height;
            let inset = ((h - self.look.font_size * 1.25) / 2.).max(px(1.));
            window.paint_quad(gpui::fill(
                Bounds::new(point(p.x, p.y + inset), size(px(1.5), h - inset * 2.)),
                colors::ACCENT_BLUE(),
            ));
        }

        if let Some(m) = self.editor.read(cx).marked_range() {
            if m.start >= self.src.start && m.end <= self.src.end {
                let a = styled.map.to_disp(m.start - self.src.start);
                let b = styled.map.to_disp(m.end - self.src.start);
                for r in lines.selection_rects(a..b) {
                    window.paint_quad(gpui::fill(
                        Bounds::new(point(r.left(), r.bottom() - px(2.)), size(r.size.width, px(1.))),
                        colors::TEXT_SECONDARY(),
                    ));
                }
            }
        }
    }
}

fn placeholder_line() -> StyledLine {
    StyledLine {
        kind: LineKind::Blank,
        display: String::new(),
        map: DispMap::default(),
        spans: Vec::new(),
        links: Vec::new(),
        checkbox: None,
        content_start: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_and_titles() {
        assert_eq!(slug("My Plan: v2!"), "my-plan-v2");
        assert_eq!(slug("   "), "note");
        assert_eq!(slug("Untitled"), "note");
        assert_eq!(truncate_chars("abcdef", 4), "abc…");
    }
}
