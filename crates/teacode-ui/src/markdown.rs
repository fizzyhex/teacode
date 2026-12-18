use tree_sitter::{Node, Parser};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InlineSpan {
    Text(String),
    Code(String),
    Bold(Vec<InlineSpan>),
    ScriptLink { label: String, script_path: String, args: Vec<String> },
    /// Parameterised local script: `[Label](./update.py --text {@text} --color {*blue|@hex})`.
    PromptScriptLink { label: String, script_path: String, args_template: String },
    QuotedReplyLink { label: String, reply_text: String },
    /// Parameterised follow-up: `[Label](Set {a|*b} to {@hex}.)`.
    PromptLink { label: String, template: String },
    WebLink { label: String, url: String },
    TabLink { label: String, tab_id: String },
    /// `*text*` or `_text_`.
    Italic(Vec<InlineSpan>),
    /// `~~text~~`.
    Strike(Vec<InlineSpan>),
    /// A mention in a sent message (a model, an agent, a file, a macro, an attachment), put
    /// where its placeholder landed (see crate::user_md). Replies never hold one.
    Pill(PillSpan),
    StreamingPending,
}

/// What a mention in a sent message is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PillKind {
    /// A model (`@Opus 5.5`).
    Model,
    /// One of the session's subagents (`@Subagent #1`).
    Instance,
    /// A typed `@Alias`.
    Agent,
    /// A `$macro`.
    Macro,
    /// An attachment (`[image #1]`).
    Media,
    File,
}

/// Where a mention leads when clicked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PillLink {
    None,
    /// A model's profile (its `@model:"…"` handle).
    Model(String),
    /// A subagent's tab.
    Tab(String),
    File { path: String, lines: Option<(u32, u32)>, dir: bool, image: bool },
}

/// A mention drawn as a chip: all it needs is resolved, so drawing it needs no app state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PillSpan {
    pub kind: PillKind,
    /// What it reads as (`@Opus 5.5`, a file's name).
    pub label: String,
    /// A dimmed tail: a linked device (` · coi-sim`), a file's lines (`:12-40`).
    pub suffix: Option<String>,
    pub link: PillLink,
    pub tip: Option<String>,
    /// What the tooltip says beside the text (a missing file).
    pub tip_hint: Option<&'static str>,
    /// A file that isn't there any more.
    pub missing: bool,
}

/// Returns `true` if `s` is a valid teacode Tab ID:
/// `<session_id>:chat`, `<session_id>:sub:<id>`, `<session_id>:term:<id>`, or `<session_id>:browser:<id>`.
pub fn is_tab_id(s: &str) -> bool {
    let mut parts = s.split(':');
    let Some(session) = parts.next() else { return false };
    let Some(kind) = parts.next() else { return false };
    if session.is_empty() || !session.bytes().all(is_tab_id_char) {
        return false;
    }
    match kind {
        "chat" => parts.next().is_none(),
        "sub" | "term" | "browser" | "doc" => {
            let Some(target) = parts.next() else { return false };
            !target.is_empty() && target.bytes().all(is_tab_id_char) && parts.next().is_none()
        }
        _ => false,
    }
}

fn is_tab_id_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

fn match_tab_id_at(input: &str, start: usize) -> Option<usize> {
    if start > 0 {
        let prev = input.as_bytes()[start - 1];
        if is_tab_id_char(prev) || prev == b':' || prev == b'/' {
            return None;
        }
    }
    let bytes = input.as_bytes();
    let mut end = start;
    while end < bytes.len() && (is_tab_id_char(bytes[end]) || bytes[end] == b':') {
        end += 1;
    }
    if end == start {
        return None;
    }
    let candidate = &input[start..end];
    if is_tab_id(candidate) {
        Some(end)
    } else {
        None
    }
}

/// What starts a list item: a bullet, or its number in an ordered list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListMarker {
    Bullet,
    Number(u64),
}

/// A table column's alignment, from its delimiter cell (`:--`, `:-:`, `--:`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TableAlign {
    None,
    Left,
    Center,
    Right,
}

/// Where an SVG fence is (packages/pwa's SvgPhase).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SvgPhase {
    Closed,
    /// Its reply is still streaming: more of it is coming.
    Streaming,
    /// Its reply ended with the fence still open: drawn as far as it came, completed, as its final picture.
    Cut,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MdBlock {
    Heading { level: u8, text: String },
    /// `depth`: 0 for a top-level item, 1 inside another item, and so on.
    Checkbox { line_index: usize, checked: bool, spans: Vec<InlineSpan>, depth: u8 },
    ListItem { depth: u8, marker: ListMarker, spans: Vec<InlineSpan> },
    /// A GFM pipe table; every row has as many cells as `header`.
    Table { align: Vec<TableAlign>, header: Vec<Vec<InlineSpan>>, rows: Vec<Vec<Vec<InlineSpan>>> },
    CodeBlock { lang: String, code: String },
    /// A ```mermaid fence: drawn as a diagram (see crate::mermaid).
    Mermaid { code: String },
    /// An ```svg fence (or an ```xml / ```html one holding an `<svg>`): drawn as an image with
    /// its source a tab away (see crate::svg_block). `lang` is the fence's label. One still being
    /// written is drawn as far as it has come (app/svg_stream.rs).
    SvgFence { lang: String, code: String, phase: SvgPhase },
    Visual { spec: String },
    Image { alt: String, src: String },
    Svg { code: String },
    Paragraph { spans: Vec<InlineSpan> },
    /// `<sub>…</sub>` credit/caption line: small, muted text with clickable links.
    Sub { spans: Vec<InlineSpan> },
    /// `> quoted`, with whatever it holds.
    Quote { blocks: Vec<MdBlock> },
    StreamingPending,
}

/// Parses GFM markdown using `tree-sitter-md` into renderable blocks.
/// When `is_streaming` is true, unclosed fenced code blocks, unclosed HTML blocks,
/// and unclosed trailing markdown tags/links collapse cleanly into `...` (`StreamingPending`)
/// until the agent closes them or finishes the section.
pub fn parse_markdown(input: &str, is_streaming: bool) -> Vec<MdBlock> {
    // A heading that is a single word and ends the text parses as nothing without its line end.
    let terminated;
    let input = if input.is_empty() || input.ends_with('\n') {
        input
    } else {
        terminated = format!("{input}\n");
        &terminated
    };
    let mut parser = Parser::new();
    if parser.set_language(&tree_sitter_md::LANGUAGE.into()).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(input, None) else {
        return Vec::new();
    };

    let root = tree.root_node();
    let mut blocks = Vec::new();
    collect_blocks(root, input, is_streaming, &mut blocks);
    blocks
}

fn collect_blocks(node: Node, src: &str, is_streaming: bool, out: &mut Vec<MdBlock>) {
    let mut cursor = node.walk();
    let children: Vec<Node> = node.children(&mut cursor).collect();
    let total = children.len();

    for (idx, child) in children.into_iter().enumerate() {
        let is_last = idx + 1 == total;
        match child.kind() {
            "section" | "document" => {
                collect_blocks(child, src, is_streaming && is_last, out);
            }
            "atx_heading" => {
                let raw = node_text(child, src).trim();
                let level = raw.chars().take_while(|&c| c == '#').count().clamp(1, 3) as u8;
                let text = raw.trim_start_matches('#').trim().to_string();
                out.push(MdBlock::Heading { level, text });
            }
            "fenced_code_block" => {
                let mut lang = String::new();
                let mut code = String::new();
                let mut delimiter_count = 0usize;

                let mut c = child.walk();
                for sub in child.children(&mut c) {
                    match sub.kind() {
                        "fenced_code_block_delimiter" => delimiter_count += 1,
                        "info_string" => {
                            lang = node_text(sub, src).trim().to_string();
                        }
                        "code_fence_content" => {
                            code = node_text(sub, src)
                                .trim_end_matches(&['\r', '\n'][..])
                                .to_string();
                        }
                        _ => {}
                    }
                }

                if crate::svg_block::is_svg_fence(&lang, &code) {
                    // An SVG still being written is drawn as far as it has come, never shown as raw code.
                    let phase = match (delimiter_count >= 2, is_streaming) {
                        (true, _) => SvgPhase::Closed,
                        (false, true) => SvgPhase::Streaming,
                        (false, false) => SvgPhase::Cut,
                    };
                    out.push(MdBlock::SvgFence { lang: crate::svg_block::fence_label(&lang), code, phase });
                } else if delimiter_count < 2 && is_streaming {
                    out.push(MdBlock::StreamingPending);
                } else if lang.eq_ignore_ascii_case("visual") || lang.eq_ignore_ascii_case("teacode-visual") {
                    out.push(MdBlock::Visual { spec: code });
                } else if crate::mermaid::is_mermaid_fence(&lang) {
                    out.push(MdBlock::Mermaid { code });
                } else if let Some(url) = fenced_path(&lang, &code) {
                    // A fence holding just a path reads as its chip.
                    out.push(MdBlock::Paragraph { spans: vec![InlineSpan::WebLink { label: code.trim().to_string(), url }] });
                } else {
                    out.push(MdBlock::CodeBlock { lang, code });
                }
            }
            "html_block" => {
                let raw = node_text(child, src);
                let trimmed = raw.trim();
                let closed = is_html_block_closed(trimmed);
                if !closed && is_streaming {
                    out.push(MdBlock::StreamingPending);
                } else if is_svg_block(trimmed) {
                    out.push(MdBlock::Svg {
                        code: trimmed.to_string(),
                    });
                } else if let Some(inner) = strip_sub_tag(trimmed) {
                    out.push(MdBlock::Sub {
                        spans: parse_inlines(inner, false),
                    });
                } else {
                    out.push(MdBlock::CodeBlock {
                        lang: "html".into(),
                        code: trimmed.to_string(),
                    });
                }
            }
            "list" => collect_list(child, src, is_streaming && is_last, 0, out),
            "pipe_table" => out.push(parse_table(child, src)),
            "block_quote" => {
                let inner = unquote(node_text(child, src));
                let blocks = parse_markdown(&inner, is_streaming && is_last);
                if !blocks.is_empty() {
                    out.push(MdBlock::Quote { blocks });
                }
            }
            "setext_heading" => {
                let raw = node_text(child, src);
                let level = if raw.trim_end().ends_with('=') { 1 } else { 2 };
                let text = raw.lines().next().unwrap_or("").trim().to_string();
                if !text.is_empty() {
                    out.push(MdBlock::Heading { level, text });
                }
            }
            "indented_code_block" => {
                let code = node_text(child, src)
                    .lines()
                    .map(|l| l.strip_prefix("    ").or_else(|| l.strip_prefix('\t')).unwrap_or(l))
                    .collect::<Vec<_>>()
                    .join("\n");
                let code = code.trim_matches(['\r', '\n']).to_string();
                if !code.is_empty() {
                    out.push(MdBlock::CodeBlock { lang: String::new(), code });
                }
            }
            "paragraph" => {
                let raw = node_text(child, src).trim();
                if raw.is_empty() {
                    continue;
                }
                if is_streaming && is_last && raw.starts_with('<') && !is_html_block_closed(raw) {
                    out.push(MdBlock::StreamingPending);
                    continue;
                }
                if is_svg_block(raw) {
                    out.push(MdBlock::Svg {
                        code: raw.to_string(),
                    });
                    continue;
                }
                push_paragraph_or_images(raw, is_streaming && is_last, out);
            }
            _ => {
                if (child.is_error() || child.is_missing()) && is_streaming {
                    out.push(MdBlock::StreamingPending);
                }
            }
        }
    }
}

/// A block quote's text without its `>` markers (one level).
fn unquote(raw: &str) -> String {
    raw.lines()
        .map(|l| {
            let t = l.trim_start();
            match t.strip_prefix('>') {
                Some(rest) => rest.strip_prefix(' ').unwrap_or(rest),
                None => l,
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The number of an ordered list marker (`3.`, `12)`), if it is one.
fn marker_number(text: &str) -> Option<u64> {
    let digits = text.trim().trim_end_matches(['.', ')']);
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then(|| digits.parse().ok()).flatten()
}

/// A list's items, in order, with nested lists right after their parent item.
/// Ordered lists count up from their first number, as GFM renders them.
fn collect_list(list: Node, src: &str, streaming_tail: bool, depth: u8, out: &mut Vec<MdBlock>) {
    let mut lc = list.walk();
    let items: Vec<Node> = list.children(&mut lc).filter(|n| n.kind() == "list_item").collect();
    let total = items.len();
    let mut next_number: Option<u64> = None;
    for (i, item) in items.into_iter().enumerate() {
        let item_is_last = streaming_tail && i + 1 == total;
        let mut checkbox: Option<bool> = None;
        let mut marker = ListMarker::Bullet;
        let mut text_parts = Vec::new();
        let mut nested = Vec::new();
        let mut ic = item.walk();
        for sub in item.children(&mut ic) {
            match sub.kind() {
                "task_list_marker_unchecked" => checkbox = Some(false),
                "task_list_marker_checked" => checkbox = Some(true),
                "list_marker_dot" | "list_marker_parenthesis" => {
                    if let Some(n) = marker_number(node_text(sub, src)) {
                        let n = *next_number.get_or_insert(n);
                        marker = ListMarker::Number(n);
                        next_number = Some(n.saturating_add(1));
                    }
                }
                "paragraph" => text_parts.push(node_text(sub, src).trim().to_string()),
                "list" => nested.push(sub),
                _ => {}
            }
        }
        let joined = text_parts.join(" ");
        let spans = parse_inlines(&joined, item_is_last && nested.is_empty());
        if let Some(checked) = checkbox {
            out.push(MdBlock::Checkbox { line_index: item.start_position().row, checked, spans, depth });
        } else if !spans.is_empty() || !nested.is_empty() {
            out.push(MdBlock::ListItem { depth, marker, spans });
        }
        let nested_total = nested.len();
        for (j, sub) in nested.into_iter().enumerate() {
            collect_list(sub, src, item_is_last && j + 1 == nested_total, depth.saturating_add(1), out);
        }
    }
}

/// A `pipe_table` node as a [`MdBlock::Table`].
fn parse_table(table: Node, src: &str) -> MdBlock {
    let cells = |row: Node| -> Vec<Vec<InlineSpan>> {
        let mut c = row.walk();
        row.children(&mut c)
            .filter(|n| n.kind() == "pipe_table_cell")
            .map(|cell| parse_inlines(&node_text(cell, src).trim().replace("\\|", "|"), false))
            .collect()
    };
    let mut header = Vec::new();
    let mut align = Vec::new();
    let mut rows = Vec::new();
    let mut tc = table.walk();
    for part in table.children(&mut tc) {
        match part.kind() {
            "pipe_table_header" => header = cells(part),
            "pipe_table_delimiter_row" => {
                let mut dc = part.walk();
                align = part
                    .children(&mut dc)
                    .filter(|n| n.kind() == "pipe_table_delimiter_cell")
                    .map(|cell| {
                        let mut k = cell.walk();
                        let kinds: Vec<&str> = cell.children(&mut k).map(|n| n.kind()).collect();
                        match (kinds.contains(&"pipe_table_align_left"), kinds.contains(&"pipe_table_align_right")) {
                            (true, true) => TableAlign::Center,
                            (true, false) => TableAlign::Left,
                            (false, true) => TableAlign::Right,
                            (false, false) => TableAlign::None,
                        }
                    })
                    .collect();
            }
            "pipe_table_row" => rows.push(cells(part)),
            _ => {}
        }
    }
    let width = header.len().max(1);
    header.resize(width, Vec::new());
    align.resize(width, TableAlign::None);
    for row in &mut rows {
        row.resize(width, Vec::new());
    }
    MdBlock::Table { align, header, rows }
}

impl MdBlock {
    /// Every run of inline text in the block (a table has one per cell), for
    /// finding links under the pointer.
    pub fn span_runs(&self) -> Vec<&[InlineSpan]> {
        match self {
            MdBlock::Paragraph { spans }
            | MdBlock::Sub { spans }
            | MdBlock::ListItem { spans, .. }
            | MdBlock::Checkbox { spans, .. } => {
                vec![spans.as_slice()]
            }
            MdBlock::Table { header, rows, .. } => {
                header.iter().chain(rows.iter().flatten()).map(Vec::as_slice).collect()
            }
            MdBlock::Quote { blocks } => blocks.iter().flat_map(MdBlock::span_runs).collect(),
            _ => Vec::new(),
        }
    }
}

fn node_text<'a>(node: Node, src: &'a str) -> &'a str {
    let range = node.byte_range();
    src.get(range).unwrap_or("")
}

fn is_svg_block(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    (lower.starts_with("<svg ") || lower.starts_with("<svg>")) && lower.contains("</svg>")
}

fn strip_sub_tag(trimmed: &str) -> Option<&str> {
    let inner = trimmed.strip_prefix("<sub>")?.strip_suffix("</sub>")?;
    if inner.contains('\n') || inner.contains("</sub>") {
        return None;
    }
    Some(inner.trim())
}

fn push_text_or_sub(seg: &str, is_streaming_tail: bool, out: &mut Vec<MdBlock>) {
    let trimmed = seg.trim();
    if trimmed.is_empty() {
        return;
    }
    if let Some(inner) = strip_sub_tag(trimmed) {
        out.push(MdBlock::Sub {
            spans: parse_inlines(inner, false),
        });
    } else {
        out.push(MdBlock::Paragraph {
            spans: parse_inlines(trimmed, is_streaming_tail),
        });
    }
}

fn push_paragraph_or_images(raw: &str, is_streaming_tail: bool, out: &mut Vec<MdBlock>) {
    let bytes = raw.as_bytes();
    let mut i = 0;
    let mut seg_start = 0;
    let mut in_code = false;

    while i < bytes.len() {
        if bytes[i] == b'`' {
            in_code = !in_code;
            i += 1;
            continue;
        }
        if !in_code && bytes[i] == b'!' && bytes.get(i + 1) == Some(&b'[') {
            if let Some(close_bracket) = raw[i + 2..].find(']') {
                let alt_start = i + 2;
                let alt_end = alt_start + close_bracket;
                if bytes.get(alt_end + 1) == Some(&b'(') {
                    if let Some(close_paren) = raw[alt_end + 2..].find(')') {
                        let target_start = alt_end + 2;
                        let target_end = target_start + close_paren;
                        push_text_or_sub(&raw[seg_start..i], false, out);
                        let alt = raw[alt_start..alt_end].trim().to_string();
                        let src = raw[target_start..target_end]
                            .trim()
                            .trim_start_matches('<')
                            .trim_end_matches('>')
                            .to_string();
                        if !src.is_empty() {
                            out.push(MdBlock::Image { alt, src });
                        }
                        i = target_end + 1;
                        seg_start = i;
                        continue;
                    } else if is_streaming_tail {
                        push_text_or_sub(&raw[seg_start..i], false, out);
                        out.push(MdBlock::StreamingPending);
                        return;
                    }
                }
            } else if is_streaming_tail {
                push_text_or_sub(&raw[seg_start..i], false, out);
                out.push(MdBlock::StreamingPending);
                return;
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        i += ch.len_utf8();
    }

    push_text_or_sub(&raw[seg_start..], is_streaming_tail, out);
}

fn is_html_block_closed(trimmed: &str) -> bool {
    if !trimmed.starts_with('<') || trimmed.starts_with("<!--") && trimmed.ends_with("-->") {
        return true;
    }
    if trimmed.ends_with("/>") {
        return true;
    }
    let after = &trimmed[1..];
    let tag: String = after
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if tag.is_empty() {
        return true;
    }
    trimmed.contains(&format!("</{}>", tag))
}

pub fn parse_inlines(input: &str, is_streaming_tail: bool) -> Vec<InlineSpan> {
    let mut spans = Vec::new();
    let mut buf = String::new();
    let bytes = input.as_bytes();
    let mut i = 0;

    let flush_buf = |buf: &mut String, spans: &mut Vec<InlineSpan>| {
        if !buf.is_empty() {
            spans.push(InlineSpan::Text(std::mem::take(buf)));
        }
    };

    while i < bytes.len() {
        // Inline link: [label](target)
        if bytes[i] == b'[' {
            if let Some(close_bracket) = input[i + 1..].find(']') {
                let label_start = i + 1;
                let label_end = label_start + close_bracket;
                if bytes.get(label_end + 1) == Some(&b'(') {
                    if let Some(close_paren) = find_target_close(&input[label_end + 2..]) {
                        let target_start = label_end + 2;
                        let target_end = target_start + close_paren;
                        let raw_label = &input[label_start..label_end];
                        let (label, bold_label) = if raw_label.len() > 4
                            && raw_label.starts_with("**")
                            && raw_label.ends_with("**")
                        {
                            (raw_label[2..raw_label.len() - 2].to_string(), true)
                        } else {
                            (raw_label.to_string(), false)
                        };
                        let target = input[target_start..target_end].trim();

                        flush_buf(&mut buf, &mut spans);
                        let link_span = if target.starts_with('"') && target.ends_with('"') && target.len() >= 2 {
                            InlineSpan::QuotedReplyLink {
                                label,
                                reply_text: target[1..target.len() - 1].to_string(),
                            }
                        } else if let Some((script_path, rest)) = split_script_target(target) {
                            if let Some(args_tpl) = rest {
                                if crate::prompt_link::is_template(&args_tpl) {
                                    InlineSpan::PromptScriptLink {
                                        label,
                                        script_path,
                                        args_template: args_tpl,
                                    }
                                } else {
                                    InlineSpan::ScriptLink {
                                        label,
                                        script_path,
                                        args: crate::prompt_link::split_shell_tokens(&args_tpl),
                                    }
                                }
                            } else {
                                InlineSpan::ScriptLink {
                                    label,
                                    script_path,
                                    args: Vec::new(),
                                }
                            }
                        } else if crate::prompt_link::is_template(target) {
                            InlineSpan::PromptLink {
                                label,
                                template: target.to_string(),
                            }
                        } else if let Some(stripped) = target.strip_prefix("tab:") {
                            InlineSpan::TabLink {
                                label,
                                tab_id: stripped.to_string(),
                            }
                        } else if is_tab_id(target) {
                            InlineSpan::TabLink {
                                label,
                                tab_id: target.to_string(),
                            }
                        } else if is_prose_target(target) {
                            InlineSpan::QuotedReplyLink {
                                label,
                                reply_text: target.to_string(),
                            }
                        } else {
                            InlineSpan::WebLink {
                                label,
                                url: target.to_string(),
                            }
                        };
                        if bold_label {
                            spans.push(InlineSpan::Bold(vec![link_span]));
                        } else {
                            spans.push(link_span);
                        }
                        i = target_end + 1;
                        continue;
                    } else if is_streaming_tail {
                        flush_buf(&mut buf, &mut spans);
                        spans.push(InlineSpan::StreamingPending);
                        return spans;
                    }
                }
            } else if is_streaming_tail {
                flush_buf(&mut buf, &mut spans);
                spans.push(InlineSpan::StreamingPending);
                return spans;
            }
        }

        // Inline code: `code` (if it's a bare Tab ID, promote to a clickable TabLink!)
        if bytes[i] == b'`' {
            if let Some(end) = input[i + 1..].find('`') {
                flush_buf(&mut buf, &mut spans);
                let code = &input[i + 1..i + 1 + end];
                if is_tab_id(code) {
                    spans.push(InlineSpan::TabLink {
                        label: code.to_string(),
                        tab_id: code.to_string(),
                    });
                } else if let Some(url) = code_span_path(code) {
                    spans.push(InlineSpan::WebLink { label: code.trim().to_string(), url });
                } else {
                    spans.push(InlineSpan::Code(code.to_string()));
                }
                i = i + 1 + end + 1;
                continue;
            } else if is_streaming_tail {
                flush_buf(&mut buf, &mut spans);
                spans.push(InlineSpan::StreamingPending);
                return spans;
            }
        }

        // Bare local file in prose: `<file:///…>`, `file:///…`, `C:\…\name.ext`.
        if let Some((end, url)) = match_bare_file_at(input, i) {
            flush_buf(&mut buf, &mut spans);
            spans.push(InlineSpan::WebLink { label: url.clone(), url });
            i = end;
            continue;
        }

        // Bare Tab ID in prose (e.g. `s-abc123:browser:b-1234`)
        if is_tab_id_char(bytes[i]) {
            if let Some(end) = match_tab_id_at(input, i) {
                flush_buf(&mut buf, &mut spans);
                let tab_id = input[i..end].to_string();
                spans.push(InlineSpan::TabLink {
                    label: tab_id.clone(),
                    tab_id,
                });
                i = end;
                continue;
            }
        }

        // Bold: **text** (recursively parse nested links/code)
        if input[i..].starts_with("**") {
            if let Some(end) = input[i + 2..].find("**") {
                flush_buf(&mut buf, &mut spans);
                let inner = parse_inlines(&input[i + 2..i + 2 + end], false);
                spans.push(InlineSpan::Bold(inner));
                i = i + 2 + end + 2;
                continue;
            } else if is_streaming_tail {
                flush_buf(&mut buf, &mut spans);
                spans.push(InlineSpan::StreamingPending);
                return spans;
            }
        }

        // Strikethrough: ~~text~~
        if input[i..].starts_with("~~") {
            if let Some(end) = input[i + 2..].find("~~").filter(|e| *e > 0) {
                flush_buf(&mut buf, &mut spans);
                spans.push(InlineSpan::Strike(parse_inlines(&input[i + 2..i + 2 + end], false)));
                i = i + 2 + end + 2;
                continue;
            }
        }

        // Italic: *text* or _text_
        if let Some((from, to)) = italic_at(input, i) {
            flush_buf(&mut buf, &mut spans);
            spans.push(InlineSpan::Italic(parse_inlines(&input[from..to], false)));
            i = to + 1;
            continue;
        }

        let ch = input[i..].chars().next().unwrap();
        buf.push(ch);
        i += ch.len_utf8();
    }

    flush_buf(&mut buf, &mut spans);
    spans
}

/// The inside (start, end) of an `*italic*` or `_italic_` run that opens at `i`, as CommonMark
/// reads one: the opener hugs a word, the closer hugs one too, and `_` never opens or closes
/// inside a word (`snake_case_name`). Code spans in between are skipped over.
fn italic_at(input: &str, i: usize) -> Option<(usize, usize)> {
    let b = input.as_bytes();
    let mark = *b.get(i)?;
    if mark != b'*' && mark != b'_' {
        return None;
    }
    if b.get(i + 1).is_none_or(|c| c.is_ascii_whitespace() || *c == mark) {
        return None;
    }
    if mark == b'_' && input[..i].chars().next_back().is_some_and(|c| c.is_alphanumeric()) {
        return None;
    }
    let mut j = i + 1;
    while j < b.len() {
        match b[j] {
            b'`' => match input[j + 1..].find('`') {
                Some(n) => j += n + 2,
                None => j += 1,
            },
            b'\n' if b.get(j + 1) == Some(&b'\n') => return None,
            c if c == mark => {
                let before = b[j - 1];
                let after = b.get(j + 1).copied();
                let word_after = input[j + 1..].chars().next().is_some_and(|c| c.is_alphanumeric());
                if j > i + 1 && !before.is_ascii_whitespace() && before != mark && after != Some(mark) && !(mark == b'_' && word_after) {
                    return Some((i + 1, j));
                }
                j += 1;
            }
            _ => j += 1,
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Paths named without a link (mirrors packages/protocol/src/file-links.ts
// `codeSpanPath`, `fencedPath`, `textPaths`; keep the two in step)
// ---------------------------------------------------------------------------

/// First segments that make a POSIX path without an extension unambiguous (`/etc/hosts`).
const POSIX_ROOTS: &[&str] = &[
    "Applications", "Library", "Users", "Volumes", "bin", "dev", "etc", "home", "lib", "mnt", "nix",
    "opt", "private", "proc", "root", "sbin", "srv", "sys", "tmp", "usr", "var", "workspace", "workspaces",
];

/// A file name with an extension (`app.rs`, `.eslintrc.json`) or a dotfile (`.env`).
fn has_extension(name: &str) -> bool {
    let word = |s: &str| s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if let Some((stem, ext)) = name.rsplit_once('.') {
        let ext_ok = (1..=12).contains(&ext.len()) && ext.as_bytes()[0].is_ascii_alphabetic() && word(ext);
        if ext_ok && !stem.is_empty() {
            return stem.bytes().any(|b| b != b'.');
        }
    }
    name.len() > 1 && name.starts_with('.') && name.as_bytes()[1].is_ascii_alphabetic() && word(&name[1..])
}

fn base_name(p: &str) -> &str {
    p.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(p)
}

/// `app.rs:12`, `app.rs:12-40`, `app.rs:12:4`, `app.rs#L12-L40` → the path and its lines.
fn split_line_suffix(t: &str) -> (&str, Option<(u32, u32)>) {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let parsed = (|| {
        if let Some((head, frag)) = t.rsplit_once('#') {
            let frag = frag.strip_prefix(['L', 'l'])?;
            let (a, b) = frag.split_once('-').map(|(a, b)| (a, b.trim_start_matches(['L', 'l']))).unwrap_or((frag, frag));
            return (digits(a) && digits(b)).then_some((head, a, b));
        }
        let drive = t.len() > 2 && t.as_bytes()[0].is_ascii_alphabetic() && t.as_bytes()[1] == b':';
        let skip = if drive { 2 } else { 0 };
        let colon = skip + t[skip..].find(':')?;
        let (head, tail) = (&t[..colon], &t[colon + 1..]);
        let range = match tail.split_once(':') {
            Some((range, col)) if digits(col) => range,
            Some(_) => return None,
            None => tail,
        };
        let (a, b) = range.split_once('-').unwrap_or((range, range));
        (digits(a) && digits(b)).then_some((head, a, b))
    })();
    if let Some((head, a, b)) = parsed {
        if has_extension(base_name(head)) {
            if let (Ok(a), Ok(b)) = (a.parse::<u32>(), b.parse::<u32>()) {
                if a > 0 {
                    return (head, Some((a, b.max(a))));
                }
            }
        }
    }
    (t, None)
}

/// Whether a forward-slash string reads as a path and nothing else.
fn path_shape(p: &str) -> bool {
    let b = p.as_bytes();
    let drive = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/';
    let home = p == "~" || p.starts_with("~/");
    if (if drive { &p[2..] } else { p }).contains(':') || p.contains("//") {
        return false;
    }
    // Drive and home paths are unambiguous, spaces and all.
    if drive || home {
        return true;
    }
    if p.starts_with('~') {
        return false;
    }
    let segs: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
    let last = segs.last().copied().unwrap_or("");
    if p.starts_with('/') {
        let known = segs.first().is_some_and(|s| POSIX_ROOTS.contains(s));
        if p.contains(char::is_whitespace) && !known {
            return false;
        }
        return segs.len() >= 2 && (known || has_extension(last));
    }
    let segment_ok = |s: &&str| s.chars().all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '@' | '+' | '~' | '-'));
    if !segs.iter().all(segment_ok) {
        return false;
    }
    if p.starts_with("./") || p.starts_with("../") {
        return segs.len() >= 2;
    }
    if segs.iter().all(|s| s.bytes().all(|b| b.is_ascii_digit() || b == b'.')) {
        return false;
    }
    if p.ends_with('/') {
        return segs.iter().all(|s| s.chars().any(char::is_alphabetic));
    }
    segs.len() >= 2 && has_extension(last)
}

/// The path an inline code span names, as a `file:` link target (forward
/// slashes, then `:12-40` when it names lines), or `None` when it is
/// anything else: code, a URL, a version number, a glob, prose like `a/b`.
/// The `file:` says "a file" outright, so `packages/pwa/` is never taken
/// for a web address.
pub fn code_span_path(code: &str) -> Option<String> {
    let raw = code.trim();
    if raw.is_empty()
        || raw.len() > 400
        || raw.contains("://")
        || raw.chars().any(|c| matches!(c, '<' | '>' | '|' | '"' | '*' | '?' | '$' | '`' | '{' | '}' | '\0' | '\r' | '\n' | '\t' | ';'))
        || crate::util::is_non_local_path(raw)
    {
        return None;
    }
    let (head, lines) = split_line_suffix(raw);
    let path = head.replace('\\', "/");
    if !path_shape(&path) {
        return None;
    }
    Some(match lines {
        Some((a, b)) if a == b => format!("file:{path}:{a}"),
        Some((a, b)) => format!("file:{path}:{a}-{b}"),
        None => format!("file:{path}"),
    })
}

/// The path a fenced code block holds, when it holds exactly one and nothing else.
pub fn fenced_path(lang: &str, code: &str) -> Option<String> {
    let lang = lang.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    let body = code.trim();
    if !matches!(lang.as_str(), "" | "text" | "txt" | "plain" | "plaintext" | "path") || body.is_empty() || body.contains('\n') {
        return None;
    }
    code_span_path(body)
}

/// A local file named bare in prose at `start`: a `<file:…>` autolink, a
/// `file://` URL, a Windows drive path ending in a file name with an
/// extension, or a home path (`~/notes/todo.md`). Returns where it ends and
/// its target. Trailing sentence punctuation stays prose.
fn match_bare_file_at(input: &str, start: usize) -> Option<(usize, String)> {
    let rest = &input[start..];
    let prev = input[..start].chars().next_back();
    if prev.is_some_and(|c| !(c.is_whitespace() || matches!(c, '(' | '"' | '\'' | '\u{201C}' | '['))) {
        return None;
    }
    let lower_head = rest.get(..7).map(str::to_ascii_lowercase).unwrap_or_default();
    if lower_head.starts_with("<file:") {
        let close = rest.find('>')?;
        let inner = &rest[1..close];
        if inner.is_empty() || inner.contains(char::is_whitespace) {
            return None;
        }
        return Some((start + close + 1, inner.to_string()));
    }
    let bytes = rest.as_bytes();
    let is_url = lower_head == "file://";
    let is_drive = bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
        && !bytes.get(3).is_some_and(|b| b.is_ascii_whitespace());
    let is_home = rest.len() > 2 && (rest.starts_with("~/") || rest.starts_with("~\\"));
    if !is_url && !is_drive && !is_home {
        return None;
    }
    let mut end = rest
        .find(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"' | '`' | '|' | '*'))
        .unwrap_or(rest.len());
    // Sentence punctuation and an unbalanced `)` after the path are prose.
    loop {
        let t = &rest[..end];
        let Some(last) = t.chars().next_back() else { break };
        let unbalanced = last == ')' && t.matches('(').count() < t.matches(')').count();
        if matches!(last, '.' | ',' | ';' | ':' | '!' | '?' | '\'' | ']' | '\u{201D}') || unbalanced {
            end -= last.len_utf8();
        } else {
            break;
        }
    }
    let target = &rest[..end];
    if is_drive {
        let name = target.rsplit(['\\', '/']).next().unwrap_or("");
        let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
        if ext.is_empty() || ext.len() > 8 || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return None;
        }
    }
    if is_drive || is_home {
        // Same rules as a path in code (no `$`, `;`, globs …), so the PWA agrees.
        code_span_path(target)?;
    } else if target.len() <= "file://".len() {
        return None;
    }
    Some((start + end, target.to_string()))
}

/// Finds the `)` closing a link target, balancing nested `()` and `{}` so
/// targets like `Set opacity to {@range(0,100)}%.` parse as one link.
fn find_target_close(s: &str) -> Option<usize> {
    let mut paren = 0i32;
    let mut brace = 0i32;
    for (i, c) in s.char_indices() {
        match c {
            '\n' if brace == 0 => return None,
            '{' => brace += 1,
            '}' => brace = (brace - 1).max(0),
            '(' => paren += 1,
            ')' if paren == 0 && brace == 0 => return Some(i),
            ')' => paren = (paren - 1).max(0),
            _ => {}
        }
    }
    None
}

fn is_script_path(head: &str) -> bool {
    let lower = head.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("tab:")
    {
        return false;
    }
    const EXTS: &[&str] = &[
        ".sh", ".py", ".js", ".ts", ".mjs", ".cjs", ".ps1", ".bat", ".cmd", ".rb", ".pl",
    ];
    EXTS.iter().any(|ext| lower.ends_with(ext))
}

/// Splits a link target into `(script_path, optional_args_str)` when the leading
/// token points to a supported local script file.
fn split_script_target(target: &str) -> Option<(String, Option<String>)> {
    let t = target.trim();
    if t.is_empty() {
        return None;
    }
    let (head, rest) = if let Some(quote) = t.chars().next().filter(|&c| c == '"' || c == '\'') {
        let after = &t[1..];
        let close = after.find(quote)?;
        let h = &after[..close];
        let r = after[close + 1..].trim();
        (h, r)
    } else if let Some(ws) = t.find(|c: char| c.is_ascii_whitespace()) {
        (&t[..ws], t[ws..].trim())
    } else {
        (t, "")
    };
    if !is_script_path(head) {
        return None;
    }
    let rest_opt = (!rest.is_empty()).then(|| rest.to_string());
    Some((head.to_string(), rest_opt))
}

/// Bare natural-language targets (`[Retry](Try again with more detail.)`) act as
/// follow-up replies rather than URLs or paths.
fn is_prose_target(t: &str) -> bool {
    let t = t.trim();
    if !t.contains(' ') || t.contains("://") || t.starts_with('/') || t.starts_with("./") || t.starts_with("../") || t.starts_with('#') || t.starts_with('<') {
        return false;
    }
    // `path "title"` style markdown titles are not prose.
    !t.ends_with('"')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_parameterised_and_prose_links() {
        let spans = parse_inlines(
            "[Customise](Set opacity to {@range(0,100)}%.) or [Retry](Try again.)",
            false,
        );
        assert_eq!(
            spans,
            vec![
                InlineSpan::PromptLink {
                    label: "Customise".into(),
                    template: "Set opacity to {@range(0,100)}%.".into(),
                },
                InlineSpan::Text(" or ".into()),
                InlineSpan::QuotedReplyLink {
                    label: "Retry".into(),
                    reply_text: "Try again.".into(),
                },
            ]
        );
    }

    #[test]
    fn parses_parameterised_and_expanded_script_links() {
        let spans = parse_inlines(
            "[Update](./update-sign.py --plaque {*OPEN|CLOSED} --dur {@range(1,10)}s) and [Run](scripts/build.ts --release) and [Web](https://example.com/app.js)",
            false,
        );
        assert_eq!(
            spans,
            vec![
                InlineSpan::PromptScriptLink {
                    label: "Update".into(),
                    script_path: "./update-sign.py".into(),
                    args_template: "--plaque {*OPEN|CLOSED} --dur {@range(1,10)}s".into(),
                },
                InlineSpan::Text(" and ".into()),
                InlineSpan::ScriptLink {
                    label: "Run".into(),
                    script_path: "scripts/build.ts".into(),
                    args: vec!["--release".into()],
                },
                InlineSpan::Text(" and ".into()),
                InlineSpan::WebLink {
                    label: "Web".into(),
                    url: "https://example.com/app.js".into(),
                },
            ]
        );
    }

    #[test]
    fn mermaid_fences_become_diagrams() {
        let blocks = parse_markdown("```mermaid\nflowchart LR\n  A --> B\n```\n\n```Mermaid title=x\ngraph TD\n```\n\n```mmd\nA\n```", false);
        assert_eq!(
            blocks,
            vec![
                MdBlock::Mermaid { code: "flowchart LR\n  A --> B".into() },
                MdBlock::Mermaid { code: "graph TD".into() },
                MdBlock::CodeBlock { lang: "mmd".into(), code: "A".into() },
            ]
        );
        // Still streaming: not drawn until the fence closes.
        assert_eq!(parse_markdown("```mermaid\nflowchart LR\n  A -->", true), vec![MdBlock::StreamingPending]);
    }

    #[test]
    fn svg_fences_become_images() {
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"/>";
        let md = format!("```svg\n{svg}\n```\n\n```xml\n<?xml version=\"1.0\"?>\n{svg}\n```\n\n```html\n{svg}\n```\n\n```xml\n<a/>\n```\n\n```html\n<div>{svg}</div>\n```");
        let blocks = parse_markdown(&md, false);
        assert_eq!(
            blocks,
            vec![
                MdBlock::SvgFence { lang: "svg".into(), code: svg.into(), phase: SvgPhase::Closed },
                MdBlock::SvgFence { lang: "xml".into(), code: format!("<?xml version=\"1.0\"?>\n{svg}"), phase: SvgPhase::Closed },
                MdBlock::SvgFence { lang: "html".into(), code: svg.into(), phase: SvgPhase::Closed },
                MdBlock::CodeBlock { lang: "xml".into(), code: "<a/>".into() },
                MdBlock::CodeBlock { lang: "html".into(), code: format!("<div>{svg}</div>") },
            ]
        );
    }

    #[test]
    fn an_svg_still_streaming_is_drawn_as_far_as_it_has_come() {
        let open = "Here:\n\n```svg\n<svg viewBox=\"0 0 10 10\">\n  <circle r=\"3\"/>";
        let code = "<svg viewBox=\"0 0 10 10\">\n  <circle r=\"3\"/>";
        let blocks = parse_markdown(open, true);
        assert_eq!(blocks.last(), Some(&MdBlock::SvgFence { lang: "svg".into(), code: code.into(), phase: SvgPhase::Streaming }));
        // The reply ended with it still open: cut off, drawn completed.
        assert_eq!(parse_markdown(open, false).last(), Some(&MdBlock::SvgFence { lang: "svg".into(), code: code.into(), phase: SvgPhase::Cut }));
        // Once it closes, it is closed.
        let closed = format!("{open}\n</svg>\n```");
        assert!(matches!(parse_markdown(&closed, true).last(), Some(MdBlock::SvgFence { phase: SvgPhase::Closed, .. })));
        // An xml fence is only known as an svg once its first tag has arrived.
        assert_eq!(parse_markdown("```xml\n<sv", true), vec![MdBlock::StreamingPending]);
        assert!(matches!(parse_markdown("```xml\n<svg ", true).as_slice(), [MdBlock::SvgFence { phase: SvgPhase::Streaming, .. }]));
    }

    #[test]
    fn unclosed_code_fence_and_html_block_render_pending_while_streaming() {
        let md = "# Status\n```rust\nfn main() {";
        let blocks = parse_markdown(md, true);
        assert_eq!(
            blocks,
            vec![
                MdBlock::Heading {
                    level: 1,
                    text: "Status".into()
                },
                MdBlock::StreamingPending,
            ]
        );

        let html = "<div>\n  <span>loading";
        let html_blocks = parse_markdown(html, true);
        assert_eq!(html_blocks, vec![MdBlock::StreamingPending]);

        let html_closed = "<div>\n  <span>done</span>\n</div>";
        let closed_blocks = parse_markdown(html_closed, true);
        assert!(matches!(closed_blocks[0], MdBlock::CodeBlock { .. }));
    }

    #[test]
    fn parses_script_links_quoted_reply_links_and_checkboxes() {
        let md = "- [ ] [Run tests](scripts/test.sh)\n- [x] [Approve](\"Looks great, ship it!\")";
        let blocks = parse_markdown(md, false);
        assert_eq!(
            blocks,
            vec![
                MdBlock::Checkbox {
                    line_index: 0,
                    checked: false,
                    spans: vec![InlineSpan::ScriptLink {
                        label: "Run tests".into(),
                        script_path: "scripts/test.sh".into(),
                        args: Vec::new(),
                    }],
                    depth: 0,
                },
                MdBlock::Checkbox {
                    line_index: 1,
                    checked: true,
                    spans: vec![InlineSpan::QuotedReplyLink {
                        label: "Approve".into(),
                        reply_text: "Looks great, ship it!".into(),
                    }],
                    depth: 0,
                },
            ]
        );
    }

    #[test]
    fn unclosed_inline_link_at_streaming_tail_becomes_pending() {
        let spans = parse_inlines("Click [here](scripts/run", true);
        assert_eq!(
            spans,
            vec![
                InlineSpan::Text("Click ".into()),
                InlineSpan::StreamingPending,
            ]
        );
    }

    #[test]
    fn parses_links_nested_inside_bold_and_bold_labels() {
        let spans = parse_inlines(
            "**[Instagram (@ottotorquay)](https://www.instagram.com/ottotorquay/)**: best source",
            false,
        );
        assert_eq!(
            spans,
            vec![
                InlineSpan::Bold(vec![InlineSpan::WebLink {
                    label: "Instagram (@ottotorquay)".into(),
                    url: "https://www.instagram.com/ottotorquay/".into(),
                }]),
                InlineSpan::Text(": best source".into()),
            ]
        );

        let bold_label = parse_inlines("[**Official site**](https://ottotorquay.co.uk/)", false);
        assert_eq!(
            bold_label,
            vec![InlineSpan::Bold(vec![InlineSpan::WebLink {
                label: "Official site".into(),
                url: "https://ottotorquay.co.uk/".into(),
            }])]
        );
    }

    #[test]
    fn parses_markdown_images_and_inline_svg_blocks() {
        let md = "# Spinning cube\n![spinning cube](file:///C:/Users/cayde/.chat/cube/cube.svg)\n\n<svg width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\"/></svg>";
        let blocks = parse_markdown(md, false);
        assert_eq!(
            blocks,
            vec![
                MdBlock::Heading {
                    level: 1,
                    text: "Spinning cube".into(),
                },
                MdBlock::Image {
                    alt: "spinning cube".into(),
                    src: "file:///C:/Users/cayde/.chat/cube/cube.svg".into(),
                },
                MdBlock::Svg {
                    code: "<svg width=\"10\" height=\"10\"><rect width=\"10\" height=\"10\"/></svg>".into(),
                },
            ]
        );
    }

    #[test]
    fn parses_bare_code_and_markdown_tab_links() {
        let spans = parse_inlines(
            "Open s-123:browser:b-1 or `s-123:term:t-2` or [Preview](tab:s-123:browser:b-3).",
            false,
        );
        assert_eq!(
            spans,
            vec![
                InlineSpan::Text("Open ".into()),
                InlineSpan::TabLink {
                    label: "s-123:browser:b-1".into(),
                    tab_id: "s-123:browser:b-1".into(),
                },
                InlineSpan::Text(" or ".into()),
                InlineSpan::TabLink {
                    label: "s-123:term:t-2".into(),
                    tab_id: "s-123:term:t-2".into(),
                },
                InlineSpan::Text(" or ".into()),
                InlineSpan::TabLink {
                    label: "Preview".into(),
                    tab_id: "s-123:browser:b-3".into(),
                },
                InlineSpan::Text(".".into()),
            ]
        );
    }

    #[test]
    fn bare_local_files_in_prose_become_links() {
        let spans = parse_inlines(
            "Saved to C:\\Users\\me\\out.png. See <file:///tmp/a.txt> and (file:///C:/x/b.md). Not C:\\Program or a:b.",
            false,
        );
        let links: Vec<&str> = spans
            .iter()
            .filter_map(|s| match s {
                InlineSpan::WebLink { url, .. } => Some(url.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(links, vec!["C:\\Users\\me\\out.png", "file:///tmp/a.txt", "file:///C:/x/b.md"]);
        assert_eq!(spans.last(), Some(&InlineSpan::Text("). Not C:\\Program or a:b.".into())));
    }

    /// Mirrors packages/daemon/src/__tests__/path-chips.test.ts.
    #[test]
    fn paths_in_inline_code_are_detected_like_the_pwa() {
        let p = |s: &str| code_span_path(s);
        // Windows
        assert_eq!(p("C:\\Users\\me\\notes.txt").as_deref(), Some("file:C:/Users/me/notes.txt"));
        assert_eq!(p("C:/Program Files (x86)/Tool/tool.exe").as_deref(), Some("file:C:/Program Files (x86)/Tool/tool.exe"));
        assert_eq!(p("E:\\Dev\\teacode\\").as_deref(), Some("file:E:/Dev/teacode/"));
        assert_eq!(p("d:/src/app.rs:12-40").as_deref(), Some("file:d:/src/app.rs:12-40"));
        // POSIX
        assert_eq!(p("/etc/hosts").as_deref(), Some("file:/etc/hosts"));
        assert_eq!(p("/Users/me/My Notes/todo.md").as_deref(), Some("file:/Users/me/My Notes/todo.md"));
        assert_eq!(p("/srv/app/run.sh").as_deref(), Some("file:/srv/app/run.sh"));
        // Home
        assert_eq!(p("~").as_deref(), Some("file:~"));
        assert_eq!(p("~\\Documents\\plan.md").as_deref(), Some("file:~/Documents/plan.md"));
        // Relative
        assert_eq!(p("src/app.rs").as_deref(), Some("file:src/app.rs"));
        assert_eq!(p("src\\app.rs:12").as_deref(), Some("file:src/app.rs:12"));
        assert_eq!(p("src/app.rs#L3-L9").as_deref(), Some("file:src/app.rs:3-9"));
        assert_eq!(p("src/app.rs:12:4").as_deref(), Some("file:src/app.rs:12"));
        assert_eq!(p("./run.sh").as_deref(), Some("file:./run.sh"));
        assert_eq!(p("../README").as_deref(), Some("file:../README"));
        assert_eq!(p(".github/workflows/ci.yml").as_deref(), Some("file:.github/workflows/ci.yml"));
        assert_eq!(p("packages/pwa/").as_deref(), Some("file:packages/pwa/"));
        assert_eq!(p("config/.env").as_deref(), Some("file:config/.env"));
        // False positives
        for code in [
            "https://example.com/a/b.png", "file://host/share/x.txt", "//cdn.example.com/x.js", "\\\\server\\share\\x.txt",
            "1.2.3", "v1.2/3.4", "1/2", "a/b", "and/or", "km/h", "TCP/IP", "@types/node", "react-dom/client",
            "/api/users", "/tmp", "/", "./", "package.json", "std::fs::read", "src/*.ts", "$HOME/x.txt",
            "a | b/c.txt", "cd src/app.rs", "x = a/b.c", "{a,b}/c.txt", "~user/x.txt", "",
        ] {
            assert_eq!(p(code), None, "{code}");
        }
    }

    #[test]
    fn path_code_spans_and_fences_become_file_links() {
        let spans = parse_inlines("Edited `src/app.rs:12`, ran `cargo build`.", false);
        assert_eq!(spans[1], InlineSpan::WebLink { label: "src/app.rs:12".into(), url: "file:src/app.rs:12".into() });
        assert_eq!(spans[3], InlineSpan::Code("cargo build".into()));
        let blocks = parse_markdown("```\n~/notes/todo.md\n```\n", false);
        assert_eq!(
            blocks,
            vec![MdBlock::Paragraph { spans: vec![InlineSpan::WebLink { label: "~/notes/todo.md".into(), url: "file:~/notes/todo.md".into() }] }]
        );
        assert!(matches!(parse_markdown("```sh\n~/notes/todo.md\n```\n", false)[0], MdBlock::CodeBlock { .. }));
        // Bare home paths in prose too, without the sentence's full stop.
        let spans = parse_inlines("Also ~/plans/q3.md. Not a/b.", false);
        assert_eq!(spans[1], InlineSpan::WebLink { label: "~/plans/q3.md".into(), url: "~/plans/q3.md".into() });
        assert_eq!(spans[2], InlineSpan::Text(". Not a/b.".into()));
    }

    #[test]
    fn parses_visual_fenced_blocks_and_streams_pending_when_unclosed() {
        let closed = parse_markdown("```visual\n{\"kind\":\"metrics\",\"items\":[]}\n```\n", false);
        assert_eq!(
            closed,
            vec![MdBlock::Visual {
                spec: "{\"kind\":\"metrics\",\"items\":[]}".into(),
            }]
        );

        let streaming = parse_markdown("```visual\n{\"kind\":\"metrics\"", true);
        assert_eq!(streaming, vec![MdBlock::StreamingPending]);
    }

    fn text(s: &str) -> Vec<InlineSpan> {
        vec![InlineSpan::Text(s.into())]
    }

    #[test]
    fn parses_gfm_tables_with_alignment() {
        let md = "| Name | Kind | Size |\n|:--|:-:|--:|\n| a.rs | **file** | `12` |\n| b | |\n| esc \\| pipe | x | 3 |\n";
        let blocks = parse_markdown(md, false);
        assert_eq!(blocks.len(), 1, "{blocks:?}");
        let MdBlock::Table { align, header, rows } = &blocks[0] else { panic!("{blocks:?}") };
        assert_eq!(align, &vec![TableAlign::Left, TableAlign::Center, TableAlign::Right]);
        assert_eq!(header, &vec![text("Name"), text("Kind"), text("Size")]);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0][1], vec![InlineSpan::Bold(text("file"))]);
        assert_eq!(rows[0][2], vec![InlineSpan::Code("12".into())]);
        // Short rows are padded to the header's width.
        assert_eq!(rows[1].len(), 3);
        assert!(rows[1][2].is_empty());
        assert_eq!(rows[2][0], text("esc | pipe"));

        let plain = parse_markdown("| a | b |\n|---|---|\n| 1 | 2 |\n", false);
        let MdBlock::Table { align, .. } = &plain[0] else { panic!("{plain:?}") };
        assert_eq!(align, &vec![TableAlign::None, TableAlign::None]);
    }

    #[test]
    fn parses_ordered_lists_with_start_numbers_and_nesting() {
        let md = "3. three\n9. four\n   1. sub\n   2. sub two\n      - deep\n5. five\n\n- top\n  - nested\n";
        let blocks = parse_markdown(md, false);
        let items: Vec<(u8, ListMarker, Vec<InlineSpan>)> = blocks
            .iter()
            .map(|b| match b {
                MdBlock::ListItem { depth, marker, spans } => (*depth, *marker, spans.clone()),
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(
            items,
            vec![
                (0, ListMarker::Number(3), text("three")),
                (0, ListMarker::Number(4), text("four")),
                (1, ListMarker::Number(1), text("sub")),
                (1, ListMarker::Number(2), text("sub two")),
                (2, ListMarker::Bullet, text("deep")),
                (0, ListMarker::Number(5), text("five")),
                (0, ListMarker::Bullet, text("top")),
                (1, ListMarker::Bullet, text("nested")),
            ]
        );
        // `0.` and `1)` start numbering too.
        let zero = parse_markdown("0. a\n1. b\n", false);
        assert!(matches!(zero[1], MdBlock::ListItem { marker: ListMarker::Number(1), .. }), "{zero:?}");
        let paren = parse_markdown("7) a\n8) b\n", false);
        assert!(matches!(paren[0], MdBlock::ListItem { marker: ListMarker::Number(7), .. }), "{paren:?}");
    }

    #[test]
    fn nested_checkboxes_keep_their_line_and_depth() {
        let blocks = parse_markdown("- [ ] top\n  - [x] inner\n", false);
        assert_eq!(
            blocks,
            vec![
                MdBlock::Checkbox { line_index: 0, checked: false, spans: text("top"), depth: 0 },
                MdBlock::Checkbox { line_index: 1, checked: true, spans: text("inner"), depth: 1 },
            ]
        );
    }

    #[test]
    fn sub_credit_line_parses_with_clickable_link() {
        let md = "![Red kite](~/.chat/abc/magic/3f9c.jpg)\n<sub>\"Red Kite\" by J. Smith, CC BY 2.0 · [source](https://flickr.com/photos/123)</sub>\n";
        let blocks = parse_markdown(md, false);
        assert_eq!(blocks.len(), 2, "{blocks:?}");
        assert!(matches!(&blocks[0], MdBlock::Image { alt, src } if alt == "Red kite" && src == "~/.chat/abc/magic/3f9c.jpg"));
        let MdBlock::Sub { spans } = &blocks[1] else {
            panic!("expected MdBlock::Sub, got {:?}", blocks[1]);
        };
        assert!(spans.iter().any(|s| matches!(
            s,
            InlineSpan::WebLink { label, url } if label == "source" && url == "https://flickr.com/photos/123"
        )), "{spans:?}");

        // Standalone <sub> paragraph also parses as MdBlock::Sub, not an HTML code block.
        let solo = parse_markdown("<sub>Public domain · [source](https://commons.wikimedia.org/wiki/File:X.jpg)</sub>\n", false);
        assert!(matches!(&solo[0], MdBlock::Sub { .. }), "{solo:?}");
    }
}
