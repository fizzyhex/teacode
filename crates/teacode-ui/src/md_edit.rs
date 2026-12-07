//! Markdown editing shared by the document editor and the chat composer:
//! the buffer operations behind their formatting shortcuts (each one a single
//! undo step) and the look of live-styled markdown runs.

use std::ops::Range;

use gpui::{px, FontStyle, FontWeight, StrikethroughStyle, TextRun};

use crate::input::Editor;
use crate::live_md::{self, LineKind};
use crate::theme::{colors, MONO_FONT};

/// The logical line holding byte offset `ix`.
pub fn line_at(ed: &Editor, ix: usize) -> Range<usize> {
    ed.line_bounds(ix.min(ed.text.len()))
}

/// Whole lines covered by the selection.
pub fn selected_lines(ed: &Editor) -> Range<usize> {
    let s = ed.sel.clone();
    let end = if s.end > s.start && ed.text[..s.end].ends_with('\n') { s.end - 1 } else { s.end };
    line_at(ed, s.start).start..line_at(ed, end).end
}

/// Applies a line-local edit `(range, replacement)` to every selected line,
/// as one undo step, keeping the selection on the same text. Returns whether
/// anything changed.
pub fn edit_lines(ed: &mut Editor, f: impl Fn(&str) -> Option<(Range<usize>, String)>) -> bool {
    let block = selected_lines(ed);
    let mut edits: Vec<(Range<usize>, String)> = Vec::new();
    let mut start = block.start;
    for line in ed.text[block.clone()].split('\n') {
        if let Some((r, new)) = f(line) {
            edits.push((start + r.start..start + r.end, new));
        }
        start += line.len() + 1;
    }
    if edits.is_empty() {
        return false;
    }
    let mut out = String::with_capacity(block.len() + 16);
    let mut at = block.start;
    for (r, new) in &edits {
        out.push_str(&ed.text[at..r.start]);
        out.push_str(new);
        at = r.end;
    }
    out.push_str(&ed.text[at..block.end]);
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
    let (a, h) = (map(ed.anchor()), map(ed.cursor()));
    ed.replace(Some(block), &out);
    ed.sel = a.min(h)..a.max(h);
    ed.reversed = h < a;
    true
}

/// A line break. With `continue_lists`, a break inside a list item or quote
/// starts the next item (`- `, `2. `, `- [ ] `, `> `), and one on an empty
/// item ends the list instead.
pub fn newline(ed: &mut Editor, continue_lists: bool) {
    if continue_lists && ed.sel.is_empty() {
        let c = ed.cursor();
        let lb = line_at(ed, c);
        let line = ed.text[lb.clone()].to_string();
        if let Some((prefix, empty)) = live_md::continuation(&line) {
            let content = lb.start + live_md::line_prefix(&line, false).1.min(line.len());
            if c >= content {
                if empty {
                    ed.replace(Some(lb), "");
                } else {
                    ed.replace(None, &format!("\n{prefix}"));
                }
                return;
            }
        }
    }
    ed.replace(None, "\n");
}

/// Backspace right after a list or quote marker removes the whole marker.
/// Returns whether it did.
pub fn backspace_marker(ed: &mut Editor) -> bool {
    if !ed.sel.is_empty() {
        return false;
    }
    let c = ed.cursor();
    let lb = line_at(ed, c);
    let line = &ed.text[lb.clone()];
    let (kind, content) = live_md::line_prefix(line, false);
    let marker_kind = matches!(kind, LineKind::Bullet | LineKind::Ordered | LineKind::Task(_) | LineKind::Quote);
    if marker_kind && content > 0 && c == lb.start + content {
        ed.replace(Some(lb.start..c), "");
        return true;
    }
    false
}

/// Whether the caret's line is a list item or a quote (Tab indents those).
pub fn caret_in_list(ed: &Editor) -> bool {
    let lb = line_at(ed, ed.cursor());
    !matches!(
        live_md::line_prefix(&ed.text[lb], false).0,
        LineKind::Para | LineKind::Blank | LineKind::Heading(_)
    )
}

/// Indents (two spaces) or outdents every selected line.
pub fn indent_lines(ed: &mut Editor, outdent: bool) -> bool {
    edit_lines(ed, |line| {
        if outdent {
            let n = if line.starts_with('\t') { 1 } else { line.bytes().take(2).take_while(|&b| b == b' ').count() };
            (n > 0).then(|| (0..n, String::new()))
        } else {
            (!line.is_empty()).then(|| (0..0, "  ".to_string()))
        }
    })
}

/// Alt+Up / Alt+Down: swaps the selected lines with the line above or below.
pub fn move_lines(ed: &mut Editor, up: bool) -> bool {
    let block = selected_lines(ed);
    let text = ed.text.clone();
    let (a, h) = (ed.anchor(), ed.cursor());
    if up {
        if block.start == 0 {
            return false;
        }
        let prev = line_at(ed, block.start - 1);
        let new = format!("{}\n{}", &text[block.clone()], &text[prev.clone()]);
        let shift = prev.len() + 1;
        ed.replace(Some(prev.start..block.end), &new);
        ed.sel = a.min(h) - shift..a.max(h) - shift;
    } else {
        if block.end >= text.len() {
            return false;
        }
        let next = line_at(ed, block.end + 1);
        let new = format!("{}\n{}", &text[next.clone()], &text[block.clone()]);
        let shift = next.len() + 1;
        ed.replace(Some(block.start..next.end), &new);
        ed.sel = a.min(h) + shift..a.max(h) + shift;
    }
    ed.reversed = h < a;
    true
}

/// Ctrl+B / Ctrl+I / Ctrl+E / Ctrl+Shift+X: wraps the selection in `m`, or
/// unwraps it when it is already wrapped. Without a selection, inserts the
/// pair around the caret (or removes an empty pair the caret sits in).
pub fn toggle_wrap(ed: &mut Editor, m: &str) {
    let sel = ed.sel.clone();
    let t = &ed.text;
    let n = m.len();
    if sel.is_empty() {
        let c = sel.start;
        if t[..c].ends_with(m) && t[c..].starts_with(m) {
            ed.replace(Some(c - n..c + n), "");
            ed.move_to(c - n);
        } else {
            ed.replace(None, &format!("{m}{m}"));
            ed.move_to(c + n);
        }
    } else {
        let inner = t[sel.clone()].to_string();
        if inner.len() >= 2 * n && inner.starts_with(m) && inner.ends_with(m) {
            let stripped = inner[n..inner.len() - n].to_string();
            ed.replace(Some(sel.clone()), &stripped);
            ed.select_range(sel.start..sel.start + stripped.len());
        } else if sel.start >= n && t[..sel.start].ends_with(m) && t[sel.end..].starts_with(m) {
            ed.replace(Some(sel.start - n..sel.end + n), &inner);
            ed.select_range(sel.start - n..sel.end - n);
        } else {
            ed.replace(Some(sel.clone()), &format!("{m}{inner}{m}"));
            ed.select_range(sel.start + n..sel.end + n);
        }
    }
}

/// Ctrl+K: `[selection]()` with the caret in the target, or `[](url)` with
/// the caret in the label when the selection is a URL.
pub fn insert_link(ed: &mut Editor) {
    let sel = ed.sel.clone();
    let inner = ed.text[sel.clone()].to_string();
    if inner.starts_with("http://") || inner.starts_with("https://") {
        ed.replace(None, &format!("[]({inner})"));
        ed.move_to(sel.start + 1);
    } else {
        ed.replace(None, &format!("[{inner}]()"));
        let c = if inner.is_empty() { sel.start + 1 } else { sel.start + inner.len() + 3 };
        ed.move_to(c);
    }
}

/// Ctrl+Enter: plain line → task, list item → task, task → ticked/unticked.
pub fn cycle_task(ed: &mut Editor) -> bool {
    edit_lines(ed, |line| Some(live_md::cycle_task(line)))
}

/// Ctrl+0…6: the selected lines become headings of `level` (0 = paragraph).
pub fn set_heading(ed: &mut Editor, level: u8) -> bool {
    edit_lines(ed, |line| Some(live_md::set_heading(line, level)))
}

/// Whether byte offset `ix` sits inside a fenced code block: on its opening
/// fence, a body line, or (while it is still open) anywhere after it. The
/// closing fence line of a closed block counts as outside.
pub fn in_fence(text: &str, ix: usize) -> bool {
    let lines = live_md::line_ranges(text);
    let Some(line) = lines.iter().position(|r| ix >= r.start && ix <= r.end) else { return false };
    live_md::segments(text, &lines).iter().any(|s| match &s.kind {
        live_md::SegKind::Fence { closed, .. } => {
            let last = if *closed { s.lines.end - 1 } else { s.lines.end };
            line >= s.lines.start && line < last
        }
        _ => false,
    })
}

/// Styles a run of live markdown from its `live_md` flags, over a base look
/// whose weight is `base_weight`.
pub fn apply_flags(run: &mut TextRun, flags: u8, base_weight: FontWeight) {
    if flags & live_md::BOLD != 0 {
        run.font.weight = if base_weight >= FontWeight::SEMIBOLD { FontWeight::BOLD } else { FontWeight::SEMIBOLD };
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
        run.font.weight = base_weight;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ed(text: &str, sel: Range<usize>) -> Editor {
        let mut e = Editor::new();
        e.replace(None, text);
        e.select_range(sel);
        e
    }

    #[test]
    fn wrap_toggles_selection_and_caret() {
        let mut e = ed("make it loud", 8..12);
        toggle_wrap(&mut e, "**");
        assert_eq!(e.text, "make it **loud**");
        assert_eq!(e.sel, 10..14);
        // Again on the same selection: unwrapped.
        toggle_wrap(&mut e, "**");
        assert_eq!(e.text, "make it loud");
        assert_eq!(e.sel, 8..12);
        // Selection including the markers unwraps too.
        let mut e = ed("a *b* c", 2..5);
        toggle_wrap(&mut e, "*");
        assert_eq!(e.text, "a b c");

        // No selection: a pair around the caret, removed again if left empty.
        let mut e = ed("x ", 2..2);
        toggle_wrap(&mut e, "`");
        assert_eq!((e.text.as_str(), e.cursor()), ("x ``", 3));
        toggle_wrap(&mut e, "`");
        assert_eq!((e.text.as_str(), e.cursor()), ("x ", 2));

        let mut e = ed("gone", 0..4);
        toggle_wrap(&mut e, "~~");
        assert_eq!(e.text, "~~gone~~");
    }

    #[test]
    fn each_format_is_one_undo_step() {
        let mut e = Editor::new();
        for c in "word".chars() {
            e.replace(None, &c.to_string());
        }
        e.select_range(0..4);
        toggle_wrap(&mut e, "**");
        assert_eq!(e.text, "**word**");
        assert!(e.undo());
        assert_eq!(e.text, "word");
        assert!(e.redo());
        assert_eq!(e.text, "**word**");
        // A caret pair, then typing into it: undo removes the typing first, then the pair.
        let mut e = Editor::new();
        toggle_wrap(&mut e, "*");
        for c in "hi".chars() {
            e.replace(None, &c.to_string());
        }
        assert_eq!(e.text, "*hi*");
        e.undo();
        assert_eq!(e.text, "**");
        e.undo();
        assert_eq!(e.text, "");
    }

    #[test]
    fn links() {
        let mut e = ed("see docs", 4..8);
        insert_link(&mut e);
        assert_eq!(e.text, "see [docs]()");
        assert_eq!(e.cursor(), 11);
        let mut e = ed("https://x.y", 0..11);
        insert_link(&mut e);
        assert_eq!((e.text.as_str(), e.cursor()), ("[](https://x.y)", 1));
        let mut e = ed("", 0..0);
        insert_link(&mut e);
        assert_eq!((e.text.as_str(), e.cursor()), ("[]()", 1));
    }

    #[test]
    fn lists_continue_and_end() {
        let mut e = ed("- one", 5..5);
        newline(&mut e, true);
        assert_eq!(e.text, "- one\n- ");
        newline(&mut e, true);
        assert_eq!(e.text, "- one\n");
        let mut e = ed("1. a", 4..4);
        newline(&mut e, true);
        assert_eq!(e.text, "1. a\n2. ");
        let mut e = ed("- [x] done", 10..10);
        newline(&mut e, true);
        assert_eq!(e.text, "- [x] done\n- [ ] ");
        let mut e = ed("> q", 3..3);
        newline(&mut e, true);
        assert_eq!(e.text, "> q\n> ");
        // Plain breaks don't continue anything.
        let mut e = ed("- one", 5..5);
        newline(&mut e, false);
        assert_eq!(e.text, "- one\n");
        // Backspace after a marker drops it.
        let mut e = ed("a\n- ", 4..4);
        assert!(backspace_marker(&mut e));
        assert_eq!(e.text, "a\n");
    }

    #[test]
    fn line_operations() {
        let mut e = ed("- a\n- b", 0..7);
        assert!(indent_lines(&mut e, false));
        assert_eq!(e.text, "  - a\n  - b");
        assert!(indent_lines(&mut e, true));
        assert_eq!(e.text, "- a\n- b");
        let mut e = ed("one\ntwo", 5..5);
        assert!(move_lines(&mut e, true));
        assert_eq!((e.text.as_str(), e.cursor()), ("two\none", 1));
        let mut e = ed("todo", 0..0);
        assert!(cycle_task(&mut e));
        assert_eq!(e.text, "- [ ] todo");
        let mut e = ed("Title", 2..2);
        assert!(set_heading(&mut e, 2));
        assert_eq!(e.text, "## Title");
    }

    #[test]
    fn fence_detection() {
        let t = "hi\n```rust\nfn x() {}\n```\nafter";
        assert!(!in_fence(t, 1));
        assert!(in_fence(t, 9)); // end of the opening fence
        assert!(in_fence(t, 14)); // body
        assert!(!in_fence(t, 22)); // closing fence
        assert!(!in_fence(t, t.len()));
        let open = "```\ncode";
        assert!(in_fence(open, open.len()));
    }
}
