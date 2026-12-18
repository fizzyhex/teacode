//! A sent message drawn as markdown, like an agent's reply, with its mentions kept
//! as chips (the app side is `app/user_md.rs`; the PWA's is `lib/user-md.ts`).
//!
//! Mentions (`@model:"…"` and `@agent:"sub-…"` pills, `@file`, `@Alias`, `$macro`,
//! `[image #1]`) are looked for in the plain text only, never inside code spans or
//! fences, and each is swapped for one private-use character before markdown sees
//! it. The parsed blocks get their chips back where those characters landed (a
//! paragraph, a list item, a table cell); one that ended up in code after all (an
//! indented block) is its words again. Reply, prompt and script links, which are the
//! agent's to offer, read as their labels.

use std::ops::Range;

use crate::markdown::{InlineSpan, ListMarker, MdBlock, PillSpan};
use crate::mentions::{self, ModelHandle, Pill};

/// The first private-use character handed out as a placeholder.
const SLOT_BASE: u32 = 0xE000;
/// How many mentions of one message can be chips.
pub const SLOT_MAX: usize = 0x1000;
/// What code is masked with while mentions are looked for: no space, no word.
const FILL: char = '\u{1}';

pub fn slot_char(i: usize) -> Option<char> {
    (i < SLOT_MAX).then(|| char::from_u32(SLOT_BASE + i as u32)).flatten()
}

pub fn slot_index(c: char) -> Option<usize> {
    let n = (c as u32).checked_sub(SLOT_BASE)? as usize;
    (n < SLOT_MAX).then_some(n)
}

/// Where code sits in `text`: fenced blocks (to their closing fence, or the end) and `inline` spans.
pub fn code_ranges(text: &str) -> Vec<Range<usize>> {
    let mut out: Vec<Range<usize>> = Vec::new();
    let mut fence: Option<(char, usize, usize)> = None;
    // Runs of text lines the inline scan reads (a code span can't cross a blank line).
    let mut chunks: Vec<Range<usize>> = Vec::new();
    let mut chunk: Option<Range<usize>> = None;
    let mut at = 0;
    loop {
        let end = text[at..].find('\n').map_or(text.len(), |n| at + n);
        let line = text[at..end].trim_end_matches('\r');
        let indent = line.len() - line.trim_start_matches(' ').len();
        let body = &line[indent..];
        let run = body.chars().next().filter(|c| matches!(c, '`' | '~')).map_or(0, |c| body.chars().take_while(|x| *x == c).count());
        if let Some((ch, len, start)) = fence {
            if indent <= 3 && run >= len && body.starts_with(ch) && body[run..].trim().is_empty() {
                out.push(start..end);
                fence = None;
            }
        } else if indent <= 3 && run >= 3 && !(body.starts_with('`') && body[run..].contains('`')) {
            chunks.extend(chunk.take());
            fence = Some((body.chars().next().unwrap(), run, at));
        } else if line.trim().is_empty() {
            chunks.extend(chunk.take());
        } else {
            chunk = Some(chunk.map_or(at..end, |c| c.start..end));
        }
        if end >= text.len() {
            break;
        }
        at = end + 1;
    }
    if let Some((_, _, start)) = fence {
        out.push(start..text.len());
    }
    chunks.extend(chunk);
    for c in chunks {
        out.extend(inline_code(text, c));
    }
    out.sort_by_key(|r| r.start);
    out
}

/// `code` spans in one run of text: a backtick string closed by one of the same length.
fn inline_code(text: &str, within: Range<usize>) -> Vec<Range<usize>> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = within.start;
    while i < within.end {
        match b[i] {
            b'\\' => i += 2,
            b'`' => {
                let n = b[i..within.end].iter().take_while(|c| **c == b'`').count();
                let mut j = i + n;
                let mut close = None;
                while j < within.end {
                    if b[j] != b'`' {
                        j += 1;
                        continue;
                    }
                    let m = b[j..within.end].iter().take_while(|c| **c == b'`').count();
                    if m == n {
                        close = Some(j + m);
                        break;
                    }
                    j += m;
                }
                match close {
                    Some(c) => {
                        out.push(i..c);
                        i = c;
                    }
                    None => i += n,
                }
            }
            _ => i += 1,
        }
    }
    out
}

/// `text` with each range filled over (the same length in bytes), so a scan for mentions passes over it.
pub fn mask_ranges(text: &str, ranges: &[Range<usize>]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for r in ranges {
        out.push_str(&text[at..r.start]);
        out.extend(std::iter::repeat_n(FILL, r.len()));
        at = r.end;
    }
    out.push_str(&text[at..]);
    out
}

/// A message as it reads (handles as their labels), with the code in it as typed.
pub struct Shown {
    /// What the message reads as.
    pub text: String,
    /// The same, with code filled over: mentions are found here, and their ranges are good for `text` too.
    pub masked: String,
    /// The model and instance pills outside code, over both.
    pub pills: Vec<Pill>,
}

/// The message with each handle outside code written as its label. A private-use character the
/// sender typed can't pose as a placeholder.
pub fn display(
    raw: &str,
    label_for: impl Fn(&ModelHandle) -> String,
    instance_label_for: impl Fn(&str) -> String,
) -> Shown {
    let clean: String = raw.chars().map(|c| if slot_index(c).is_some() { '\u{FFFD}' } else { c }).collect();
    let codes = code_ranges(&clean);
    let d = mentions::to_display_with(&mask_ranges(&clean, &codes), label_for, instance_label_for);
    // Code moves when a handle before it is written as its (shorter or longer) label.
    let mut moves: Vec<(usize, isize)> = Vec::new();
    let mut delta = 0isize;
    for p in &d.pills {
        let raw_start = (p.start as isize - delta) as usize;
        delta += (p.end - p.start) as isize - p.handle.len() as isize;
        moves.push((raw_start + p.handle.len(), delta));
    }
    let mut text = d.text.clone();
    for r in &codes {
        let shift = moves.iter().rev().find(|(end, _)| *end <= r.start).map_or(0, |(_, d)| *d);
        let at = (r.start as isize + shift) as usize;
        text.replace_range(at..at + r.len(), &clean[r.clone()]);
    }
    Shown { text, masked: d.text, pills: d.pills }
}

/// A mention taken out of the text, and the words it replaced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slot {
    pub pill: PillSpan,
    pub raw: String,
}

/// The message as markdown source with each token (ranges in `shown`, not overlapping) one
/// placeholder character, and the chips those stand for.
pub fn lift(shown: &Shown, mut tokens: Vec<(Range<usize>, PillSpan)>) -> (String, Vec<Slot>) {
    tokens.sort_by_key(|(r, _)| r.start);
    let mut source = String::with_capacity(shown.text.len());
    let mut slots = Vec::new();
    let mut at = 0;
    for (r, pill) in tokens {
        let Some(ch) = slot_char(slots.len()) else { break };
        if r.start < at || r.end > shown.text.len() {
            continue;
        }
        source.push_str(&shown.text[at..r.start]);
        source.push(ch);
        slots.push(Slot { pill, raw: shown.text[r.clone()].to_string() });
        at = r.end;
    }
    source.push_str(&shown.text[at..]);
    (source, slots)
}

/// Parses `source` (see `lift`) and puts the chips in.
#[cfg(test)]
pub fn blocks(source: &str, slots: &[Slot]) -> Vec<MdBlock> {
    restore(&crate::markdown::parse_markdown(source, false), slots)
}

/// `parsed` (from `parse_markdown` on a `lift`ed source, which the app keeps) with the chips put in.
pub fn restore(parsed: &[MdBlock], slots: &[Slot]) -> Vec<MdBlock> {
    parsed.iter().cloned().map(|b| block(b, slots)).collect()
}

/// Whether the message is just prose: paragraphs of words and chips, nothing for markdown to
/// draw. Those keep their usual plain look.
pub fn is_plain(blocks: &[MdBlock]) -> bool {
    fn plain(s: &InlineSpan) -> bool {
        match s {
            InlineSpan::Text(_) | InlineSpan::Pill(_) => true,
            // A path or tab id typed bare is words to the eye here (as on the PWA).
            InlineSpan::WebLink { label, url } => label == url,
            InlineSpan::TabLink { label, tab_id } => label == tab_id,
            _ => false,
        }
    }
    blocks.iter().all(|b| matches!(b, MdBlock::Paragraph { spans } if spans.iter().all(plain)))
}

/// Whether any block is a diagram (which widens the bubble).
pub fn has_diagram(blocks: &[MdBlock]) -> bool {
    blocks.iter().any(|b| match b {
        MdBlock::Mermaid { .. } | MdBlock::SvgFence { .. } => true,
        MdBlock::Quote { blocks } => has_diagram(blocks),
        _ => false,
    })
}

fn block(b: MdBlock, slots: &[Slot]) -> MdBlock {
    let lit = |s: String| literal(&s, slots);
    match b {
        MdBlock::Heading { level, text } => MdBlock::Heading { level, text: lit(text) },
        // Its box would tick a section's line, and a message has none: a mark in the text instead.
        MdBlock::Checkbox { checked, spans, depth, .. } => {
            let mut all = vec![InlineSpan::Text(if checked { "\u{2611} " } else { "\u{2610} " }.to_string())];
            all.extend(inlines(spans, slots));
            MdBlock::ListItem { depth, marker: ListMarker::Bullet, spans: all }
        }
        MdBlock::ListItem { depth, marker, spans } => MdBlock::ListItem { depth, marker, spans: inlines(spans, slots) },
        MdBlock::Table { align, header, rows } => MdBlock::Table {
            align,
            header: header.into_iter().map(|c| inlines(c, slots)).collect(),
            rows: rows.into_iter().map(|r| r.into_iter().map(|c| inlines(c, slots)).collect()).collect(),
        },
        MdBlock::CodeBlock { lang, code } => MdBlock::CodeBlock { lang, code: lit(code) },
        MdBlock::Mermaid { code } => MdBlock::Mermaid { code: lit(code) },
        MdBlock::SvgFence { lang, code, phase } => MdBlock::SvgFence { lang, code: lit(code), phase },
        MdBlock::Visual { spec } => MdBlock::Visual { spec: lit(spec) },
        MdBlock::Image { alt, src } => MdBlock::Image { alt: lit(alt), src: lit(src) },
        MdBlock::Svg { code } => MdBlock::Svg { code: lit(code) },
        MdBlock::Paragraph { spans } => MdBlock::Paragraph { spans: inlines(spans, slots) },
        MdBlock::Sub { spans } => MdBlock::Sub { spans: inlines(spans, slots) },
        MdBlock::Quote { blocks } => MdBlock::Quote { blocks: blocks.into_iter().map(|b| block(b, slots)).collect() },
        MdBlock::StreamingPending => MdBlock::StreamingPending,
    }
}

fn inlines(spans: Vec<InlineSpan>, slots: &[Slot]) -> Vec<InlineSpan> {
    let mut out = Vec::with_capacity(spans.len());
    for s in spans {
        match s {
            InlineSpan::Text(t) => split_text(&t, slots, &mut out),
            InlineSpan::Bold(i) => out.push(InlineSpan::Bold(inlines(i, slots))),
            InlineSpan::Italic(i) => out.push(InlineSpan::Italic(inlines(i, slots))),
            InlineSpan::Strike(i) => out.push(InlineSpan::Strike(inlines(i, slots))),
            InlineSpan::Code(c) => out.push(InlineSpan::Code(literal(&c, slots))),
            InlineSpan::WebLink { label, url } => {
                out.push(InlineSpan::WebLink { label: literal(&label, slots), url: literal(&url, slots) })
            }
            InlineSpan::TabLink { label, tab_id } => out.push(InlineSpan::TabLink { label: literal(&label, slots), tab_id }),
            // The agent's to offer: here just what they say.
            InlineSpan::ScriptLink { label, .. }
            | InlineSpan::PromptScriptLink { label, .. }
            | InlineSpan::QuotedReplyLink { label, .. }
            | InlineSpan::PromptLink { label, .. } => split_text(&label, slots, &mut out),
            s @ (InlineSpan::Pill(_) | InlineSpan::StreamingPending) => out.push(s),
        }
    }
    out
}

/// Plain text with its placeholders as chips.
fn split_text(t: &str, slots: &[Slot], out: &mut Vec<InlineSpan>) {
    let mut buf = String::new();
    for c in t.chars() {
        match slot_index(c).and_then(|i| slots.get(i)) {
            Some(slot) => {
                if !buf.is_empty() {
                    out.push(InlineSpan::Text(std::mem::take(&mut buf)));
                }
                out.push(InlineSpan::Pill(slot.pill.clone()));
            }
            None => buf.push(c),
        }
    }
    if !buf.is_empty() {
        out.push(InlineSpan::Text(buf));
    }
}

/// Text where a chip can't go (code, a heading, a link's label): the words it replaced.
fn literal(s: &str, slots: &[Slot]) -> String {
    if !s.chars().any(|c| slot_index(c).is_some()) {
        return s.to_string();
    }
    s.chars()
        .map(|c| match slot_index(c).and_then(|i| slots.get(i)) {
            Some(slot) => slot.raw.clone(),
            None => c.to_string(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::{PillKind, PillLink};

    fn texts(s: &str) -> Vec<&str> {
        code_ranges(s).into_iter().map(|r| &s[r]).collect()
    }

    fn label(h: &ModelHandle) -> String {
        if h.model == "opus" { "Opus 5.5".into() } else { h.model.clone() }
    }

    fn show(raw: &str) -> Shown {
        display(raw, label, |_| "Subagent #1".to_string())
    }

    fn agent_tokens(shown: &Shown) -> Vec<(Range<usize>, PillSpan)> {
        let mut out: Vec<(Range<usize>, PillSpan)> = shown
            .pills
            .iter()
            .map(|p| {
                let pill = PillSpan {
                    kind: PillKind::Model,
                    label: shown.text[p.range()].to_string(),
                    suffix: None,
                    link: PillLink::Model(p.handle.clone()),
                    tip: None,
                    tip_hint: None,
                    missing: false,
                };
                (p.range(), pill)
            })
            .collect();
        for (r, name) in crate::input::mention_ranges(&shown.masked, &["Claude".to_string()]) {
            let pill = PillSpan {
                kind: PillKind::Agent,
                label: shown.text[r.clone()].to_string(),
                suffix: None,
                link: PillLink::None,
                tip: Some(name),
                tip_hint: None,
                missing: false,
            };
            out.push((r, pill));
        }
        out
    }

    fn parse(raw: &str) -> (Vec<MdBlock>, Vec<Slot>) {
        let shown = show(raw);
        let (source, slots) = lift(&shown, agent_tokens(&shown));
        (blocks(&source, &slots), slots)
    }

    fn pills_in(spans: &[InlineSpan]) -> Vec<String> {
        spans
            .iter()
            .flat_map(|s| match s {
                InlineSpan::Pill(p) => vec![p.label.clone()],
                InlineSpan::Bold(i) | InlineSpan::Italic(i) | InlineSpan::Strike(i) => pills_in(i),
                _ => Vec::new(),
            })
            .collect()
    }

    const OPUS: &str = "@model:\"claude-code/opus\"";

    #[test]
    fn finds_inline_spans_and_fences() {
        assert_eq!(texts("a `b c` d ``e ` f`` g"), ["`b c`", "``e ` f``"]);
        assert_eq!(texts("```py\nx = 1\n```\nafter"), ["```py\nx = 1\n```"]);
        assert_eq!(texts("text\n~~~\nopen forever"), ["~~~\nopen forever"]);
        assert!(texts("a ` lone tick, then no close").is_empty());
        assert!(texts("not \\`code\\` here").is_empty());
        assert!(texts("a `b\n\nc` d").is_empty());
        assert_eq!(texts("````\n```\nstill code\n```\n````\nout"), ["````\n```\nstill code\n```\n````"]);
    }

    #[test]
    fn masking_keeps_every_offset() {
        let s = "go `@Claude é` now";
        let masked = mask_ranges(s, &code_ranges(s));
        assert_eq!(masked.len(), s.len());
        assert!(!masked.contains("@Claude"));
    }

    #[test]
    fn a_pill_in_a_list_item_and_a_paragraph_is_a_chip() {
        let (blocks, slots) = parse(&format!("# Plan\n\n- ask {OPUS} about it\n- then @Claude\n\nthanks @Claude"));
        assert_eq!(slots.len(), 3);
        assert_eq!(slots[0].raw, "@Opus 5.5");
        assert!(matches!(&blocks[0], MdBlock::Heading { level: 1, text } if text == "Plan"));
        let MdBlock::ListItem { spans, .. } = &blocks[1] else { panic!("{blocks:?}") };
        assert_eq!(pills_in(spans), ["@Opus 5.5"]);
        assert!(matches!(&spans[0], InlineSpan::Text(t) if t == "ask "));
        assert!(matches!(&spans[2], InlineSpan::Text(t) if t == " about it"));
        let MdBlock::ListItem { spans, .. } = &blocks[2] else { panic!() };
        assert_eq!(pills_in(spans), ["@Claude"]);
        let MdBlock::Paragraph { spans } = &blocks[3] else { panic!() };
        assert_eq!(pills_in(spans), ["@Claude"]);
    }

    #[test]
    fn a_pill_inside_bold_and_a_table_cell_is_a_chip() {
        let (blocks, _) = parse("**ask @Claude now**\n\n| who |\n|---|\n| @Claude |");
        let MdBlock::Paragraph { spans } = &blocks[0] else { panic!("{blocks:?}") };
        assert_eq!(pills_in(spans), ["@Claude"]);
        let MdBlock::Table { rows, .. } = &blocks[1] else { panic!() };
        assert_eq!(pills_in(&rows[0][0]), ["@Claude"]);
    }

    #[test]
    fn mentions_in_code_stay_as_typed() {
        let raw = format!("use `{OPUS}` or `@Claude`\n\n```sh\necho @Claude {OPUS}\n```\n\nbut {OPUS} here");
        let (blocks, slots) = parse(&raw);
        // Only the one outside code.
        assert_eq!(slots.len(), 1);
        let MdBlock::Paragraph { spans } = &blocks[0] else { panic!("{blocks:?}") };
        assert!(spans.contains(&InlineSpan::Code(OPUS.to_string())));
        assert!(spans.contains(&InlineSpan::Code("@Claude".to_string())));
        assert!(pills_in(spans).is_empty());
        let MdBlock::CodeBlock { lang, code } = &blocks[1] else { panic!() };
        assert_eq!(lang, "sh");
        assert_eq!(code, &format!("echo @Claude {OPUS}"));
        let MdBlock::Paragraph { spans } = &blocks[2] else { panic!() };
        assert_eq!(pills_in(spans), ["@Opus 5.5"]);
    }

    #[test]
    fn a_mermaid_block_is_left_alone() {
        let (blocks, slots) = parse("```mermaid\ngraph TD\n  A[@Claude] --> B\n```\n- @Claude");
        assert_eq!(slots.len(), 1);
        assert!(matches!(&blocks[0], MdBlock::Mermaid { code } if code.contains("A[@Claude]")));
        assert!(has_diagram(&blocks));
    }

    #[test]
    fn an_svg_block_is_left_alone() {
        let (blocks, slots) = parse("```svg\n<svg viewBox=\"0 0 4 4\"><text>@Claude</text></svg>\n```\n- @Claude");
        assert_eq!(slots.len(), 1);
        assert!(matches!(&blocks[0], MdBlock::SvgFence { code, .. } if code.contains("<text>@Claude</text>")));
        assert!(has_diagram(&blocks));
    }

    #[test]
    fn handles_before_code_dont_move_it() {
        let raw = format!("{OPUS} `x @Claude y` {OPUS}");
        let (blocks, slots) = parse(&raw);
        assert_eq!(slots.len(), 2);
        let MdBlock::Paragraph { spans } = &blocks[0] else { panic!("{blocks:?}") };
        assert!(spans.contains(&InlineSpan::Code("x @Claude y".to_string())));
        assert_eq!(show(&raw).text, "@Opus 5.5 `x @Claude y` @Opus 5.5");
    }

    #[test]
    fn a_mention_in_an_indented_code_block_says_its_words_again() {
        let (blocks, _) = parse("para\n\n    @Claude indented");
        assert!(blocks.iter().any(|b| matches!(b, MdBlock::CodeBlock { code, .. } if code == "@Claude indented")), "{blocks:?}");
    }

    #[test]
    fn a_mention_in_a_heading_or_link_label_is_its_words() {
        let (blocks, _) = parse("## ask @Claude\n\n[see @Claude](https://x.example)");
        assert!(matches!(&blocks[0], MdBlock::Heading { text, .. } if text == "ask @Claude"));
        let MdBlock::Paragraph { spans } = &blocks[1] else { panic!() };
        assert!(matches!(&spans[0], InlineSpan::WebLink { label, .. } if label == "see @Claude"));
    }

    #[test]
    fn private_use_characters_typed_by_the_sender_are_not_placeholders() {
        let (blocks, slots) = parse("hello \u{e000} there");
        assert!(slots.is_empty());
        let MdBlock::Paragraph { spans } = &blocks[0] else { panic!() };
        assert!(pills_in(spans).is_empty());
    }

    #[test]
    fn a_one_word_heading_at_the_end_is_not_lost() {
        assert!(matches!(&parse("# Title").0[..], [MdBlock::Heading { level: 1, text }] if text == "Title"));
        assert!(matches!(&parse("text\n\n## Two").0[..], [_, MdBlock::Heading { level: 2, .. }]));
    }

    #[test]
    fn plain_prose_stays_plain() {
        for raw in ["hello there", "line one\nline two", "first\n\nsecond", "snake_case_name and a * b", &format!("{OPUS} hi")] {
            assert!(is_plain(&parse(raw).0), "{raw:?}");
        }
        for raw in ["**bold**", "# T", "- a\n- b", "1. a", "use `code`", "```py\nx\n```", "> q", "| a |\n|---|\n| b |", "*it*", "~~x~~", "[l](https://x.example)"] {
            assert!(!is_plain(&parse(raw).0), "{raw:?}");
        }
    }

    #[test]
    fn the_agents_links_read_as_their_labels() {
        let (blocks, _) = parse("[Go](\"delete it\") then [Run](./x.sh --a)");
        let MdBlock::Paragraph { spans } = &blocks[0] else { panic!("{blocks:?}") };
        assert!(spans.iter().all(|s| matches!(s, InlineSpan::Text(_))), "{spans:?}");
    }

    #[test]
    fn task_items_are_marks_not_boxes() {
        let (blocks, _) = parse("- [x] done\n- [ ] todo");
        let MdBlock::ListItem { spans, .. } = &blocks[0] else { panic!("{blocks:?}") };
        assert!(matches!(&spans[0], InlineSpan::Text(t) if t == "\u{2611} "));
    }

    #[test]
    fn quotes_setext_headings_and_indented_code_are_not_dropped() {
        let (blocks, _) = parse("> quoted **b**\n> more\n\nTitle\n=====\n\n    code");
        assert!(matches!(&blocks[0], MdBlock::Quote { blocks } if matches!(&blocks[0], MdBlock::Paragraph { .. })), "{blocks:?}");
        assert!(matches!(&blocks[1], MdBlock::Heading { level: 1, text } if text == "Title"), "{blocks:?}");
        assert!(matches!(&blocks[2], MdBlock::CodeBlock { code, .. } if code == "code"), "{blocks:?}");
    }

    #[test]
    fn italic_and_strike_need_hugging_marks() {
        use crate::markdown::parse_inlines;
        let spans = parse_inlines("a *b* c _d_ ~~e~~", false);
        assert!(spans.iter().any(|s| matches!(s, InlineSpan::Italic(_))));
        assert_eq!(spans.iter().filter(|s| matches!(s, InlineSpan::Italic(_))).count(), 2);
        assert!(spans.iter().any(|s| matches!(s, InlineSpan::Strike(_))));
        for plain in ["2 * 3 * 4", "snake_case_name", "rm *.tmp and *.log", "a_b_c", "**bold**"] {
            assert!(!parse_inlines(plain, false).iter().any(|s| matches!(s, InlineSpan::Italic(_))), "{plain}");
        }
    }
}
