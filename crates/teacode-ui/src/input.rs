//! Text input with a real caret, mouse/keyboard selection, IME support,
//! undo/redo, and inline `@mention` highlighting.

use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;

use gpui::prelude::FluentBuilder;
use gpui::{
    div, fill, point, px, size, App, AvailableSpace, Bounds, ClipboardItem, Context, CursorStyle,
    Element, ElementId, ElementInputHandler, Entity, EntityInputHandler, EventEmitter, FocusHandle,
    Focusable, GlobalElementId, Hsla, InspectorElementId, InteractiveElement,
    IntoElement, KeyDownEvent, LayoutId, Modifiers, TextRun, TextStyle, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    ParentElement, Pixels, Point, Render, ScrollHandle, SharedString, StatefulInteractiveElement,
    Rgba, Style, Styled, UTF16Selection, Window,
};

use crate::icons::{icon, Icon};
use crate::live_md::{self, LineClass, SourceStyle};
use crate::md_edit;
use crate::mentions::{pill_delete_range, replace_display, snap_out_of_pill, to_canonical, widen_to_pills, DisplayText, Edge, ModelHandle, Pill};
use crate::scroll::ScrollAreaExt;
use crate::media::{read_files_from_clipboard, IncomingFiles};
use crate::selection::{build_runs, chip_suffix_text, chip_text, CHIP_PAD_X, word_range, Shaped, SpanStyle, TextLines};
use crate::theme::colors;

pub enum TextInputEvent {
    Submit(String),
    Changed(String),
    /// A recognised `@mention` token was clicked; `anchor` is its window-space top-left.
    MentionClicked { range: Range<usize>, alias: String, anchor: Point<Pixels> },
    /// A model pill was clicked; `handle` is its `@model:"…"` handle and
    /// `anchor` its window-space top-left.
    PillClicked { handle: String, anchor: Point<Pixels> },
    /// A recognised `$macro` token was clicked; `anchor` is its window-space top-left.
    MacroClicked { name: String, anchor: Point<Pixels> },
    /// Files (clipboard images, copied files or folders) were pasted into this input.
    FilesPasted(IncomingFiles),
    /// An inline media token (e.g. `[image #1]`) was clicked.
    MediaClicked { name: String },
    /// A hex/rgba colour literal in the input was clicked.
    ColorClicked { range: Range<usize>, color: crate::prompt_link::Rgba8, anchor: Point<Pixels> },
    /// An inline Tab ID token (e.g. `s-abc:browser:b-1`) was clicked.
    TabLinkClicked { tab_id: String },
    /// A mentioned file (`@plan.md`, `@plan.md:12-40`) was clicked.
    FileClicked { label: String, lines: Option<(u32, u32)> },
    ContextMenu(Point<Pixels>),
}

// ---------------------------------------------------------------------------
// Pure editing core
// ---------------------------------------------------------------------------

#[derive(Clone, PartialEq, Debug)]
struct Snapshot {
    text: String,
    sel: Range<usize>,
    pills: Vec<Pill>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum EditKind {
    None,
    Typing,
    Other,
}

pub struct Editor {
    pub text: String,
    pub sel: Range<usize>,
    pub reversed: bool,
    /// Atomic model pills over `text` (see `crate::mentions`): edits never
    /// cut one and the caret never rests inside one.
    pub pills: Vec<Pill>,
    undo: Vec<Snapshot>,
    redo: Vec<Snapshot>,
    last_edit: EditKind,
}

impl Editor {
    pub fn new() -> Self {
        Self {
            text: String::new(),
            sel: 0..0,
            reversed: false,
            pills: Vec::new(),
            undo: Vec::new(),
            redo: Vec::new(),
            last_edit: EditKind::None,
        }
    }

    pub fn cursor(&self) -> usize {
        if self.reversed { self.sel.start } else { self.sel.end }
    }

    pub fn anchor(&self) -> usize {
        if self.reversed { self.sel.end } else { self.sel.start }
    }

    pub fn selected_text(&self) -> Option<&str> {
        (!self.sel.is_empty()).then(|| &self.text[self.sel.clone()])
    }

    fn snapshot(&mut self, kind: EditKind) {
        // Consecutive typed characters coalesce into one undo step.
        if kind == EditKind::Typing && self.last_edit == EditKind::Typing {
            return;
        }
        self.undo.push(Snapshot { text: self.text.clone(), sel: self.sel.clone(), pills: self.pills.clone() });
        if self.undo.len() > 200 {
            self.undo.remove(0);
        }
        self.redo.clear();
        self.last_edit = kind;
    }

    pub fn move_to(&mut self, ix: usize) {
        let ix = snap_out_of_pill(&self.pills, clamp_boundary(&self.text, ix), None);
        self.sel = ix..ix;
        self.reversed = false;
        self.last_edit = EditKind::None;
    }

    pub fn select_to(&mut self, ix: usize) {
        let ix = clamp_boundary(&self.text, ix);
        let anchor = self.anchor();
        // A selection takes a pill whole: its moving end leaves the pill away from the anchor.
        let ix = snap_out_of_pill(&self.pills, ix, Some(if ix < anchor { Edge::Start } else { Edge::End }));
        if ix < anchor {
            self.sel = ix..anchor;
            self.reversed = true;
        } else {
            self.sel = anchor..ix;
            self.reversed = false;
        }
        self.last_edit = EditKind::None;
    }

    pub fn select_range(&mut self, r: Range<usize>) {
        let (a, b) = (clamp_boundary(&self.text, r.start), clamp_boundary(&self.text, r.end));
        self.sel = if self.pills.is_empty() { a..b } else if a == b { let c = snap_out_of_pill(&self.pills, a, None); c..c } else { widen_to_pills(&self.pills, a, b) };
        self.reversed = false;
    }

    /// The text with each pill back to its handle (what is sent and saved).
    pub fn canonical(&self) -> String {
        if self.pills.is_empty() {
            return self.text.clone();
        }
        to_canonical(&self.text, &self.pills)
    }

    /// Replaces everything with `d` (one undo step), caret at the end.
    pub fn set_display(&mut self, d: DisplayText) {
        self.snapshot(EditKind::Other);
        self.last_edit = EditKind::Other;
        self.text = d.text;
        self.pills = d.pills;
        let c = self.text.len();
        self.sel = c..c;
        self.reversed = false;
    }

    /// Puts a pill for `handle` (`@label`) over `range`, a space after it, and the caret after that.
    pub fn insert_pill(&mut self, range: Range<usize>, handle: &str, label: &str) {
        let range = clamp_boundary(&self.text, range.start)..clamp_boundary(&self.text, range.end);
        let range = if range.is_empty() { let c = snap_out_of_pill(&self.pills, range.start, Some(Edge::End)); c..c } else { widen_to_pills(&self.pills, range.start, range.end) };
        self.snapshot(EditKind::Other);
        self.last_edit = EditKind::Other;
        let d = DisplayText { text: std::mem::take(&mut self.text), pills: std::mem::take(&mut self.pills) };
        let (next, cursor) = crate::mentions::insert_pill(&d, range.start, range.end, handle, label);
        self.text = next.text;
        self.pills = next.pills;
        self.sel = cursor..cursor;
        self.reversed = false;
    }

    /// Removes the pill at `range` and one space after it (or before it, at the end).
    pub fn remove_pill(&mut self, range: Range<usize>) {
        let mut r = range;
        if self.text[r.end..].starts_with(' ') {
            r.end += 1;
        } else if r.start > 0 && self.text[..r.start].ends_with(' ') {
            r.start -= 1;
        }
        self.replace(Some(r), "");
        self.last_edit = EditKind::Other;
    }

    pub fn select_all(&mut self) {
        self.sel = 0..self.text.len();
        self.reversed = false;
    }

    /// Replaces `range` (or the selection) with `new`, recording undo.
    pub fn replace(&mut self, range: Option<Range<usize>>, new: &str) {
        let range = range.unwrap_or(self.sel.clone());
        let range = clamp_boundary(&self.text, range.start)..clamp_boundary(&self.text, range.end);
        let typing = new.chars().count() == 1 && !new.contains(char::is_whitespace) && range.is_empty();
        self.snapshot(if typing { EditKind::Typing } else { EditKind::Other });
        if !typing {
            self.last_edit = EditKind::Other;
        }
        if self.pills.is_empty() {
            self.text.replace_range(range.clone(), new);
            let c = range.start + new.len();
            self.sel = c..c;
            self.reversed = false;
            return;
        }
        // Only what really changes is replaced, so rewriting a whole line
        // (a list marker, a heading) keeps the pills on it.
        let old = &self.text[range.clone()];
        let mut p = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b).count();
        while !(old.is_char_boundary(p) && new.is_char_boundary(p)) {
            p -= 1;
        }
        let mut s = old[p..].bytes().rev().zip(new[p..].bytes().rev()).take_while(|(a, b)| a == b).count();
        while !(old.is_char_boundary(old.len() - s) && new.is_char_boundary(new.len() - s)) {
            s -= 1;
        }
        let (rs, re) = (range.start + p, range.end - s);
        let ins = &new[p..new.len() - s];
        let widened = widen_to_pills(&self.pills, rs, re);
        let d = DisplayText { text: std::mem::take(&mut self.text), pills: std::mem::take(&mut self.pills) };
        let (next, cursor) = replace_display(&d, rs, re, ins);
        self.text = next.text;
        self.pills = next.pills;
        let c = if widened == (rs..re) {
            range.start + new.len()
        } else {
            cursor + if widened.end == re { s } else { 0 }
        };
        let c = clamp_boundary(&self.text, c);
        self.sel = c..c;
        self.reversed = false;
    }

    pub fn backspace(&mut self, word: bool) -> bool {
        if self.sel.is_empty() {
            let c = self.cursor();
            if c == 0 {
                return false;
            }
            let to = match pill_delete_range(&self.pills, c, false) {
                Some(r) => r.start,
                None if word => prev_word(&self.text, c),
                None => prev_char(&self.text, c),
            };
            self.sel = to..c;
        }
        self.replace(None, "");
        self.last_edit = EditKind::Other;
        true
    }

    pub fn delete(&mut self, word: bool) -> bool {
        if self.sel.is_empty() {
            let c = self.cursor();
            if c >= self.text.len() {
                return false;
            }
            let to = match pill_delete_range(&self.pills, c, true) {
                Some(r) => r.end,
                None if word => next_word(&self.text, c),
                None => next_char(&self.text, c),
            };
            self.sel = c..to;
        }
        self.replace(None, "");
        self.last_edit = EditKind::Other;
        true
    }

    pub fn undo(&mut self) -> bool {
        let Some(prev) = self.undo.pop() else { return false };
        self.redo.push(Snapshot { text: self.text.clone(), sel: self.sel.clone(), pills: self.pills.clone() });
        self.text = prev.text;
        self.sel = prev.sel;
        self.pills = prev.pills;
        self.reversed = false;
        self.last_edit = EditKind::None;
        true
    }

    pub fn redo(&mut self) -> bool {
        let Some(next) = self.redo.pop() else { return false };
        self.undo.push(Snapshot { text: self.text.clone(), sel: self.sel.clone(), pills: self.pills.clone() });
        self.text = next.text;
        self.sel = next.sel;
        self.pills = next.pills;
        self.reversed = false;
        self.last_edit = EditKind::None;
        true
    }

    /// Start/end of the logical (newline-delimited) line containing `ix`.
    pub fn line_bounds(&self, ix: usize) -> Range<usize> {
        let start = self.text[..ix].rfind('\n').map(|p| p + 1).unwrap_or(0);
        let end = self.text[ix..].find('\n').map(|p| ix + p).unwrap_or(self.text.len());
        start..end
    }
}

pub(crate) fn clamp_boundary(s: &str, mut ix: usize) -> usize {
    ix = ix.min(s.len());
    while ix > 0 && !s.is_char_boundary(ix) {
        ix -= 1;
    }
    ix
}

pub(crate) fn prev_char(s: &str, ix: usize) -> usize {
    s[..ix].char_indices().next_back().map(|(i, _)| i).unwrap_or(0)
}

pub(crate) fn next_char(s: &str, ix: usize) -> usize {
    s[ix..].chars().next().map(|c| ix + c.len_utf8()).unwrap_or(s.len())
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

pub(crate) fn prev_word(s: &str, ix: usize) -> usize {
    let mut it = s[..ix].char_indices().rev().peekable();
    while let Some(&(_, c)) = it.peek() {
        if is_word_char(c) {
            break;
        }
        it.next();
    }
    let mut pos = None;
    while let Some(&(i, c)) = it.peek() {
        if !is_word_char(c) {
            break;
        }
        pos = Some(i);
        it.next();
    }
    pos.unwrap_or_else(|| it.peek().map(|(i, c)| i + c.len_utf8()).unwrap_or(0))
}

pub(crate) fn next_word(s: &str, ix: usize) -> usize {
    let mut it = s[ix..].char_indices().peekable();
    while let Some(&(_, c)) = it.peek() {
        if is_word_char(c) {
            break;
        }
        it.next();
    }
    while let Some(&(_, c)) = it.peek() {
        if !is_word_char(c) {
            break;
        }
        it.next();
    }
    it.peek().map(|(i, _)| ix + i).unwrap_or(s.len())
}

/// The mentions a message starts with (`@a @b #2, text`, each optionally
/// followed by a comma or colon), in order. These decide who answers, as in
/// the daemon's routing; a mention after any other text is only named.
pub fn leading_mention_ranges(text: &str, aliases: &[String]) -> Vec<(Range<usize>, String)> {
    let mut out = Vec::new();
    let mut pos = 0;
    for (r, label) in mention_ranges(text, aliases) {
        if !text[pos..r.start].chars().all(char::is_whitespace) {
            break;
        }
        let rest = &text[r.end..];
        let punct = usize::from(rest.starts_with(',') || rest.starts_with(':'));
        if !rest[punct..].chars().next().is_none_or(char::is_whitespace) {
            break;
        }
        pos = r.end + punct;
        out.push((r, label));
    }
    out
}

/// `@alias` tokens (start of text or after whitespace) whose alias is known.
pub fn mention_ranges(text: &str, aliases: &[String]) -> Vec<(Range<usize>, String)> {
    let mut out = Vec::new();
    let mut prev: Option<char> = None;
    for (i, c) in text.char_indices() {
        if c == '@' && prev.is_none_or(char::is_whitespace) {
            let rest = &text[i + 1..];
            let len: usize = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
                .map(char::len_utf8)
                .sum();
            let alias = &rest[..len];
            if !alias.is_empty() && aliases.iter().any(|a| a.eq_ignore_ascii_case(alias)) {
                let mut end = i + 1 + len;
                let mut label = alias.to_string();
                let after = &text[end..];
                if let Some(after_hash) = after.strip_prefix(" #") {
                    let num_len: usize = after_hash
                        .chars()
                        .take_while(|c| c.is_ascii_digit())
                        .map(char::len_utf8)
                        .sum();
                    if num_len > 0 {
                        let num = &after_hash[..num_len];
                        end += 2 + num_len;
                        label = format!("{alias} #{num}");
                    }
                }
                out.push((i..end, label));
            }
        }
        prev = Some(c);
    }
    out
}

/// Finds inline media tokens like `[image #1]`, `[video #2]`, `[audio #1]` matching `names`.
pub fn media_token_ranges(text: &str, names: &[String]) -> Vec<(Range<usize>, String)> {
    let mut out = Vec::new();
    for name in names {
        let token = format!("[{name}]");
        let mut start = 0;
        while let Some(pos) = text[start..].find(&token) {
            let abs = start + pos;
            let end = abs + token.len();
            out.push((abs..end, name.clone()));
            start = end;
        }
    }
    out.sort_by_key(|(r, _)| r.start);
    out
}

/// Length of a `:12` / `:12-40` line suffix at the start of `rest` (0 if none).
/// A trailing `-` still being typed (`:12-`) counts, so the chip holds while typing.
pub fn line_suffix_len(rest: &str) -> usize {
    let Some(after) = rest.strip_prefix(':') else { return 0 };
    let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    let a = digits(after);
    if a == 0 {
        return 0;
    }
    let mut len = 1 + a;
    if let Some(tail) = after[a..].strip_prefix('-') {
        len += 1 + digits(tail);
    }
    len
}

/// The lines a `:12` / `:12-40` suffix names, 1-based and ordered.
pub fn parse_line_suffix(suffix: &str) -> Option<(u32, u32)> {
    let body = suffix.strip_prefix(':')?;
    let (a, b) = body.split_once('-').unwrap_or((body, ""));
    let a: u32 = a.parse().ok().filter(|n| *n > 0)?;
    let b: u32 = b.parse().ok().filter(|n| *n > 0).unwrap_or(a);
    Some((a.min(b), a.max(b)))
}

/// `@label` file mentions for the given labels, standing alone as words. A
/// token may carry a line range (`@plan.md:12-40`), included in its range.
pub fn file_token_ranges(text: &str, labels: &[String]) -> Vec<(Range<usize>, String)> {
    let mut out: Vec<(Range<usize>, String)> = Vec::new();
    // Longest first, so `@docs/plan.md` wins over a `@plan.md` inside it.
    let mut labels: Vec<&String> = labels.iter().collect();
    labels.sort_by_key(|l| std::cmp::Reverse(l.len()));
    for label in labels {
        let token = format!("@{label}");
        let mut start = 0;
        while let Some(pos) = text[start..].find(&token) {
            let abs = start + pos;
            let mut end = abs + token.len();
            end += line_suffix_len(&text[end..]);
            let before_ok = text[..abs].chars().next_back().is_none_or(char::is_whitespace);
            let after_ok = text[end..].chars().next().is_none_or(|c| c.is_whitespace() || matches!(c, ',' | ';' | ':' | '!' | '?' | ')' | '.'));
            let free = !out.iter().any(|(r, _)| r.start < end && abs < r.end);
            if before_ok && after_ok && free {
                out.push((abs..end, label.clone()));
            }
            start = end;
        }
    }
    out.sort_by_key(|(r, _)| r.start);
    out
}

/// Where a file token's line suffix starts and the lines it names, if it has one.
pub fn file_token_lines(text: &str, range: &Range<usize>, label: &str) -> Option<(Range<usize>, (u32, u32))> {
    let suffix_start = range.start + 1 + label.len();
    let suffix = text.get(suffix_start..range.end).filter(|s| !s.is_empty())?;
    parse_line_suffix(suffix).map(|lines| (suffix_start..range.end, lines))
}

/// Mention query detector that also supports multi-word model/tier searches like `@sonnet low`
/// or `@claude sonnet high` without reopening the picker when typing normal prose after an
/// already-accepted `@Agent ` mention.
pub fn active_mention_query_for_models(
    text: &str,
    cursor: usize,
    models: &[crate::protocol::ModelInfo],
    active_at_start: Option<usize>,
) -> Option<(Range<usize>, String)> {
    let before = &text[..cursor.min(text.len())];
    let at = before.rfind('@')?;
    if before[..at].chars().next_back().is_some_and(|c| !c.is_whitespace()) {
        return None;
    }
    let query = &before[at + 1..];
    if !query
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ':' | '/' | ' '))
    {
        return None;
    }
    if !query.contains(' ') {
        return Some((at..cursor, query.to_string()));
    }
    if query.starts_with(' ') || query.contains("  ") {
        return None;
    }
    let words: Vec<&str> = query.split_whitespace().collect();
    if words.is_empty() || words.len() > 3 {
        return None;
    }
    let first_is_exact_alias = models
        .iter()
        .any(|m| m.agent_alias.eq_ignore_ascii_case(words[0]));
    if first_is_exact_alias && active_at_start != Some(at) {
        return None;
    }
    let trimmed = query.trim();
    if crate::util::search_picker_entries(models, trimmed, true).is_empty() {
        return None;
    }
    Some((at..cursor, query.to_string()))
}

fn is_macro_prefix_boundary(prev: Option<char>) -> bool {
    prev.is_none_or(|c| c.is_whitespace() || matches!(c, '(' | '[' | '"' | '\''))
}

/// Recognized `$macro` tokens (start of text or after whitespace/opening delimiter).
pub fn macro_ranges(text: &str, names: &[String]) -> Vec<(Range<usize>, String)> {
    if names.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut prev: Option<char> = None;
    for (i, c) in text.char_indices() {
        if c == '$' && is_macro_prefix_boundary(prev) {
            let rest = &text[i + 1..];
            let mut chars = rest.chars();
            if chars.next().is_some_and(|ch| ch.is_ascii_alphabetic()) {
                let len: usize = rest
                    .chars()
                    .take_while(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | ':'))
                    .map(char::len_utf8)
                    .sum();
                let token = &rest[..len];
                if !token.is_empty() && names.iter().any(|n| n.eq_ignore_ascii_case(token)) {
                    out.push((i..i + 1 + len, token.to_string()));
                }
            }
        }
        prev = Some(c);
    }
    out
}

/// The `$query` being typed at `cursor`, if any: (range of `$query`, query).
/// Ignores `$` followed by digits (e.g. `$50`) or mid-word `$`.
pub fn active_macro_query(text: &str, cursor: usize) -> Option<(Range<usize>, String)> {
    let before = &text[..cursor.min(text.len())];
    let dollar = before.rfind('$')?;
    let prev = before[..dollar].chars().next_back();
    if !is_macro_prefix_boundary(prev) {
        return None;
    }
    let query = &before[dollar + 1..];
    if !query.is_empty() {
        let mut chars = query.chars();
        if !chars.next().is_some_and(|c| c.is_ascii_alphabetic()) {
            return None;
        }
        if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')) {
            return None;
        }
    }
    Some((dollar..cursor, query.to_string()))
}

/// The `/command` being typed at the very start of the composer, if any:
/// `(range of /query, query without leading '/')`.
pub fn active_slash_query(text: &str, cursor: usize) -> Option<(Range<usize>, String)> {
    let cursor = cursor.min(text.len());
    if cursor == 0 || !text.starts_with('/') {
        return None;
    }
    let before = &text[..cursor];
    let query = &before[1..];
    if !query.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_')) {
        return None;
    }
    Some((0..cursor, query.to_string()))
}

// ---------------------------------------------------------------------------
// GPUI view
// ---------------------------------------------------------------------------

pub struct TextInput {
    pub ed: Editor,
    pub placeholder: SharedString,
    pub focus_handle: FocusHandle,
    pub multiline: bool,
    marked: Option<Range<usize>>,
    selecting: bool,
    layout: Option<Rc<TextLines>>,
    mention_aliases: Vec<String>,
    macro_names: Vec<String>,
    media_tokens: Vec<String>,
    file_tokens: Vec<String>,
    accepts_media: bool,
    highlight_colors: bool,
    scroll: ScrollHandle,
    scroll_ctl: crate::scroll::ScrollCtl,
    reveal_cursor: bool,
    preferred_x: Option<Pixels>,
    /// The pill a right-click landed on, for the app's menu (see `take_context_pill`).
    context_pill: Option<String>,
    max_height: Pixels,
    leading_icon: Option<Icon>,
    /// Sized like the other 32px fields (search, sheet fields) instead of a
    /// roomier message line.
    field: bool,
    /// No box of its own (it sits inside one, as in the find pill).
    bare: bool,
    /// How much of its box shows (0..=1), for one that leaves and comes back: unlike `bare`, the
    /// text stays where it is.
    pub boxed: f32,
    /// Live inline markdown: styled as typed (markup dimmed, never hidden),
    /// with the doc editor's formatting shortcuts while focused.
    markdown: bool,
    /// A suggested prompt shown in place of the placeholder while empty;
    /// Tab or Right takes it (see `crate::app::ghost_text`).
    ghost: Option<SharedString>,
    /// Shown as asterisks (a token), byte for byte so offsets still line up.
    masked: bool,
    id: SharedString,
}

impl TextInput {
    pub fn new(placeholder: impl Into<SharedString>, multiline: bool, cx: &mut Context<Self>) -> Self {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Self {
            ed: Editor::new(),
            placeholder: placeholder.into(),
            focus_handle: cx.focus_handle(),
            multiline,
            marked: None,
            selecting: false,
            layout: None,
            mention_aliases: Vec::new(),
            macro_names: Vec::new(),
            media_tokens: Vec::new(),
            file_tokens: Vec::new(),
            accepts_media: false,
            highlight_colors: false,
            scroll: ScrollHandle::new(),
            scroll_ctl: Default::default(),
            reveal_cursor: false,
            preferred_x: None,
            context_pill: None,
            max_height: if multiline { px(220.) } else { px(22.) },
            leading_icon: None,
            field: false,
            bare: false,
            boxed: 1.0,
            markdown: false,
            ghost: None,
            masked: false,
            id: SharedString::from(format!("text-input-{n}")),
        }
    }

    pub fn with_leading_icon(mut self, which: Icon) -> Self {
        self.leading_icon = Some(which);
        self
    }

    /// A 32px field, to sit in a row beside 32px buttons.
    /// Drops the field's own background and border.
    pub fn bare(mut self) -> Self {
        self.bare = true;
        self
    }

    /// Shows what is typed as asterisks, as a password field does.
    pub fn masked(mut self) -> Self {
        self.masked = true;
        self
    }

    pub fn with_field_height(mut self) -> Self {
        self.field = true;
        self
    }

    /// Live inline markdown and its formatting shortcuts (the chat composer).
    pub fn with_markdown(mut self, enabled: bool) -> Self {
        self.markdown = enabled;
        self
    }

    pub fn with_media_paste(mut self, enabled: bool) -> Self {
        self.accepts_media = enabled;
        self
    }

    pub fn with_color_swatches(mut self, enabled: bool) -> Self {
        self.highlight_colors = enabled;
        self
    }

    pub fn set_file_tokens(&mut self, labels: Vec<String>) {
        self.file_tokens = labels;
    }

    pub fn set_media_tokens(&mut self, names: Vec<String>) {
        self.media_tokens = names;
    }

    pub fn set_placeholder(&mut self, placeholder: impl Into<SharedString>) {
        let next: SharedString = placeholder.into();
        if self.placeholder != next {
            self.placeholder = next;
        }
    }

    pub fn value(&self) -> &str {
        &self.ed.text
    }

    /// The text with model pills as their handles: what to send or save.
    pub fn canonical_value(&self) -> String {
        self.ed.canonical()
    }

    pub fn pills(&self) -> &[Pill] {
        &self.ed.pills
    }

    /// The handle of the pill the last right-click landed on (taken once).
    pub fn take_context_pill(&mut self) -> Option<String> {
        self.context_pill.take()
    }

    /// Loads canonical text (handles become pills labelled by `label_for`, and
    /// instance handles by `instance_for`).
    pub fn set_canonical(
        &mut self,
        text: &str,
        label_for: impl Fn(&ModelHandle) -> String,
        instance_for: impl Fn(&str) -> String,
        device_for: impl Fn(&str) -> String,
        cx: &mut Context<Self>,
    ) {
        let d = crate::mentions::to_display_all(text, label_for, instance_for, device_for);
        self.ed.set_display(d);
        self.changed(cx);
    }

    /// Relabels pills (a nickname changed, subagents listed) without touching the undo history.
    pub fn relabel_pills(
        &mut self,
        label_for: impl Fn(&ModelHandle) -> String,
        instance_for: impl Fn(&str) -> String,
        device_for: impl Fn(&str) -> String,
        cx: &mut Context<Self>,
    ) {
        if self.ed.pills.is_empty() {
            return;
        }
        let d = crate::mentions::to_display_all(&self.ed.canonical(), label_for, instance_for, device_for);
        if d.text != self.ed.text {
            self.ed.text = d.text;
            self.ed.pills = d.pills;
            let c = self.ed.text.len();
            self.ed.sel = c..c;
            self.ed.reversed = false;
            self.changed(cx);
        }
    }

    /// Puts a pill for `handle` over `range` (see [`Editor::insert_pill`]).
    pub fn insert_pill(&mut self, range: Range<usize>, handle: &str, label: &str, cx: &mut Context<Self>) {
        self.ed.insert_pill(range, handle, label);
        self.changed(cx);
    }

    /// Removes the pill at `range` with the space beside it.
    pub fn remove_pill(&mut self, range: Range<usize>, cx: &mut Context<Self>) {
        self.ed.remove_pill(range);
        self.changed(cx);
    }

    pub fn set_ghost(&mut self, ghost: Option<String>, cx: &mut Context<Self>) {
        let next = ghost.map(SharedString::from);
        if self.ghost != next {
            self.ghost = next;
            cx.notify();
        }
    }

    pub fn cursor(&self) -> usize {
        self.ed.cursor()
    }

    pub fn set_mention_aliases(&mut self, aliases: Vec<String>) {
        self.mention_aliases = aliases;
    }

    pub fn set_macro_names(&mut self, names: Vec<String>) {
        self.macro_names = names;
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.reveal_cursor = true;
        self.preferred_x = None;
        cx.emit(TextInputEvent::Changed(self.ed.text.clone()));
        cx.notify();
    }

    pub fn clear(&mut self, cx: &mut Context<Self>) {
        if !self.ed.text.is_empty() {
            self.ed.select_all();
            self.ed.replace(None, "");
        }
        self.changed(cx);
    }

    pub fn set_value(&mut self, text: &str, cx: &mut Context<Self>) {
        self.ed.select_all();
        self.ed.replace(None, text);
        self.changed(cx);
    }

    /// Replaces `range` with `text` and places the caret after it.
    pub fn replace_range(&mut self, range: Range<usize>, text: &str, cx: &mut Context<Self>) {
        self.ed.replace(Some(range), text);
        self.changed(cx);
    }

    pub fn insert(&mut self, text: &str, cx: &mut Context<Self>) {
        self.ed.replace(None, text);
        self.changed(cx);
    }

    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        self.ed.select_all();
        cx.notify();
    }

    pub fn has_selection(&self) -> bool {
        !self.ed.sel.is_empty()
    }

    pub fn copy(&mut self, cx: &mut Context<Self>) {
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

    pub fn paste(&mut self, cx: &mut Context<Self>) {
        if self.accepts_media {
            let pasted = read_files_from_clipboard(cx);
            if !pasted.is_empty() {
                cx.emit(TextInputEvent::FilesPasted(pasted));
                return;
            }
        }
        if let Some(text) = cx.read_from_clipboard().and_then(|i| i.text()) {
            let text = text.replace("\r\n", "\n");
            let text = if self.multiline { text } else { text.replace('\n', " ") };
            self.ed.replace(None, &text);
            self.changed(cx);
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

    /// Window-space top-left of the glyph at `ix` (from the last paint).
    pub fn point_for_index(&self, ix: usize) -> Option<Point<Pixels>> {
        self.layout.as_ref().map(|l| l.position_for_index(ix.min(self.ed.text.len())))
    }

    fn index_for_mouse(&self, p: Point<Pixels>) -> usize {
        match &self.layout {
            Some(l) if !self.ed.text.is_empty() => l.index_for_point(p),
            _ => 0,
        }
    }

    fn vertical_move(&mut self, down: bool, extend: bool, cx: &mut Context<Self>) -> bool {
        self.vertical_move_by(down, extend, None, cx)
    }

    /// Moves the caret a line (or `page` px) up or down, keeping its x.
    fn vertical_move_by(&mut self, down: bool, extend: bool, page: Option<Pixels>, cx: &mut Context<Self>) -> bool {
        let Some(l) = self.layout.clone() else { return false };
        let cur = l.position_for_index(self.ed.cursor());
        let x = *self.preferred_x.get_or_insert(cur.x);
        let step = page.unwrap_or(l.line_height);
        let y = if down { cur.y + step + l.line_height * 0.5 } else { cur.y - step + l.line_height * 0.5 };
        let target = if y < l.bounds.top() {
            0
        } else if y > l.bounds.bottom() {
            self.ed.text.len()
        } else {
            l.index_for_point(point(x, y))
        };
        let keep_x = self.preferred_x;
        if extend { self.ed.select_to(target) } else { self.ed.move_to(target) }
        self.preferred_x = keep_x;
        self.reveal_cursor = true;
        cx.notify();
        true
    }

    /// Everything drawn as a chip in the current text, each token once and
    /// earlier kinds first; a file outranks a model alias that happens to
    /// share its first word. The optional range is a file token's line suffix.
    fn chip_tokens(&self) -> Vec<(Range<usize>, Rgba, Option<Range<usize>>)> {
        let text = &self.ed.text;
        let mut tokens: Vec<(Range<usize>, Rgba, Option<Range<usize>>)> = Vec::new();
        // Model pills first: they are atomic, and their ` · device` reads muted.
        // Device pills (`@device:"…"`) read as a device: their own colour, no suffix.
        for p in &self.ed.pills {
            if p.handle.starts_with(crate::mentions::DEVICE_HANDLE_PREFIX) {
                tokens.push((p.range(), colors::ACCENT_LEAF(), None));
                continue;
            }
            let suffix = pill_device_suffix(text, p);
            tokens.push((p.range(), colors::ACCENT_BLUE(), suffix));
        }
        for (r, label) in file_token_ranges(text, &self.file_tokens) {
            if tokens.iter().any(|(er, _, _)| er.start < r.end && r.start < er.end) {
                continue;
            }
            let suffix = file_token_lines(text, &r, &label).map(|(s, _)| s);
            tokens.push((r, colors::ACCENT_AMBER(), suffix));
        }
        let kinds: [(Vec<Range<usize>>, Rgba); 4] = [
            (mention_ranges(text, &self.mention_aliases).into_iter().map(|(r, _)| r).collect(), colors::ACCENT_BLUE()),
            (macro_ranges(text, &self.macro_names).into_iter().map(|(r, _)| r).collect(), colors::ACCENT_PURPLE()),
            (media_token_ranges(text, &self.media_tokens).into_iter().map(|(r, _)| r).collect(), colors::ACCENT_GREEN()),
            (tab_id_ranges(text).into_iter().map(|(r, _)| r).collect(), colors::ACCENT_BLUE()),
        ];
        for (ranges, accent) in kinds {
            for r in ranges {
                if !tokens.iter().any(|(er, _, _)| er.start < r.end && r.start < er.end) {
                    tokens.push((r, accent, None));
                }
            }
        }
        tokens
    }

    /// Markdown shortcuts go first, so they win over the app's global
    /// bindings while this input has focus. Returns whether the key was taken.
    fn markdown_key(&mut self, m: Modifiers, key: &str, cx: &mut Context<Self>) -> bool {
        let chips: Vec<Range<usize>> = if self.markdown { self.chip_tokens().into_iter().map(|(r, _, _)| r).collect() } else { Vec::new() };
        match markdown_shortcut(&mut self.ed, m, key, &chips) {
            Some(changed) => {
                if changed {
                    self.changed(cx);
                }
                true
            }
            None => false,
        }
    }

    fn on_key_down(&mut self, ev: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let ks = &ev.keystroke;
        let m = ks.modifiers;
        let ctrl = m.control || m.platform;
        let key = ks.key.as_str();
        if !ctrl && !m.alt && !m.shift {
            let ghost = self.ghost.as_ref().map(|g| g.to_string());
            if let Some(text) = crate::app::ghost_text::accept_suggestion(&self.ed.text, ghost.as_deref(), key, self.marked.is_some(), false) {
                self.ed.replace(None, &text);
                self.changed(cx);
                cx.stop_propagation();
                return;
            }
        }
        if self.markdown && self.multiline && self.markdown_key(m, key, cx) {
            self.preferred_x = None;
            cx.stop_propagation();
            return;
        }
        let mut handled = true;
        let keep_x = matches!(key, "up" | "down" | "pageup" | "pagedown");

        if ctrl && !m.alt {
            match key {
                "a" => self.select_all(cx),
                "c" => {
                    if self.has_selection() {
                        self.copy(cx)
                    } else {
                        handled = false // let the app copy a chat selection instead
                    }
                }
                "x" => self.cut(cx),
                "v" => self.paste(cx),
                "z" if m.shift => self.redo(cx),
                "z" => self.undo(cx),
                "y" => self.redo(cx),
                "backspace" => {
                    if self.ed.backspace(true) {
                        self.changed(cx)
                    }
                }
                "delete" => {
                    if self.ed.delete(true) {
                        self.changed(cx)
                    }
                }
                "left" | "right" => {
                    let c = self.ed.cursor();
                    let t = if key == "left" { prev_word(&self.ed.text, c) } else { next_word(&self.ed.text, c) };
                    let t = snap_out_of_pill(&self.ed.pills, t, Some(if key == "left" { Edge::Start } else { Edge::End }));
                    if m.shift { self.ed.select_to(t) } else { self.ed.move_to(t) }
                    self.reveal_cursor = true;
                    cx.notify();
                }
                // An empty input has nowhere to go: Ctrl+Home/End scroll the
                // conversation instead (see `crate::scroll`).
                "home" | "end" if self.ed.text.is_empty() => handled = false,
                "home" | "end" => {
                    let t = if key == "home" { 0 } else { self.ed.text.len() };
                    if m.shift { self.ed.select_to(t) } else { self.ed.move_to(t) }
                    self.reveal_cursor = true;
                    cx.notify();
                }
                "enter" => handled = false, // Ctrl+Enter is left to the app
                _ => handled = false,
            }
        } else {
            match key {
                "enter" => {
                    if self.multiline && m.shift {
                        self.ed.replace(None, "\n");
                        self.changed(cx);
                    } else {
                        cx.emit(TextInputEvent::Submit(self.ed.text.clone()));
                    }
                }
                "backspace" => {
                    if self.ed.backspace(false) {
                        self.changed(cx)
                    }
                }
                "delete" => {
                    if self.ed.delete(false) {
                        self.changed(cx)
                    }
                }
                "left" | "right" => {
                    let c = self.ed.cursor();
                    let t = if !m.shift && !self.ed.sel.is_empty() {
                        if key == "left" { self.ed.sel.start } else { self.ed.sel.end }
                    } else if key == "left" {
                        snap_out_of_pill(&self.ed.pills, prev_char(&self.ed.text, c), Some(Edge::Start))
                    } else {
                        snap_out_of_pill(&self.ed.pills, next_char(&self.ed.text, c), Some(Edge::End))
                    };
                    if m.shift { self.ed.select_to(t) } else { self.ed.move_to(t) }
                    self.reveal_cursor = true;
                    cx.notify();
                }
                "up" | "down" if self.multiline => {
                    handled = self.vertical_move(key == "down", m.shift, cx);
                }
                // Only a multi-line input whose text overflows it pages its
                // caret; otherwise PgUp/PgDn scroll the conversation.
                // (Out of view over the window's top GPUI measures an overflow that isn't there.)
                "pageup" | "pagedown" if self.multiline && self.scroll.max_offset().y > px(0.5) && self.scroll.bounds().bottom() > px(0.) => {
                    let page = crate::scroll::page_px(f32::from(self.scroll.bounds().size.height));
                    handled = self.vertical_move_by(key == "pagedown", m.shift, Some(px(page)), cx);
                }
                // On the home view (no box) an empty prompt leaves them to the page.
                "home" | "end" if self.boxed == 0.0 && self.ed.text.is_empty() => handled = false,
                "home" | "end" => {
                    let lb = self.ed.line_bounds(self.ed.cursor());
                    let t = if key == "home" { lb.start } else { lb.end };
                    if m.shift { self.ed.select_to(t) } else { self.ed.move_to(t) }
                    self.reveal_cursor = true;
                    cx.notify();
                }
                "escape" if !self.ed.sel.is_empty() => {
                    let c = self.ed.cursor();
                    self.ed.move_to(c);
                    cx.notify();
                }
                _ => handled = false,
            }
        }
        if !keep_x && handled {
            self.preferred_x = None;
        }
        if handled {
            cx.stop_propagation();
        }
    }

    fn on_mouse_down(&mut self, ev: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus_handle, cx);
        let ix = self.index_for_mouse(ev.position);
        match ev.button {
            MouseButton::Left => {
                match ev.click_count {
                    2 => self.ed.select_range(word_range(&self.ed.text, ix)),
                    n if n >= 3 => {
                        let lb = self.ed.line_bounds(ix);
                        self.ed.select_range(lb)
                    }
                    _ => {
                        if ev.modifiers.shift {
                            self.ed.select_to(ix)
                        } else if let Some(p) = self.ed.pills.iter().find(|p| ix >= p.start && ix < p.end).cloned() {
                            self.ed.move_to(p.end);
                            let anchor = self.point_for_index(p.start).unwrap_or(ev.position);
                            cx.emit(TextInputEvent::PillClicked { handle: p.handle, anchor });
                        } else {
                            self.ed.move_to(ix);
                            self.selecting = true;
                            let file_hit = file_token_ranges(&self.ed.text, &self.file_tokens)
                                .into_iter()
                                .find(|(r, _)| ix >= r.start && ix < r.end)
                                .map(|(r, label)| {
                                    let lines = file_token_lines(&self.ed.text, &r, &label).map(|(_, l)| l);
                                    (label, lines)
                                });
                            let hit = mention_ranges(&self.ed.text, &self.mention_aliases)
                                .into_iter()
                                .find(|(r, _)| ix > r.start && ix < r.end || ix == r.start && ix < r.end);
                            if let Some((label, lines)) = file_hit {
                                cx.emit(TextInputEvent::FileClicked { label, lines });
                            } else if let Some((range, alias)) = hit {
                                let anchor = self.point_for_index(range.start).unwrap_or(ev.position);
                                cx.emit(TextInputEvent::MentionClicked { range, alias, anchor });
                            } else if let Some((range, name)) = macro_ranges(&self.ed.text, &self.macro_names)
                                .into_iter()
                                .find(|(r, _)| ix >= r.start && ix < r.end)
                            {
                                let anchor = self.point_for_index(range.start).unwrap_or(ev.position);
                                cx.emit(TextInputEvent::MacroClicked { name, anchor });
                            } else {
                                let media_hit = media_token_ranges(&self.ed.text, &self.media_tokens)
                                    .into_iter()
                                    .find(|(r, _)| ix >= r.start && ix < r.end);
                                if let Some((_, name)) = media_hit {
                                    cx.emit(TextInputEvent::MediaClicked { name });
                                } else {
                                    let tab_hit = tab_id_ranges(&self.ed.text)
                                        .into_iter()
                                        .find(|(r, _)| ix >= r.start && ix < r.end);
                                    if let Some((_, tab_id)) = tab_hit {
                                        cx.emit(TextInputEvent::TabLinkClicked { tab_id });
                                    } else if self.highlight_colors {
                                        let color_hit = crate::prompt_link::find_colors(&self.ed.text)
                                            .into_iter()
                                            .find(|(r, _)| ix >= r.start && ix < r.end);
                                        if let Some((range, color)) = color_hit {
                                            let anchor = self.point_for_index(range.start).unwrap_or(ev.position);
                                            cx.emit(TextInputEvent::ColorClicked { range, color, anchor });
                                    }
                                    }
                                }
                            }
                        }
                    }
                }
                self.preferred_x = None;
            }
            MouseButton::Right => {
                self.context_pill = self.ed.pills.iter().find(|p| ix >= p.start && ix < p.end).map(|p| p.handle.clone());
                if !(self.ed.sel.start <= ix && ix <= self.ed.sel.end && !self.ed.sel.is_empty()) {
                    self.ed.move_to(ix);
                }
                cx.emit(TextInputEvent::ContextMenu(ev.position));
                cx.stop_propagation();
            }
            _ => {}
        }
        cx.notify();
    }

    fn on_mouse_up(&mut self, _: &MouseUpEvent, _: &mut Window, _: &mut Context<Self>) {
        self.selecting = false;
    }

    fn on_mouse_move(&mut self, ev: &MouseMoveEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.selecting && ev.pressed_button == Some(MouseButton::Left) {
            let ix = self.index_for_mouse(ev.position);
            self.ed.select_to(ix);
            self.reveal_cursor = true;
            cx.notify();
        } else if self.selecting {
            self.selecting = false;
        }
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
}

impl EntityInputHandler for TextInput {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        actual: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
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
        let text = if self.multiline { text.to_string() } else { text.replace('\n', " ") };
        self.ed.replace(range, &text);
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
        let range = range
            .map(|r| self.range_from_utf16(&r))
            .or(self.marked.clone())
            .unwrap_or(self.ed.sel.clone());
        self.ed.replace(Some(range.clone()), text);
        self.marked = (!text.is_empty()).then(|| range.start..range.start + text.len());
        if let Some(ns) = new_sel {
            // new_sel is relative to the inserted text, in UTF-16.
            let base16 = self.utf8_to_utf16(range.start);
            let r = self.range_from_utf16(&(base16 + ns.start..base16 + ns.end));
            self.ed.select_range(r);
        }
        self.changed(cx);
    }

    fn bounds_for_range(&mut self, range: Range<usize>, _bounds: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let l = self.layout.as_ref()?;
        let r = self.range_from_utf16(&range);
        let a = l.position_for_index(r.start);
        let b = l.position_for_index(r.end);
        Some(Bounds::from_corners(a, point(b.x.max(a.x + px(1.)), b.y + l.line_height)))
    }

    fn character_index_for_point(&mut self, p: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        let ix = self.layout.as_ref()?.index_for_point(p);
        Some(self.utf8_to_utf16(ix))
    }
}

impl EventEmitter<TextInputEvent> for TextInput {}

impl Focusable for TextInput {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for TextInput {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let focused = self.focus_handle.is_focused(window);
        div()
            .id(self.id.clone())
            .key_context(if self.markdown { "TextInput Composer" } else { "TextInput" })
            .track_focus(&self.focus_handle)
            .cursor(CursorStyle::IBeam)
            .on_key_down(cx.listener(Self::on_key_down))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::on_mouse_down))
            .on_mouse_down(MouseButton::Right, cx.listener(Self::on_mouse_down))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::on_mouse_up))
            .on_mouse_move(cx.listener(Self::on_mouse_move))
            .w_full()
            .min_w_0()
            .px((px(10.0) - CHIP_PAD_X) * self.boxed)
            // Without its box the text itself lines up with what stands below it: the border and a
            // chip's padding go over the edge.
            .ml(-(px(1.0) + CHIP_PAD_X) * (1.0 - self.boxed))
            // Search-style fields (with a leading glyph) sit in toolbars beside
            // 32px buttons; message fields keep a roomier line.
            .py(px(if self.bare { 2.0 } else if self.leading_icon.is_some() || self.field { 5.0 } else { 7.0 }))
            .when(!self.bare, |d| {
                let edge = if focused { colors::BORDER_STRONG() } else { colors::BORDER_SUBTLE() };
                d.rounded(px(crate::theme::scale::RADIUS))
                    .bg(crate::theme::tint(colors::BG_SURFACE(), self.boxed))
                    .border_1()
                    .border_color(crate::theme::tint(edge, edge.a * self.boxed))
            })
            .when(self.bare, |d| d.px(px(0.)))
            .text_size(px(13.0))
            .line_height(px(20.0))
            .text_color(colors::TEXT_PRIMARY())
            .flex()
            .items_center()
            // Given more height than its lines need, the text stays at the top.
            .when(self.multiline, |d| d.items_start())
            .gap(px(7.0))
            .children(self.leading_icon.map(|ic| icon(ic, 13.0, colors::TEXT_MUTED())))
            .child(
                div()
                    .id(SharedString::from(format!("{}-scroll", self.id)))
                    .flex_1()
                    .min_w_0()
                    .max_h(self.max_height)
                    .overflow_y_scroll()
                    .scroll_with(&self.scroll, &self.scroll_ctl)
                    // Room for a chip's padding at the edges, inside the scroll's clip.
                    .child(div().px(CHIP_PAD_X).child(InputElement { input: cx.entity(), chips: Vec::new(), md: None })),
            )
    }
}

// ---------------------------------------------------------------------------
// Text element: shaping, selection, caret, IME registration
// ---------------------------------------------------------------------------

struct InputElement {
    input: Entity<TextInput>,
    /// Tokens to draw as chips, found while laying out the text.
    chips: Vec<(Range<usize>, Hsla)>,
    /// Live markdown styling, for a markdown input with text.
    md: Option<SourceStyle>,
}

type Measured = Rc<RefCell<Option<Shaped>>>;

impl Element for InputElement {
    type RequestLayoutState = Measured;
    type PrepaintState = Option<Rc<TextLines>>;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Measured) {
        let input = self.input.read(cx);
        let style = window.text_style();
        let font_size = style.font_size.to_pixels(window.rem_size());
        let line_height = style.line_height.to_pixels(font_size.into(), window.rem_size());

        let (text, runs): (SharedString, _) = if input.ed.text.is_empty() {
            let ph = input.ghost.clone().filter(|_| input.marked.is_none()).unwrap_or_else(|| input.placeholder.clone());
            // Without a box around it, it is what says where to write.
            let color = crate::theme::mix(colors::TEXT_SECONDARY(), colors::TEXT_MUTED(), input.boxed);
            let spans = vec![(0..ph.len(), SpanStyle { color: Some(color.into()), ..Default::default() })];
            let runs = build_runs(&ph, &style, &spans);
            (ph, runs)
        } else {
            let text = &input.ed.text;
            let tokens = input.chip_tokens();
            let mut spans: Vec<(Range<usize>, SpanStyle)> = Vec::new();
            for (r, accent, suffix) in &tokens {
                let is_pill = input.ed.pills.iter().any(|p| p.start == r.start);
                match suffix {
                    Some(sfx) if is_pill => {
                        spans.push((r.start..sfx.start, chip_text(*accent)));
                        spans.push((sfx.clone(), pill_device_text()));
                    }
                    Some(sfx) => {
                        spans.push((r.start..sfx.start, chip_text(*accent)));
                        spans.push((sfx.clone(), chip_suffix_text(*accent)));
                    }
                    None => spans.push((r.clone(), chip_text(*accent))),
                }
            }
            self.chips = tokens
                .iter()
                .filter(|(r, _, _)| input.marked.as_ref().is_none_or(|m| r.end <= m.start || r.start >= m.end))
                .map(|(r, accent, _)| (r.clone(), Hsla::from(*accent)))
                .collect();
            spans.sort_by_key(|(r, _)| r.start);
            if let Some(m) = &input.marked {
                spans.retain(|(r, _)| r.end <= m.start || r.start >= m.end);
                spans.push((m.clone(), SpanStyle { underline: true, ..Default::default() }));
                spans.sort_by_key(|(r, _)| r.start);
            }
            let runs = if input.markdown {
                let md = live_md::style_source(text);
                let runs = markdown_runs(text, &style, &md, &spans);
                self.md = Some(md);
                runs
            } else {
                build_runs(&input.ed.text, &style, &spans)
            };
            let shown = if input.masked { input.ed.text.chars().flat_map(|c| std::iter::repeat_n('*', c.len_utf8())).collect() } else { input.ed.text.clone() };
            (SharedString::from(shown), runs)
        };

        let measured: Measured = Rc::new(RefCell::new(Some(Shaped {
            text,
            runs,
            font_size,
            line_height,
            wraps: true,
            entries: Vec::new(),
        })));
        let m2 = measured.clone();
        let id = window.request_measured_layout(Style::default(), move |known, available, window, _| {
            let wrap = known.width.or(match available.width {
                AvailableSpace::Definite(w) => Some(w),
                _ => None,
            });
            let mut sz = m2.borrow_mut().as_mut().map(|s| s.measure(wrap, window)).unwrap_or_default();
            sz.width = wrap.unwrap_or(sz.width);
            sz
        });
        (id, measured)
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        measured: &mut Measured,
        window: &mut Window,
        cx: &mut App,
    ) -> Option<Rc<TextLines>> {
        let mut shaped = measured.borrow_mut().take()?;
        let line_height = shaped.line_height;
        let lines = Rc::new(TextLines { lines: shaped.lines_for(bounds.size.width, window), line_height, bounds });
        let caret = lines.position_for_index(self.input.read(cx).ed.cursor());
        self.input.update(cx, |input, _| {
            input.layout = Some(lines.clone());
            if input.reveal_cursor {
                input.reveal_cursor = false;
                let vb = input.scroll.bounds();
                let mut off = input.scroll.offset();
                if caret.y < vb.top() {
                    off.y += vb.top() - caret.y;
                } else if caret.y + line_height > vb.bottom() {
                    off.y -= caret.y + line_height - vb.bottom();
                }
                if off != input.scroll.offset() {
                    input.scroll.set_offset(off);
                    window.refresh();
                }
            }
        });
        Some(lines)
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut Measured,
        lines: &mut Option<Rc<TextLines>>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(lines) = lines.take() else { return };
        let input = self.input.read(cx);
        let focus = input.focus_handle.clone();
        let focused = focus.is_focused(window);
        let sel = input.ed.sel.clone();
        let cursor = input.ed.cursor();
        let empty = input.ed.text.is_empty();
        let caret_visible = focused && input.ed.sel.is_empty();
        let color_hits = if input.highlight_colors && !empty {
            crate::prompt_link::find_colors(&input.ed.text)
        } else {
            Vec::new()
        };

        window.handle_input(&focus, ElementInputHandler::new(bounds, self.input.clone()), cx);

        if let Some(md) = self.md.as_ref().filter(|_| !empty) {
            paint_markdown_blocks(window, &lines, md);
        }
        lines.paint(window, cx, true);
        if !empty {
            lines.paint_chips(window, &self.chips);
        }
        if !sel.is_empty() && !empty {
            let c: Hsla = if focused { colors::SELECTION().into() } else { crate::theme::tint(colors::SELECTION(), 0.22).into() };
            for r in lines.selection_rects(sel) {
                window.paint_quad(fill(r, c));
            }
        }
        lines.paint(window, cx, false);

        for (range, c) in color_hits {
            let col: Hsla = gpui::rgba(c.to_u32()).into();
            for r in lines.selection_rects(range) {
                let bar = Bounds::new(
                    point(r.origin.x, r.origin.y + r.size.height - px(2.5)),
                    size(r.size.width, px(2.5)),
                );
                window.paint_quad(fill(bar, col));
            }
        }

        if caret_visible {
            let p = if empty { bounds.origin } else { lines.position_for_index(cursor) };
            let caret: Hsla = colors::ACCENT_BLUE().into();
            window.paint_quad(fill(Bounds::new(point(p.x, p.y + px(2.)), size(px(1.5), lines.line_height - px(4.))), caret));
        }
    }
}

/// A markdown input's formatting keys (the doc editor's set, see `md_edit`):
/// `None` when `key` isn't one, else whether the text changed. Keys taken here
/// never reach the app's global bindings (Ctrl+B is bold here, not the sidebar).
pub(crate) fn markdown_shortcut(ed: &mut Editor, m: Modifiers, key: &str, chips: &[Range<usize>]) -> Option<bool> {
    let ctrl = m.control || m.platform;
    let changed = if ctrl && !m.alt {
        match key {
            "b" if !m.shift => {
                md_edit::toggle_wrap_around(ed, "**", chips)
            }
            "i" if !m.shift => {
                md_edit::toggle_wrap_around(ed, "*", chips)
            }
            "e" if !m.shift => {
                md_edit::toggle_wrap_around(ed, "`", chips)
            }
            "x" if m.shift => {
                md_edit::toggle_wrap_around(ed, "~~", chips)
            }
            "k" if !m.shift => {
                md_edit::insert_link_around(ed, chips)
            }
            "enter" if !m.shift => md_edit::cycle_task(ed),
            "0" | "1" | "2" | "3" | "4" | "5" | "6" if !m.shift => {
                md_edit::set_heading(ed, key.parse::<u8>().unwrap_or(0))
            }
            _ => return None,
        }
    } else if m.alt && !ctrl && !m.shift && matches!(key, "up" | "down") {
        md_edit::move_lines(ed, key == "up")
    } else if !ctrl && !m.alt {
        let fenced = md_edit::in_fence(&ed.text, ed.cursor());
        let multi_line = ed.text[ed.sel.clone()].contains('\n');
        match key {
            // Shift+Enter breaks the line, continuing a list or quote;
            // Enter sends, except inside a code block where it breaks too.
            "enter" if m.shift || fenced => {
                md_edit::newline(ed, !fenced);
                true
            }
            "tab" if fenced && !m.shift && !multi_line => {
                ed.replace(None, "    ");
                true
            }
            "tab" if fenced || multi_line || md_edit::caret_in_list(ed) => md_edit::indent_lines(ed, m.shift),
            "backspace" if !m.shift && md_edit::backspace_marker(ed) => true,
            _ => return None,
        }
    } else {
        return None;
    };
    Some(changed)
}

/// Runs for live markdown in an input: the markdown look (line classes and
/// inline flags, as in the doc editor), then `overlays` (chips, IME marking)
/// on top. `overlays` may overlap the markdown freely.
fn markdown_runs(text: &str, base: &TextStyle, md: &SourceStyle, overlays: &[(Range<usize>, SpanStyle)]) -> Vec<TextRun> {
    let mut cuts: Vec<usize> = vec![0, text.len()];
    for r in md.spans.iter().map(|(r, _)| r).chain(md.lines.iter().map(|(r, _)| r)).chain(overlays.iter().map(|(r, _)| r)) {
        cuts.extend([r.start, r.end]);
    }
    cuts.retain(|&c| c <= text.len() && text.is_char_boundary(c));
    cuts.sort_unstable();
    cuts.dedup();
    let mut runs = Vec::with_capacity(cuts.len());
    for w in cuts.windows(2) {
        let piece = w[0]..w[1];
        let mut run = base.to_run(piece.len());
        match md.class_at(piece.start) {
            Some(LineClass::Heading) => run.font.weight = gpui::FontWeight::SEMIBOLD,
            Some(LineClass::Quote) | Some(LineClass::Done) => run.color = colors::TEXT_SECONDARY().into(),
            Some(LineClass::Code) => {
                run.font.family = crate::theme::MONO_FONT.into();
                run.color = colors::TEXT_CODE().into();
            }
            None => {}
        }
        let weight = run.font.weight;
        md_edit::apply_flags(&mut run, md.flags_for(&piece), weight);
        for (r, st) in overlays {
            if r.start <= piece.start && piece.end <= r.end {
                if let Some(c) = st.color {
                    run.color = c;
                }
                if st.background.is_some() {
                    run.background_color = st.background;
                }
                if let Some(w) = st.weight {
                    run.font.weight = w;
                }
                if st.italic {
                    run.font.style = gpui::FontStyle::Italic;
                }
                if st.underline {
                    run.underline = Some(gpui::UnderlineStyle { color: Some(run.color), thickness: px(1.), wavy: false });
                }
            }
        }
        runs.push(run);
    }
    if runs.is_empty() {
        runs.push(base.to_run(0));
    }
    runs
}

/// The code-block panel behind each fenced block of a markdown input. (Quotes
/// keep their dimmed `>` instead of the doc editor's bar: the input has no
/// gutter to draw one in.)
fn paint_markdown_blocks(window: &mut Window, lines: &TextLines, md: &SourceStyle) {
    let lh = lines.line_height;
    let (left, right) = (lines.bounds.left() - CHIP_PAD_X, lines.bounds.right() + CHIP_PAD_X);
    for b in &md.blocks {
        let top = lines.position_for_index(b.start).y;
        let bottom = lines.position_for_index(b.end).y + lh;
        let r = Bounds::from_corners(point(left, top), point(right, bottom));
        window.paint_quad(gpui::quad(r, px(4.), colors::BG_ELEVATED(), px(0.), gpui::transparent_black(), gpui::BorderStyle::default()));
    }
}

/// A pill's ` · device` part (from the separator to its end), if it has one.
pub fn pill_device_suffix(text: &str, p: &Pill) -> Option<Range<usize>> {
    text.get(p.range())?.rfind(crate::mentions::DEVICE_SEP).map(|i| p.start + i..p.end)
}

/// Text style for a pill's ` · device` part: muted, so the model reads first.
pub fn pill_device_text() -> SpanStyle {
    SpanStyle { color: Some(colors::TEXT_MUTED().into()), weight: Some(gpui::FontWeight::NORMAL), ..Default::default() }
}

/// Finds all teacode Tab IDs (`<session>:chat`, `<session>:sub:<id>`, `<session>:term:<id>`,
/// `<session>:browser:<id>`) in `text`.
pub fn tab_id_ranges(text: &str) -> Vec<(Range<usize>, String)> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let is_id_char = |b: u8| b.is_ascii_alphanumeric() || b == b'-' || b == b'_';
        if is_id_char(bytes[i]) {
            let prev_ok = i == 0 || (!is_id_char(bytes[i - 1]) && bytes[i - 1] != b':' && bytes[i - 1] != b'/');
            if prev_ok {
                let mut end = i;
                while end < bytes.len() && (is_id_char(bytes[end]) || bytes[end] == b':') {
                    end += 1;
                }
                let candidate = &text[i..end];
                if crate::markdown::is_tab_id(candidate) {
                    out.push((i..end, candidate.to_string()));
                    i = end;
                    continue;
                }
            }
        }
        i += text[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typing_coalesces_undo_and_word_ops_work() {
        let mut e = Editor::new();
        for c in "hello".chars() {
            e.replace(None, &c.to_string());
        }
        e.replace(None, " ");
        for c in "world".chars() {
            e.replace(None, &c.to_string());
        }
        assert_eq!(e.text, "hello world");
        assert!(e.undo());
        assert_eq!(e.text, "hello ");
        assert!(e.undo());
        assert_eq!(e.text, "hello");
        assert!(e.redo());
        assert_eq!(e.text, "hello ");

        let mut e = Editor::new();
        e.replace(None, "foo bar.baz");
        e.backspace(true);
        assert_eq!(e.text, "foo bar.");
        e.move_to(0);
        assert_eq!(next_word(&e.text, 0), 3);
        assert_eq!(prev_word("foo bar", 7), 4);
    }

    fn pill_editor() -> Editor {
        let mut e = Editor::new();
        e.set_display(crate::mentions::to_display("hi @model:\"a/b\" there", |_| "Big Model · box".into()));
        e
    }

    #[test]
    fn pills_stay_atomic_in_the_editor() {
        let mut e = pill_editor();
        assert_eq!(e.text, "hi @Big Model · box there");
        let p = e.pills[0].clone();
        // Backspace at its end takes it whole; undo brings it back as a pill.
        e.move_to(p.end);
        assert!(e.backspace(false));
        assert_eq!(e.text, "hi  there");
        assert!(e.pills.is_empty());
        assert!(e.undo());
        assert_eq!(e.pills, vec![p.clone()]);
        assert_eq!(e.canonical(), "hi @model:\"a/b\" there");
        assert!(e.redo());
        assert!(e.pills.is_empty());
        assert!(e.undo());
        // Delete at its start too.
        e.move_to(p.start);
        assert!(e.delete(false));
        assert_eq!(e.text, "hi  there");
        assert!(e.undo());
        // The caret never rests inside: a click snaps to the nearer edge.
        e.move_to(p.start + 2);
        assert_eq!(e.cursor(), p.start);
        e.move_to(p.end - 1);
        assert_eq!(e.cursor(), p.end);
        // A selection cutting into it takes it whole.
        e.move_to(0);
        e.select_to(p.start + 3);
        assert_eq!(e.sel, 0..p.end);
        // Typing inside lands after it.
        e.sel = p.start + 3..p.start + 3;
        e.replace(None, "x");
        assert_eq!(&e.text[p.end..p.end + 1], "x");
        assert_eq!(e.pills, vec![p.clone()]);
    }

    #[test]
    fn rewriting_a_line_keeps_its_pills() {
        let mut e = pill_editor();
        let text = e.text.clone();
        // A whole-line rewrite (as a list marker toggle does) keeps the pill.
        e.replace(Some(0..text.len()), &format!("- {text}"));
        assert_eq!(e.pills.len(), 1);
        assert_eq!(&e.text[e.pills[0].range()], "@Big Model · box");
        assert_eq!(e.canonical(), "- hi @model:\"a/b\" there");
        // Clearing drops them.
        e.select_all();
        e.replace(None, "");
        assert!(e.pills.is_empty());
        // A pill inserted over a typed query, with a space after.
        let mut e = Editor::new();
        e.replace(None, "@op");
        e.insert_pill(0..3, "@model:\"a/opus\"", "Opus");
        assert_eq!(e.text, "@Opus ");
        assert_eq!(e.cursor(), 6);
        e.remove_pill(0..5);
        assert_eq!(e.text, "");
    }

    #[test]
    fn selection_extends_both_directions() {
        let mut e = Editor::new();
        e.replace(None, "abcdef");
        e.move_to(3);
        e.select_to(1);
        assert_eq!(e.sel, 1..3);
        assert!(e.reversed);
        e.select_to(5);
        assert_eq!(e.sel, 3..5);
        assert_eq!(e.selected_text(), Some("de"));
    }

    #[test]
    fn file_tokens_carry_optional_line_ranges() {
        let labels = vec!["plan.md".to_string(), "docs/plan.md".to_string()];
        let t = "see @plan.md:12-40, @docs/plan.md and @plan.md:7.";
        let hits = file_token_ranges(t, &labels);
        let got: Vec<(&str, &str)> = hits.iter().map(|(r, l)| (&t[r.clone()], l.as_str())).collect();
        assert_eq!(got, vec![("@plan.md:12-40", "plan.md"), ("@docs/plan.md", "docs/plan.md"), ("@plan.md:7", "plan.md")]);
        assert_eq!(file_token_lines(t, &hits[0].0, "plan.md").map(|(r, l)| (&t[r], l)), Some((":12-40", (12, 40))));
        assert_eq!(file_token_lines(t, &hits[1].0, "docs/plan.md"), None);
        assert_eq!(file_token_lines(t, &hits[2].0, "plan.md").map(|(_, l)| l), Some((7, 7)));
        // Still typing the end of the range: the chip (and the mention) holds.
        assert_eq!(file_token_ranges("@plan.md:12-", &labels).len(), 1);
        assert_eq!(parse_line_suffix(":12-"), Some((12, 12)));
        assert_eq!(parse_line_suffix(":40-12"), Some((12, 40)));
        assert_eq!(parse_line_suffix(":0"), None);
        // A colon ending a sentence is not a range.
        assert_eq!(file_token_ranges("read @plan.md: now", &labels)[0].0, 5..13);
        assert!(file_token_ranges("@plan.md:12x", &labels).is_empty());
    }

    #[test]
    fn mentions_are_detected_and_active_query_tracks_cursor() {
        let aliases = vec!["Claude".to_string(), "GPT".to_string()];
        let t = "hi @claude and @nobody, email a@b.c @GPT";
        let m = mention_ranges(t, &aliases);
        assert_eq!(m.len(), 2);
        assert_eq!(&t[m[0].0.clone()], "@claude");
        assert_eq!(m[1].1, "GPT");

        let models = vec![crate::protocol::ModelInfo {
            role: None,
            id: "claude-sonnet-5-5".into(),
            provider: "agy".into(),
            transport: "agy-acp".into(),
            display_name: "Claude Sonnet 5.5".into(),
            agent_alias: "Claude".into(),
            context_window: 1_000_000,
            max_output_tokens: None,
            supports_reasoning: true,
            default_reasoning: crate::protocol::ReasoningLevel::Medium,
            supported_reasoning_levels: vec![
                crate::protocol::ReasoningLevel::Low,
                crate::protocol::ReasoningLevel::Medium,
                crate::protocol::ReasoningLevel::High,
            ],
            supports_prompt_cache: true,
            input_modalities: Vec::new(),
            usage_limits: None,
            placeholder: false,
            description: None,
            provider_label: None,
            device: None,
            runs_on: None,
            nickname: None,
            stock: false,
            prose: false,
            behaviors: Vec::new(),
            is_default: false,
            adapters: Vec::new(),
            server_state: None,
        }];
        assert_eq!(
            active_mention_query_for_models("@sonnet low", 11, &models, None),
            Some((0..11, "sonnet low".into()))
        );
        assert_eq!(
            active_mention_query_for_models("@sonnet ", 8, &models, None),
            Some((0..8, "sonnet ".into()))
        );
        // After accepting @Claude, typing prose must not reopen the picker
        assert_eq!(
            active_mention_query_for_models("@Claude look at this", 12, &models, None),
            None
        );
        // While picker is already open on @Claude, typing a tier keeps it open, prose closes it
        assert_eq!(
            active_mention_query_for_models("@Claude high", 12, &models, Some(0)),
            Some((0..12, "Claude high".into()))
        );
        assert_eq!(
            active_mention_query_for_models("@Claude fix", 11, &models, Some(0)),
            None
        );
    }

    #[test]
    fn file_tokens_stand_alone() {
        let labels = vec!["plan.md".to_string()];
        let t = "see @plan.md, not x@plan.md or @plan.mdx";
        let r = file_token_ranges(t, &labels);
        assert_eq!(r.len(), 1);
        assert_eq!(&t[r[0].0.clone()], "@plan.md");
    }

    #[test]
    fn media_tokens_are_matched_inline() {
        let names = vec!["image #1".to_string(), "video #1".to_string()];
        let t = "Look at [image #1] and [video #1] please";
        let ranges = media_token_ranges(t, &names);
        assert_eq!(ranges.len(), 2);
        assert_eq!(&t[ranges[0].0.clone()], "[image #1]");
        assert_eq!(ranges[0].1, "image #1");
        assert_eq!(&t[ranges[1].0.clone()], "[video #1]");
        assert_eq!(ranges[1].1, "video #1");
    }

    #[test]
    fn tab_ids_are_detected_inline() {
        let t = "Look at s-abc:browser:b-1 and s-abc:term:t-2 (not https://foo:bar:baz)";
        let ranges = tab_id_ranges(t);
        assert_eq!(ranges.len(), 2);
        assert_eq!(ranges[0].1, "s-abc:browser:b-1");
        assert_eq!(ranges[1].1, "s-abc:term:t-2");
    }

    #[test]
    fn macro_ranges_and_queries_work() {
        let names = vec!["tuneables".to_string(), "tuneable".to_string()];
        let t = "Create an animated SVG of embery fire, with interesting $tuneables. Cost is $50, not foo$tuneables or $HOME.";
        let ranges = macro_ranges(t, &names);
        assert_eq!(ranges.len(), 1);
        assert_eq!(&t[ranges[0].0.clone()], "$tuneables");
        assert_eq!(ranges[0].1, "tuneables");

        assert_eq!(active_macro_query("$", 1), Some((0..1, "".into())));
        assert_eq!(active_macro_query("with $tun", 9), Some((5..9, "tun".into())));
        assert_eq!(active_macro_query("($tune", 6), Some((1..6, "tune".into())));
        assert_eq!(active_macro_query("cost $50", 8), None);
        assert_eq!(active_macro_query("foo$tun", 7), None);
        assert_eq!(active_macro_query("with $tuneables ", 16), None);
        // Colon-prefixed skill macros
        let skill_names = vec!["skill:do-anything".to_string()];
        let s = "run $skill:do-anything please";
        let s_ranges = macro_ranges(s, &skill_names);
        assert_eq!(s_ranges.len(), 1);
        assert_eq!(&s[s_ranges[0].0.clone()], "$skill:do-anything");
        assert_eq!(
            active_macro_query("use $skill:do", 13),
            Some((4..13, "skill:do".into()))
        );
    }

    fn mods(spec: &str) -> Modifiers {
        Modifiers {
            control: spec.contains("ctrl"),
            platform: spec.contains("cmd"),
            shift: spec.contains("shift"),
            alt: spec.contains("alt"),
            ..Default::default()
        }
    }

    fn typed(text: &str) -> Editor {
        let mut e = Editor::new();
        e.replace(None, text);
        e
    }

    #[test]
    fn only_leading_mentions_are_leading() {
        let aliases = vec!["Claude".to_string(), "Codex".to_string()];
        let names = |t: &str| leading_mention_ranges(t, &aliases).into_iter().map(|(_, l)| l).collect::<Vec<_>>();
        assert_eq!(names("@Claude explain"), ["Claude"]);
        assert_eq!(names("  @Codex, @Claude #2: compare"), ["Codex", "Claude #2"]);
        assert_eq!(names("ask @Claude about this"), Vec::<String>::new());
        assert_eq!(names("@Codex then @Claude"), ["Codex"]);
        assert_eq!(names("@Codex@Claude hi"), Vec::<String>::new());
        assert_eq!(names("@Claudette hi"), Vec::<String>::new());
    }

    #[test]
    fn composer_bold_leaves_a_leading_mention_outside() {
        let mut e = typed("@Claude fix this");
        e.select_all();
        let chips: Vec<Range<usize>> =
            mention_ranges(&e.text, &["Claude".to_string()]).into_iter().map(|(r, _)| r).collect();
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), "b", &chips), Some(true));
        assert_eq!(e.text, "@Claude **fix this**");
        // Only a mention selected: nothing to format, and the key is still taken.
        let mut e = typed("@Claude");
        e.select_all();
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), "b", &[0..7]), Some(false));
        assert_eq!(e.text, "@Claude");
    }

    #[test]
    fn composer_shortcuts_take_their_keys_before_the_app() {
        // Ctrl+B / Cmd+B bold the selection and are consumed, so the global
        // sidebar toggle never sees them; Ctrl+Shift+B is left for it.
        let mut e = typed("hello");
        e.select_range(0..5);
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), "b", &[]), Some(true));
        assert_eq!(e.text, "**hello**");
        assert_eq!(markdown_shortcut(&mut e, mods("cmd"), "b", &[]), Some(true));
        assert_eq!(e.text, "hello");
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl shift"), "b", &[]), None);
        // Ctrl+K is a link here; Ctrl+Shift+K still reaches search.
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), "k", &[]), Some(true));
        assert_eq!(e.text, "[hello]()");
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl shift"), "k", &[]), None);

        let mut e = typed("x");
        e.select_range(0..1);
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), "i", &[]), Some(true));
        assert_eq!(e.text, "*x*");
        e.select_all();
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), "e", &[]), Some(true));
        assert_eq!(e.text, "`*x*`");
        e.select_all();
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl shift"), "x", &[]), Some(true));
        assert_eq!(e.text, "~~`*x*`~~");
        // Plain Ctrl+X, Ctrl+Z, Ctrl+A... stay with the input's own handling.
        for k in ["x", "z", "a", "c", "v"] {
            assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), k, &[]), None, "{k}");
        }
        assert_eq!(markdown_shortcut(&mut e, mods("ctrl"), "2", &[]), Some(true));
        assert_eq!(e.text, "## ~~`*x*`~~");
    }

    #[test]
    fn composer_enter_sends_except_in_code_and_shift_continues_lists() {
        // Enter outside a fence is not taken: the input sends.
        let mut e = typed("- item");
        assert_eq!(markdown_shortcut(&mut e, mods(""), "enter", &[]), None);
        // Shift+Enter continues the list, and ends it on an empty item.
        assert_eq!(markdown_shortcut(&mut e, mods("shift"), "enter", &[]), Some(true));
        assert_eq!(e.text, "- item\n- ");
        assert_eq!(markdown_shortcut(&mut e, mods("shift"), "enter", &[]), Some(true));
        assert_eq!(e.text, "- item\n");
        // Inside a code fence Enter breaks the line, without list continuation.
        let mut e = typed("```rust\n- x");
        assert_eq!(markdown_shortcut(&mut e, mods(""), "enter", &[]), Some(true));
        assert_eq!(e.text, "```rust\n- x\n");
        // Once the fence is closed, Enter after it sends again.
        let mut e = typed("```\ncode\n```");
        assert_eq!(markdown_shortcut(&mut e, mods(""), "enter", &[]), None);
        // Tab indents list items, and is left alone in plain text.
        let mut e = typed("- a");
        assert_eq!(markdown_shortcut(&mut e, mods(""), "tab", &[]), Some(true));
        assert_eq!(e.text, "  - a");
        let mut e = typed("plain");
        assert_eq!(markdown_shortcut(&mut e, mods(""), "tab", &[]), None);
        // Undo takes a format back as one step.
        let mut e = typed("word");
        e.select_all();
        markdown_shortcut(&mut e, mods("ctrl"), "b", &[]);
        assert!(e.undo());
        assert_eq!(e.text, "word");
    }

    #[test]
    fn slash_queries_only_trigger_at_start() {
        assert_eq!(active_slash_query("/", 1), Some((0..1, "".into())));
        assert_eq!(active_slash_query("/ts-serve", 9), Some((0..9, "ts-serve".into())));
        assert_eq!(active_slash_query("/dev", 4), Some((0..4, "dev".into())));
        assert_eq!(active_slash_query(" /ts", 4), None);
        assert_eq!(active_slash_query("hello /ts", 9), None);
        assert_eq!(active_slash_query("/ts-serve extra", 15), None);
        assert_eq!(active_slash_query("/ts-serve extra", 9), Some((0..9, "ts-serve".into())));
        assert_eq!(active_slash_query("/", 0), None);
    }
}
