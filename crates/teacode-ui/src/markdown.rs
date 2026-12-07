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
    StreamingPending,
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
    Visual { spec: String },
    Image { alt: String, src: String },
    Svg { code: String },
    Paragraph { spans: Vec<InlineSpan> },
    StreamingPending,
}

/// Parses GFM markdown using `tree-sitter-md` into renderable blocks.
/// When `is_streaming` is true, unclosed fenced code blocks, unclosed HTML blocks,
/// and unclosed trailing markdown tags/links collapse cleanly into `...` (`StreamingPending`)
/// until the agent closes them or finishes the section.
pub fn parse_markdown(input: &str, is_streaming: bool) -> Vec<MdBlock> {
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

                if delimiter_count < 2 && is_streaming {
                    out.push(MdBlock::StreamingPending);
                } else if lang.eq_ignore_ascii_case("visual") || lang.eq_ignore_ascii_case("teacode-visual") {
                    out.push(MdBlock::Visual { spec: code });
                } else if crate::mermaid::is_mermaid_fence(&lang) {
                    out.push(MdBlock::Mermaid { code });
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
                } else {
                    out.push(MdBlock::CodeBlock {
                        lang: "html".into(),
                        code: trimmed.to_string(),
                    });
                }
            }
            "list" => collect_list(child, src, is_streaming && is_last, 0, out),
            "pipe_table" => out.push(parse_table(child, src)),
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
            MdBlock::Paragraph { spans } | MdBlock::ListItem { spans, .. } | MdBlock::Checkbox { spans, .. } => {
                vec![spans.as_slice()]
            }
            MdBlock::Table { header, rows, .. } => {
                header.iter().chain(rows.iter().flatten()).map(Vec::as_slice).collect()
            }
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
                        let before = raw[seg_start..i].trim();
                        if !before.is_empty() {
                            out.push(MdBlock::Paragraph {
                                spans: parse_inlines(before, false),
                            });
                        }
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
                        let before = raw[seg_start..i].trim();
                        if !before.is_empty() {
                            out.push(MdBlock::Paragraph {
                                spans: parse_inlines(before, false),
                            });
                        }
                        out.push(MdBlock::StreamingPending);
                        return;
                    }
                }
            } else if is_streaming_tail {
                let before = raw[seg_start..i].trim();
                if !before.is_empty() {
                    out.push(MdBlock::Paragraph {
                        spans: parse_inlines(before, false),
                    });
                }
                out.push(MdBlock::StreamingPending);
                return;
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        i += ch.len_utf8();
    }

    let tail = raw[seg_start..].trim();
    if !tail.is_empty() {
        out.push(MdBlock::Paragraph {
            spans: parse_inlines(tail, is_streaming_tail),
        });
    }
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

        let ch = input[i..].chars().next().unwrap();
        buf.push(ch);
        i += ch.len_utf8();
    }

    flush_buf(&mut buf, &mut spans);
    spans
}

/// A local file named bare in prose at `start`: a `<file:…>` autolink, a
/// `file://` URL, or a Windows drive path ending in a file name with an
/// extension. Returns where it ends and its target. Trailing sentence
/// punctuation stays prose.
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
    if !is_url && !is_drive {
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
}
