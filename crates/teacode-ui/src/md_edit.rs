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

/// Narrows `sel` for formatting: grows over a chip it cuts into (so a chip is
/// never split), then drops spaces and chips at either end. Same rules as the
/// web composer's `settleSelection` (packages/pwa/src/lib/composer-md.ts).
/// `chips` are byte ranges of the @agent / @file / $macro / [media] tokens;
/// the doc editor has none and passes `&[]`, which leaves only the spaces.
pub fn settle_selection(text: &str, sel: Range<usize>, chips: &[Range<usize>]) -> Range<usize> {
    let (mut s, mut e) = (sel.start, sel.end);
    for c in chips {
        if c.start < s && s < c.end {
            s = c.start;
        }
        if c.start < e && e < c.end {
            e = c.end;
        }
    }
    loop {
        let mut moved = false;
        while s < e {
            match text[s..].chars().next() {
                Some(c) if c.is_whitespace() => {
                    s += c.len_utf8();
                    moved = true;
                }
                _ => break,
            }
        }
        while e > s {
            match text[..e].chars().next_back() {
                Some(c) if c.is_whitespace() => {
                    e -= c.len_utf8();
                    moved = true;
                }
                _ => break,
            }
        }
        if let Some(head) = chips.iter().find(|c| c.start == s && c.end <= e) {
            s = head.end;
            moved = true;
        }
        if let Some(tail) = chips.iter().find(|c| c.end == e && c.start >= s) {
            e = tail.start;
            moved = true;
        }
        if !moved || s >= e {
            break;
        }
    }
    s..e.max(s)
}

/// Ctrl+B / Ctrl+I / Ctrl+E / Ctrl+Shift+X in the doc editor (no chips).
pub fn toggle_wrap(ed: &mut Editor, m: &str) {
    toggle_wrap_around(ed, m, &[]);
}

/// Ctrl+B / Ctrl+I / Ctrl+E / Ctrl+Shift+X: wraps the selection in `m`, or
/// unwraps it when it is already wrapped. Without a selection, inserts the
/// pair around the caret (or removes an empty pair the caret sits in).
/// Spaces at the selection's ends and `chips` at its start or end stay outside
/// the markers, so a formatted `@agent` is still a mention (`**@Claude**` is
/// not). Returns whether the text changed.
pub fn toggle_wrap_around(ed: &mut Editor, m: &str, chips: &[Range<usize>]) -> bool {
    let sel = ed.sel.clone();
    let n = m.len();
    if sel.is_empty() {
        let c = sel.start;
        if ed.text[..c].ends_with(m) && ed.text[c..].starts_with(m) {
            ed.replace(Some(c - n..c + n), "");
            ed.move_to(c - n);
        } else {
            ed.replace(None, &format!("{m}{m}"));
            ed.move_to(c + n);
        }
        return true;
    }
    let raw = ed.text[sel.clone()].to_string();
    if raw.len() >= 2 * n && raw.starts_with(m) && raw.ends_with(m) {
        let stripped = raw[n..raw.len() - n].to_string();
        ed.replace(Some(sel.clone()), &stripped);
        ed.select_range(sel.start..sel.start + stripped.len());
        return true;
    }
    let r = settle_selection(&ed.text, sel, chips);
    if r.is_empty() {
        return false;
    }
    let inner = ed.text[r.clone()].to_string();
    let t = &ed.text;
    if inner.len() >= 2 * n && inner.starts_with(m) && inner.ends_with(m) {
        let stripped = inner[n..inner.len() - n].to_string();
        ed.replace(Some(r.clone()), &stripped);
        ed.select_range(r.start..r.start + stripped.len());
    } else if r.start >= n && t[..r.start].ends_with(m) && t[r.end..].starts_with(m) {
        ed.replace(Some(r.start - n..r.end + n), &inner);
        ed.select_range(r.start - n..r.end - n);
    } else {
        ed.replace(Some(r.clone()), &format!("{m}{inner}{m}"));
        ed.select_range(r.start + n..r.end + n);
    }
    true
}

/// Ctrl+K in the doc editor (no chips).
pub fn insert_link(ed: &mut Editor) {
    insert_link_around(ed, &[]);
}

/// Ctrl+K: `[selection]()` with the caret in the target, or `[](url)` with
/// the caret in the label when the selection is a URL. As with wrapping,
/// spaces and `chips` at the selection's ends stay outside the brackets.
pub fn insert_link_around(ed: &mut Editor, chips: &[Range<usize>]) -> bool {
    let raw = ed.sel.clone();
    let sel = if raw.is_empty() { raw } else { settle_selection(&ed.text, raw, chips) };
    if sel.is_empty() && !ed.sel.is_empty() {
        return false; // only spaces or chips were selected: nothing to link
    }
    let inner = ed.text[sel.clone()].to_string();
    if inner.starts_with("http://") || inner.starts_with("https://") {
        ed.replace(Some(sel.clone()), &format!("[]({inner})"));
        ed.move_to(sel.start + 1);
    } else {
        ed.replace(Some(sel.clone()), &format!("[{inner}]()"));
        let c = if inner.is_empty() { sel.start + 1 } else { sel.start + inner.len() + 3 };
        ed.move_to(c);
    }
    true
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

    /// `marked` with `[`..`]` around the selection and chips found like the
    /// composer does (`@Claude`, `@plan.md`), then wrapped; shows the result
    /// with the new selection in `[`..`]`, or `<none>` when nothing changed.
    fn wrap(marked: &str, m: &str, with_chips: bool) -> String {
        let a = marked.find('[').unwrap();
        let b = marked.find(']').unwrap();
        let text = format!("{}{}{}", &marked[..a], &marked[a + 1..b], &marked[b + 1..]);
        let mut e = ed(&text, a..b - 1);
        let chips: Vec<Range<usize>> = if with_chips {
            let mut v: Vec<Range<usize>> =
                crate::input::mention_ranges(&text, &["Claude".to_string()]).into_iter().map(|(r, _)| r).collect();
            v.extend(crate::input::file_token_ranges(&text, &["plan.md".to_string()]).into_iter().map(|(r, _)| r));
            v.sort_by_key(|r| r.start);
            v
        } else {
            Vec::new()
        };
        if !toggle_wrap_around(&mut e, m, &chips) {
            return "<none>".into();
        }
        let s = e.sel.clone();
        format!("{}[{}]{}", &e.text[..s.start], &e.text[s.clone()], &e.text[s.end..])
    }

    #[test]
    fn wrap_keeps_spaces_at_the_ends_outside() {
        // Double-click on Windows selects the word and its trailing space.
        assert_eq!(wrap("a [word ]b", "**", false), "a **[word]** b");
        assert_eq!(wrap("a [ word]b", "*", false), "a  *[word]*b");
        assert_eq!(wrap("[   ]", "**", false), "<none>");
        assert_eq!(wrap("make [this] bold", "**", false), "make **[this]** bold");
    }

    #[test]
    fn wrap_leaves_chips_at_the_ends_out() {
        assert_eq!(wrap("[@Claude fix this]", "**", true), "@Claude **[fix this]**");
        assert_eq!(wrap("[review @plan.md]", "*", true), "*[review]* @plan.md");
        // Chips inside the selection stay put.
        assert_eq!(wrap("[ask @Claude to look]", "**", true), "**[ask @Claude to look]**");
        // Without chips known (the doc editor) an @name is just text.
        assert_eq!(wrap("[@Claude fix this]", "**", false), "**[@Claude fix this]**");
    }

    #[test]
    fn wrap_grows_over_a_cut_chip_then_leaves_it_out() {
        assert_eq!(wrap("hi @Cla[ude please]", "**", true), "hi @Claude **[please]**");
        assert_eq!(wrap("[@Claude]", "**", true), "<none>");
        assert_eq!(wrap("[@Claude @plan.md]", "**", true), "<none>");
    }

    #[test]
    fn wrap_unwraps_around_settled_selection() {
        assert_eq!(wrap("@Claude **[fix this]**", "**", true), "@Claude [fix this]");
        // The selection includes the chip, the markers and a trailing space.
        assert_eq!(wrap("[@Claude **fix this** ]", "**", true), "@Claude [fix this] ");
    }

    #[test]
    fn link_keeps_chips_and_spaces_outside() {
        let mut e = ed("@Claude fix this ", 0..17);
        let chips = vec![0..7];
        assert!(insert_link_around(&mut e, &chips));
        assert_eq!(e.text, "@Claude [fix this]() ");
        assert_eq!(e.cursor(), 19);
        let mut e = ed("@Claude", 0..7);
        assert!(!insert_link_around(&mut e, &[0..7]));
        assert_eq!(e.text, "@Claude");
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
