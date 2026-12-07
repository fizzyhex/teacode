//! Live-preview markdown: the pure half of the document editor.
//!
//! The buffer is always markdown source. Every source line is laid out on its
//! own and styled in place: away from the caret its markup (`**`, `# `, link
//! targets) is hidden and list markers turn into glyphs; on the lines being
//! edited the markup shows, dimmed. Multi-line constructs (fenced code,
//! `visual` cards, inline SVG, image lines) become widgets until the caret
//! enters them. Each styled line keeps a map from what is drawn back to the
//! source, so a click lands where it looks like it lands.

use std::ops::Range;

/// Byte ranges of each line in `text` (newlines excluded). Always at least one.
pub fn line_ranges(text: &str) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut start = 0;
    for (i, b) in text.bytes().enumerate() {
        if b == b'\n' {
            out.push(start..i);
            start = i + 1;
        }
    }
    out.push(start..text.len());
    out
}

/// The line containing byte offset `ix`.
#[cfg(test)]
pub fn line_of(lines: &[Range<usize>], ix: usize) -> usize {
    match lines.binary_search_by(|r| {
        if ix < r.start {
            std::cmp::Ordering::Greater
        } else if ix > r.end {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Equal
        }
    }) {
        Ok(i) => i,
        Err(i) => i.min(lines.len().saturating_sub(1)),
    }
}

// ---------------------------------------------------------------------------
// Segments: lines grouped into what renders as one piece
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub enum SegKind {
    /// One ordinary line.
    Line,
    /// A fenced block, delimiters included. `closed` is false while the
    /// closing fence hasn't been typed yet (it then runs to the end).
    Fence { lang: String, closed: bool },
    /// `<svg …>` … `</svg>`.
    Svg,
    /// A line that is nothing but `![alt](src)`.
    Image { alt: String, src: String },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Segment {
    /// Line indices.
    pub lines: Range<usize>,
    pub kind: SegKind,
}

pub fn segments(text: &str, lines: &[Range<usize>]) -> Vec<Segment> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = &text[lines[i].clone()];
        if let Some((ch, n, info)) = fence_open(line) {
            let close = (i + 1..lines.len()).find(|&j| fence_close(&text[lines[j].clone()], ch, n));
            let end = close.map_or(lines.len(), |j| j + 1);
            out.push(Segment { lines: i..end, kind: SegKind::Fence { lang: info, closed: close.is_some() } });
            i = end;
            continue;
        }
        if is_svg_open(line) {
            if let Some(j) = (i..lines.len()).find(|&j| text[lines[j].clone()].to_ascii_lowercase().contains("</svg>")) {
                out.push(Segment { lines: i..j + 1, kind: SegKind::Svg });
                i = j + 1;
                continue;
            }
        }
        if let Some((alt, src)) = image_line(line) {
            out.push(Segment { lines: i..i + 1, kind: SegKind::Image { alt, src } });
            i += 1;
            continue;
        }
        out.push(Segment { lines: i..i + 1, kind: SegKind::Line });
        i += 1;
    }
    out
}

fn leading_spaces(s: &str) -> usize {
    s.bytes().take_while(|&b| b == b' ').count()
}

/// An opening code fence: (fence char, run length, info string).
pub fn fence_open(line: &str) -> Option<(u8, usize, String)> {
    let sp = leading_spaces(line);
    if sp > 3 {
        return None;
    }
    let rest = &line[sp..];
    let ch = *rest.as_bytes().first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let n = rest.bytes().take_while(|&b| b == ch).count();
    if n < 3 {
        return None;
    }
    let info = rest[n..].trim();
    if ch == b'`' && info.contains('`') {
        return None;
    }
    Some((ch, n, info.split_whitespace().next().unwrap_or("").to_string()))
}

fn fence_close(line: &str, ch: u8, n: usize) -> bool {
    let sp = leading_spaces(line);
    if sp > 3 {
        return false;
    }
    let rest = &line[sp..];
    let run = rest.bytes().take_while(|&b| b == ch).count();
    run >= n && rest[run..].trim().is_empty()
}

fn is_svg_open(line: &str) -> bool {
    let t = line.trim_start().as_bytes();
    t.len() >= 4
        && t[..4].eq_ignore_ascii_case(b"<svg")
        && t.get(4).is_none_or(|b| matches!(b, b' ' | b'>' | b'\t' | b'/'))
}

/// `![alt](src)` filling the whole line (an optional `"title"` is dropped).
pub fn image_line(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    let rest = t.strip_prefix("![")?;
    let close = rest.find("](")?;
    let alt = &rest[..close];
    let target = rest[close + 2..].strip_suffix(')')?;
    if alt.contains(']') || target.contains(')') || target.contains('(') {
        return None;
    }
    let target = target.trim();
    let src = match target.find(" \"") {
        Some(q) if target.ends_with('"') => &target[..q],
        _ => target,
    };
    let src = src.trim().trim_start_matches('<').trim_end_matches('>');
    (!src.is_empty()).then(|| (alt.trim().to_string(), src.to_string()))
}

// ---------------------------------------------------------------------------
// Line structure
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineKind {
    Blank,
    Heading(u8),
    Bullet,
    Ordered,
    Task(bool),
    Quote,
    Rule,
    Table,
    Para,
}

/// What a line starts with: its kind and the byte length of its marker
/// prefix (indent included), i.e. where its content begins.
pub fn line_prefix(line: &str, prev_blank: bool) -> (LineKind, usize) {
    let t = line.trim();
    if t.is_empty() {
        return (LineKind::Blank, line.len());
    }
    let sp = leading_spaces(line);
    let rest = &line[sp..];
    if sp <= 3 {
        let hashes = rest.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hashes) {
            let after = &rest[hashes..];
            if after.is_empty() || after.starts_with(' ') || after.starts_with('\t') {
                let ws = after.len() - after.trim_start().len();
                return (LineKind::Heading(hashes as u8), sp + hashes + ws);
            }
        }
        if prev_blank && is_rule(t) {
            return (LineKind::Rule, line.len());
        }
        if let Some(q) = rest.strip_prefix('>') {
            let ws = usize::from(q.starts_with(' '));
            return (LineKind::Quote, sp + 1 + ws);
        }
        if rest.starts_with('|') {
            return (LineKind::Table, 0);
        }
    }
    if let Some((marker_len, ordered)) = list_marker(rest) {
        let after = &rest[marker_len..];
        let ws = after.len() - after.trim_start_matches([' ', '\t']).len();
        if ws > 0 || after.is_empty() {
            let body = &after[ws..];
            if let Some(mark) = task_box(body) {
                let after_box = &body[3..];
                let ws2 = after_box.len() - after_box.trim_start_matches([' ', '\t']).len();
                if ws2 > 0 || after_box.is_empty() {
                    return (LineKind::Task(mark), sp + marker_len + ws + 3 + ws2);
                }
            }
            let kind = if ordered { LineKind::Ordered } else { LineKind::Bullet };
            return (kind, sp + marker_len + ws);
        }
    }
    (LineKind::Para, 0)
}

fn is_rule(t: &str) -> bool {
    let Some(c) = t.chars().next() else { return false };
    if !matches!(c, '-' | '*' | '_') {
        return false;
    }
    let n = t.chars().filter(|&x| x == c).count();
    n >= 3 && t.chars().all(|x| x == c || x == ' ' || x == '\t')
}

/// `-`, `*`, `+` or `12.` / `12)`: (marker byte length, ordered).
fn list_marker(s: &str) -> Option<(usize, bool)> {
    let b = s.as_bytes();
    match b.first()? {
        b'-' | b'*' | b'+' => Some((1, false)),
        b'0'..=b'9' => {
            let digits = b.iter().take_while(|c| c.is_ascii_digit()).count();
            (digits <= 9 && matches!(b.get(digits), Some(b'.') | Some(b')'))).then_some((digits + 1, true))
        }
        _ => None,
    }
}

fn task_box(s: &str) -> Option<bool> {
    let b = s.as_bytes();
    if b.len() >= 3 && b[0] == b'[' && b[2] == b']' {
        match b[1] {
            b' ' => Some(false),
            b'x' | b'X' => Some(true),
            _ => None,
        }
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Display ↔ source mapping
// ---------------------------------------------------------------------------

/// A run of the line: either source text drawn as-is, or a source range drawn
/// as something else (hidden markup draws as nothing).
#[derive(Clone, Debug, PartialEq)]
pub struct Chunk {
    pub src: Range<usize>,
    pub disp: Range<usize>,
    pub kept: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DispMap {
    pub chunks: Vec<Chunk>,
}

impl DispMap {
    /// Where source offset `i` is drawn.
    pub fn to_disp(&self, i: usize) -> usize {
        for c in &self.chunks {
            if i < c.src.start {
                return c.disp.start;
            }
            if i <= c.src.end {
                if c.kept {
                    return c.disp.start + (i - c.src.start);
                }
                if i == c.src.end {
                    continue; // prefer the start of whatever follows
                }
                return if i == c.src.start { c.disp.start } else { c.disp.end };
            }
        }
        self.chunks.last().map_or(0, |c| c.disp.end)
    }

    /// The source offset for a drawn offset `j`. Where hidden markup sits at
    /// `j`, the latest source position wins (after an opening `**`, after a
    /// closing link target), which is where a caret would usually be wanted.
    pub fn to_src(&self, j: usize) -> usize {
        let mut best = None;
        for c in &self.chunks {
            if j < c.disp.start || j > c.disp.end {
                continue;
            }
            let s = if c.kept {
                c.src.start + (j - c.disp.start)
            } else if j == c.disp.start && j != c.disp.end {
                c.src.start
            } else {
                c.src.end
            };
            best = Some(best.map_or(s, |b: usize| b.max(s)));
        }
        best.unwrap_or_else(|| self.chunks.last().map_or(0, |c| c.src.end))
    }
}

// ---------------------------------------------------------------------------
// Styled lines
// ---------------------------------------------------------------------------

pub const BOLD: u8 = 1;
pub const ITALIC: u8 = 2;
pub const CODE: u8 = 4;
pub const STRIKE: u8 = 8;
pub const LINK: u8 = 16;
/// Markup shown on an edited line (drawn dim).
pub const MARKER: u8 = 32;
/// A list glyph or number (drawn secondary).
pub const GLYPH: u8 = 64;

/// A link on a styled line, in display coordinates.
#[derive(Clone, Debug, PartialEq)]
pub struct LineLink {
    /// Everything drawn for the link, decoration included.
    pub disp: Range<usize>,
    /// The whole `[label](target)` in line-local source coordinates.
    pub src: Range<usize>,
    pub label: String,
    pub target: String,
    pub image: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct StyledLine {
    pub kind: LineKind,
    pub display: String,
    pub map: DispMap,
    /// Display ranges with style flags (unstyled text has no entry).
    pub spans: Vec<(Range<usize>, u8)>,
    pub links: Vec<LineLink>,
    /// Display range of the drawn task box.
    pub checkbox: Option<Range<usize>>,
    /// Line-local source offset where the content begins after the markers.
    pub content_start: usize,
}

/// Turns a link into the text drawn around its label while the line is not
/// being edited, e.g. `("✦ ", " ▾")` for a parameterised prompt.
pub type Decorate<'a> = &'a dyn Fn(&str, &str, bool) -> (String, String);

struct Builder<'a> {
    src: &'a str,
    active: bool,
    display: String,
    chunks: Vec<Chunk>,
    spans: Vec<(Range<usize>, u8)>,
}

impl Builder<'_> {
    fn keep(&mut self, r: Range<usize>, flags: u8) {
        if r.is_empty() {
            return;
        }
        let d0 = self.display.len();
        self.display.push_str(&self.src[r.clone()]);
        let d = d0..self.display.len();
        if flags != 0 {
            self.spans.push((d.clone(), flags));
        }
        self.chunks.push(Chunk { src: r, disp: d, kept: true });
    }

    fn replace(&mut self, r: Range<usize>, shown: &str, flags: u8) {
        let d0 = self.display.len();
        self.display.push_str(shown);
        let d = d0..self.display.len();
        if flags != 0 && !d.is_empty() {
            self.spans.push((d.clone(), flags));
        }
        self.chunks.push(Chunk { src: r, disp: d, kept: false });
    }

    /// Markup: dim on an edited line, gone otherwise.
    fn marker(&mut self, r: Range<usize>) {
        if r.is_empty() {
            return;
        }
        if self.active {
            self.keep(r, MARKER);
        } else {
            self.replace(r, "", 0);
        }
    }
}

/// Styles one source line. `active` lines show their markup (dimmed);
/// others hide it. `prev_blank` tells a `---` rule from a setext underline.
/// A line shown exactly as written (code), optionally all in one style.
pub fn plain_line(src: &str, flags: u8) -> StyledLine {
    StyledLine {
        kind: LineKind::Para,
        display: src.to_string(),
        map: DispMap { chunks: vec![Chunk { src: 0..src.len(), disp: 0..src.len(), kept: true }] },
        spans: if flags != 0 && !src.is_empty() { vec![(0..src.len(), flags)] } else { Vec::new() },
        links: Vec::new(),
        checkbox: None,
        content_start: 0,
    }
}

pub fn style_line(src: &str, active: bool, prev_blank: bool, decorate: Decorate) -> StyledLine {
    let (kind, content_start) = line_prefix(src, prev_blank);
    let mut b = Builder { src, active, display: String::new(), chunks: Vec::new(), spans: Vec::new() };
    let mut links = Vec::new();
    let mut checkbox = None;

    match kind {
        LineKind::Blank => b.keep(0..src.len(), 0),
        LineKind::Rule => b.marker(0..src.len()),
        LineKind::Table => {
            let mut last = 0;
            for (i, c) in src.char_indices() {
                if c == '|' {
                    b.keep(last..i, 0);
                    b.keep(i..i + 1, MARKER);
                    last = i + 1;
                }
            }
            b.keep(last..src.len(), 0);
        }
        LineKind::Heading(_) | LineKind::Quote => {
            let sp = leading_spaces(src);
            b.keep(0..sp, 0);
            b.marker(sp..content_start);
            inline(&mut b, sp.max(content_start)..src.len(), 0, decorate, &mut links);
        }
        LineKind::Bullet => {
            let sp = leading_spaces(src);
            b.keep(0..sp, 0);
            if active {
                b.keep(sp..content_start, MARKER);
            } else {
                b.replace(sp..content_start, "•\u{2002}", GLYPH);
            }
            inline(&mut b, content_start..src.len(), 0, decorate, &mut links);
        }
        LineKind::Ordered => {
            b.keep(0..content_start, GLYPH);
            inline(&mut b, content_start..src.len(), 0, decorate, &mut links);
        }
        LineKind::Task(_) => {
            let sp = leading_spaces(src);
            b.keep(0..sp, 0);
            if active {
                b.keep(sp..content_start, MARKER);
            } else {
                let d0 = b.display.len();
                b.replace(sp..content_start, "\u{2003}\u{2002}", 0);
                checkbox = Some(d0..d0 + "\u{2003}".len());
            }
            inline(&mut b, content_start..src.len(), 0, decorate, &mut links);
        }
        LineKind::Para => inline(&mut b, 0..src.len(), 0, decorate, &mut links),
    }

    // Close the map over anything the parser didn't visit.
    let covered = b.chunks.last().map_or(0, |c| c.src.end);
    if covered < src.len() {
        b.keep(covered..src.len(), 0);
    }
    StyledLine {
        kind,
        display: b.display,
        map: DispMap { chunks: b.chunks },
        spans: b.spans,
        links,
        checkbox,
        content_start,
    }
}

fn is_punct(b: u8) -> bool {
    b.is_ascii_punctuation()
}

/// Inline markup within `range` of the builder's source.
fn inline(b: &mut Builder, range: Range<usize>, flags: u8, decorate: Decorate, links: &mut Vec<LineLink>) {
    let src = b.src;
    let bytes = src.as_bytes();
    let mut i = range.start;
    let mut text_start = i;
    let flush = |b: &mut Builder, from: usize, to: usize| b.keep(from..to, flags);

    while i < range.end {
        let c = bytes[i];
        // Backslash escape: the backslash is markup.
        if c == b'\\' && i + 1 < range.end && is_punct(bytes[i + 1]) {
            flush(b, text_start, i);
            b.marker(i..i + 1);
            b.keep(i + 1..i + 2, flags);
            i += 2;
            text_start = i;
            continue;
        }
        if c == b'`' {
            let n = bytes[i..range.end].iter().take_while(|&&x| x == b'`').count();
            if let Some(close) = find_run(src, i + n, range.end, b'`', n) {
                flush(b, text_start, i);
                b.marker(i..i + n);
                b.keep(i + n..close, flags | CODE);
                b.marker(close..close + n);
                i = close + n;
                text_start = i;
                continue;
            }
            i += n;
            continue;
        }
        if c == b'*' || c == b'_' {
            let n = bytes[i..range.end].iter().take_while(|&&x| x == c).count().min(3);
            let opens = bytes.get(i + n).is_some_and(|x| !x.is_ascii_whitespace())
                && (c == b'*' || i == 0 || !bytes[i - 1].is_ascii_alphanumeric());
            if opens {
                if let Some(close) = find_emphasis_close(src, i + n, range.end, c, n) {
                    flush(b, text_start, i);
                    let f = match n {
                        1 => ITALIC,
                        2 => BOLD,
                        _ => BOLD | ITALIC,
                    };
                    b.marker(i..i + n);
                    inline(b, i + n..close, flags | f, decorate, links);
                    b.marker(close..close + n);
                    i = close + n;
                    text_start = i;
                    continue;
                }
            }
            i += n;
            continue;
        }
        if c == b'~' && bytes.get(i + 1) == Some(&b'~') {
            if let Some(close) = src[i + 2..range.end].find("~~").map(|p| p + i + 2).filter(|&p| p > i + 2) {
                flush(b, text_start, i);
                b.marker(i..i + 2);
                inline(b, i + 2..close, flags | STRIKE, decorate, links);
                b.marker(close..close + 2);
                i = close + 2;
                text_start = i;
                continue;
            }
        }
        let image = c == b'!' && bytes.get(i + 1) == Some(&b'[');
        if c == b'[' || image {
            let open_len = if image { 2 } else { 1 };
            if let Some((label_end, target_end)) = parse_link(src, i + open_len, range.end) {
                flush(b, text_start, i);
                let label = src[i + open_len..label_end].to_string();
                let target = src[label_end + 2..target_end].trim().to_string();
                let d0 = b.display.len();
                if b.active {
                    b.keep(i..i + open_len, MARKER);
                    inline(b, i + open_len..label_end, flags | LINK, decorate, links);
                    b.keep(label_end..target_end + 1, MARKER);
                } else {
                    let (pre, post) = decorate(&label, &target, image);
                    b.replace(i..i + open_len, &pre, flags | LINK);
                    inline(b, i + open_len..label_end, flags | LINK, decorate, links);
                    b.replace(label_end..target_end + 1, &post, flags | LINK);
                }
                links.push(LineLink {
                    disp: d0..b.display.len(),
                    src: i..target_end + 1,
                    label,
                    target,
                    image,
                });
                i = target_end + 1;
                text_start = i;
                continue;
            }
        }
        if (c == b'h' || c == b'H') && (i == range.start || !bytes[i - 1].is_ascii_alphanumeric()) {
            let rest = &src[i..range.end];
            if rest.starts_with("http://") || rest.starts_with("https://") {
                let mut end = i + rest.find(|ch: char| ch.is_whitespace() || ch == '<' || ch == '>').unwrap_or(rest.len());
                while end > i && matches!(bytes[end - 1], b'.' | b',' | b')' | b';' | b':' | b'!' | b'?') {
                    end -= 1;
                }
                flush(b, text_start, i);
                let d0 = b.display.len();
                b.keep(i..end, flags | LINK);
                links.push(LineLink {
                    disp: d0..b.display.len(),
                    src: i..end,
                    label: src[i..end].to_string(),
                    target: src[i..end].to_string(),
                    image: false,
                });
                i = end;
                text_start = i;
                continue;
            }
        }
        i += src[i..].chars().next().map_or(1, char::len_utf8);
    }
    flush(b, text_start, range.end.max(text_start));
}

/// The next run of exactly `n` × `ch` at or after `from`.
fn find_run(src: &str, from: usize, end: usize, ch: u8, n: usize) -> Option<usize> {
    let b = src.as_bytes();
    let mut i = from;
    while i < end {
        if b[i] == ch {
            let run = b[i..end].iter().take_while(|&&x| x == ch).count();
            if run == n {
                return Some(i);
            }
            i += run;
        } else {
            i += 1;
        }
    }
    None
}

/// A closing emphasis run of `n` × `ch` that isn't preceded by whitespace.
fn find_emphasis_close(src: &str, from: usize, end: usize, ch: u8, n: usize) -> Option<usize> {
    let b = src.as_bytes();
    let mut i = from;
    while i + n <= end {
        if b[i] == b'`' {
            // Code spans hide their content from emphasis.
            let run = b[i..end].iter().take_while(|&&x| x == b'`').count();
            match find_run(src, i + run, end, b'`', run) {
                Some(close) => {
                    i = close + run;
                    continue;
                }
                None => {
                    i += run;
                    continue;
                }
            }
        }
        if b[i] == ch {
            let run = b[i..end].iter().take_while(|&&x| x == ch).count();
            let after_ok = ch == b'*' || b.get(i + run).is_none_or(|x| !x.is_ascii_alphanumeric());
            if run >= n && i > from && !b[i - 1].is_ascii_whitespace() && after_ok {
                return Some(i + run - n);
            }
            i += run;
            continue;
        }
        i += 1;
    }
    None
}

/// `[label](target)` starting after the opening bracket at `from`:
/// (index of `]`, index of the closing `)`).
fn parse_link(src: &str, from: usize, end: usize) -> Option<(usize, usize)> {
    let b = src.as_bytes();
    let mut depth = 0i32;
    let mut i = from;
    let label_end = loop {
        if i >= end {
            return None;
        }
        match b[i] {
            b'\\' => i += 1,
            b'[' => depth += 1,
            b']' if depth == 0 => break i,
            b']' => depth -= 1,
            _ => {}
        }
        i += 1;
    };
    if b.get(label_end + 1) != Some(&b'(') {
        return None;
    }
    // Balance `()` and `{}` so tuneable targets like `{@range(0,100)}` stay whole.
    let (mut paren, mut brace) = (0i32, 0i32);
    let mut j = label_end + 2;
    while j < end {
        match b[j] {
            b'{' => brace += 1,
            b'}' => brace = (brace - 1).max(0),
            b'(' => paren += 1,
            b')' if paren == 0 && brace == 0 => return (j > label_end + 2).then_some((label_end, j)),
            b')' => paren -= 1,
            _ => {}
        }
        j += 1;
    }
    None
}

// ---------------------------------------------------------------------------
// Whole-buffer styling, markup always shown (the chat composer)
// ---------------------------------------------------------------------------

/// How a whole line is drawn, beyond its inline spans.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineClass {
    Heading,
    Quote,
    /// A ticked task.
    Done,
    /// Inside a fenced code block, fences included.
    Code,
}

/// `text` styled as if every line were being edited: what is drawn is the
/// source itself, so offsets need no mapping. Ranges are absolute.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SourceStyle {
    /// Inline style flags (`MARKER` for markup, drawn dim).
    pub spans: Vec<(Range<usize>, u8)>,
    /// Lines (newline excluded) with a whole-line look.
    pub lines: Vec<(Range<usize>, LineClass)>,
    /// Each fenced code block, first line start to last line end.
    pub blocks: Vec<Range<usize>>,
}

impl SourceStyle {
    /// The class of the line containing byte `ix`, if it has one.
    pub fn class_at(&self, ix: usize) -> Option<LineClass> {
        self.lines.iter().find(|(r, _)| r.start <= ix && ix < r.end).map(|(_, c)| *c)
    }

    /// The inline flags covering `r`.
    pub fn flags_for(&self, r: &Range<usize>) -> u8 {
        self.spans.iter().filter(|(s, _)| s.start <= r.start && r.end <= s.end).fold(0, |a, (_, f)| a | f)
    }
}

pub fn style_source(text: &str) -> SourceStyle {
    fn plain(_: &str, _: &str, _: bool) -> (String, String) {
        (String::new(), String::new())
    }
    let lines = line_ranges(text);
    let mut out = SourceStyle::default();
    for seg in segments(text, &lines) {
        match seg.kind {
            SegKind::Fence { closed, .. } => {
                let first = seg.lines.start;
                let last = seg.lines.end - 1;
                out.blocks.push(lines[first].start..lines[last].end);
                for i in seg.lines.clone() {
                    let r = lines[i].clone();
                    out.lines.push((r.clone(), LineClass::Code));
                    let fence = i == first || (closed && i == last);
                    if fence && !r.is_empty() {
                        out.spans.push((r, MARKER));
                    }
                }
            }
            // SVG and image lines stay text in a message: style them as lines.
            _ => {
                for i in seg.lines.clone() {
                    let r = lines[i].clone();
                    let prev_blank = i == 0 || text[lines[i - 1].clone()].trim().is_empty();
                    let s = style_line(&text[r.clone()], true, prev_blank, &plain);
                    let class = match s.kind {
                        LineKind::Heading(_) => Some(LineClass::Heading),
                        LineKind::Quote => Some(LineClass::Quote),
                        LineKind::Task(true) => Some(LineClass::Done),
                        _ => None,
                    };
                    if let Some(c) = class {
                        out.lines.push((r.clone(), c));
                    }
                    out.spans.extend(s.spans.into_iter().map(|(d, f)| (r.start + d.start..r.start + d.end, f)));
                }
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Editing helpers
// ---------------------------------------------------------------------------

/// What Enter should do at the end of `line`'s content: `Some(prefix)` to
/// continue the list/quote with `prefix`, or `Some("")` with `end_list` when the
/// item is empty (Enter there ends the list instead).
pub fn continuation(line: &str) -> Option<(String, bool)> {
    let (kind, content_start) = line_prefix(line, false);
    let sp = leading_spaces(line);
    let indent = &line[..sp];
    let empty = line[content_start.min(line.len())..].trim().is_empty();
    let prefix = match kind {
        LineKind::Bullet => {
            let m = &line[sp..sp + 1];
            format!("{indent}{m} ")
        }
        LineKind::Task(_) => {
            let rest = &line[sp..];
            let (ml, ordered) = list_marker(rest)?;
            let m = if ordered { next_number(&rest[..ml]) } else { rest[..ml].to_string() };
            format!("{indent}{m} [ ] ")
        }
        LineKind::Ordered => {
            let rest = &line[sp..];
            let (ml, _) = list_marker(rest)?;
            format!("{indent}{} ", next_number(&rest[..ml]))
        }
        LineKind::Quote => "> ".to_string(),
        _ => return None,
    };
    Some((prefix, empty))
}

fn next_number(marker: &str) -> String {
    let delim = &marker[marker.len() - 1..];
    let n: u64 = marker[..marker.len() - 1].parse().unwrap_or(0);
    format!("{}{delim}", n + 1)
}

/// The byte offset of the `x`/space inside a task's `[ ]`, if `line` is a task.
pub fn task_mark(line: &str) -> Option<(usize, bool)> {
    let (kind, content_start) = line_prefix(line, false);
    let LineKind::Task(checked) = kind else { return None };
    let open = line[..content_start].rfind('[')?;
    Some((open + 1, checked))
}

/// Ctrl+Enter: plain text → task, list item → task, task → toggled.
/// Returns the line-local range to replace and its replacement.
pub fn cycle_task(line: &str) -> (Range<usize>, String) {
    if let Some((at, checked)) = task_mark(line) {
        return (at..at + 1, if checked { " " } else { "x" }.to_string());
    }
    let (kind, content_start) = line_prefix(line, false);
    let sp = leading_spaces(line);
    match kind {
        LineKind::Bullet | LineKind::Ordered => (content_start..content_start, "[ ] ".to_string()),
        _ => (sp..sp, "- [ ] ".to_string()),
    }
}

/// Ctrl+0…6: make `line` a heading of `level` (0 = plain paragraph).
pub fn set_heading(line: &str, level: u8) -> (Range<usize>, String) {
    let (kind, content_start) = line_prefix(line, false);
    let marker = match kind {
        LineKind::Heading(_) => 0..content_start,
        _ => 0..0,
    };
    let new = if level == 0 { String::new() } else { format!("{} ", "#".repeat(level as usize)) };
    (marker, new)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(_: &str, _: &str, _: bool) -> (String, String) {
        (String::new(), String::new())
    }

    fn render(src: &str, active: bool) -> StyledLine {
        style_line(src, active, true, &plain)
    }

    #[test]
    fn lines_and_line_of() {
        let t = "a\nbc\n\nd";
        let l = line_ranges(t);
        assert_eq!(l, vec![0..1, 2..4, 5..5, 6..7]);
        assert_eq!(line_of(&l, 0), 0);
        assert_eq!(line_of(&l, 1), 0);
        assert_eq!(line_of(&l, 3), 1);
        assert_eq!(line_of(&l, 5), 2);
        assert_eq!(line_of(&l, 7), 3);
    }

    #[test]
    fn segments_group_fences_svg_and_images() {
        let t = "# Title\n```rust\nfn main() {}\n```\n<svg width=\"2\">\n</svg>\n![cat](./cat.png)\n```visual\n{";
        let l = line_ranges(t);
        let s = segments(t, &l);
        assert_eq!(s[0], Segment { lines: 0..1, kind: SegKind::Line });
        assert_eq!(s[1], Segment { lines: 1..4, kind: SegKind::Fence { lang: "rust".into(), closed: true } });
        assert_eq!(s[2], Segment { lines: 4..6, kind: SegKind::Svg });
        assert_eq!(s[3], Segment { lines: 6..7, kind: SegKind::Image { alt: "cat".into(), src: "./cat.png".into() } });
        assert_eq!(s[4], Segment { lines: 7..9, kind: SegKind::Fence { lang: "visual".into(), closed: false } });
    }

    #[test]
    fn prefixes() {
        assert_eq!(line_prefix("## Hi", false), (LineKind::Heading(2), 3));
        assert_eq!(line_prefix("#nope", false), (LineKind::Para, 0));
        assert_eq!(line_prefix("  - item", false), (LineKind::Bullet, 4));
        assert_eq!(line_prefix("- [x] done", false), (LineKind::Task(true), 6));
        assert_eq!(line_prefix("3. three", false), (LineKind::Ordered, 3));
        assert_eq!(line_prefix("> quote", false), (LineKind::Quote, 2));
        assert_eq!(line_prefix("---", true), (LineKind::Rule, 3));
        assert_eq!(line_prefix("---", false).0, LineKind::Para);
        assert_eq!(line_prefix("| a | b |", false).0, LineKind::Table);
        assert_eq!(line_prefix("-", false), (LineKind::Bullet, 1));
        assert_eq!(line_prefix("-x", false).0, LineKind::Para);
    }

    #[test]
    fn inactive_lines_hide_markup_and_map_back() {
        let s = render("Some **bold** and `code`", false);
        assert_eq!(s.display, "Some bold and code");
        assert_eq!(s.spans, vec![(5..9, BOLD), (14..18, CODE)]);
        // Clicking just before "bold" lands after the opening `**`.
        assert_eq!(s.map.to_src(5), 7);
        // ...and just after it, after the closing `**`.
        assert_eq!(s.map.to_src(9), 13);
        assert_eq!(s.map.to_src(16), 21);
        assert_eq!(s.map.to_disp(7), 5);
        assert_eq!(s.map.to_disp(0), 0);
    }

    #[test]
    fn active_lines_are_their_source() {
        let src = "## A [link](https://x.y) *it*";
        let s = render(src, true);
        assert_eq!(s.display, src);
        for i in 0..=src.len() {
            assert_eq!(s.map.to_src(i), i);
            assert_eq!(s.map.to_disp(i), i);
        }
        assert!(s.spans.iter().any(|(r, f)| *f & MARKER != 0 && &src[r.clone()] == "## "));
    }

    #[test]
    fn headings_lists_tasks_and_links() {
        let h = render("# Plan", false);
        assert_eq!((h.kind, h.display.as_str()), (LineKind::Heading(1), "Plan"));

        let b = render("  - item", false);
        assert_eq!(b.display, "  •\u{2002}item");
        assert_eq!(b.map.to_src(b.display.len()), 8);

        let t = render("- [ ] ship it", false);
        assert_eq!(t.kind, LineKind::Task(false));
        assert_eq!(t.checkbox, Some(0..3));
        assert!(t.display.ends_with("ship it"));

        let deco = |_label: &str, target: &str, _: bool| {
            if target.contains('{') { ("✦ ".to_string(), " ▾".to_string()) } else { (String::new(), String::new()) }
        };
        let l = style_line("Try [Tune](Set {a|*b} to {@range(0,100)}%.) now", false, true, &deco);
        assert_eq!(l.display, "Try ✦ Tune ▾ now");
        assert_eq!(l.links.len(), 1);
        assert_eq!(l.links[0].target, "Set {a|*b} to {@range(0,100)}%.");
        assert_eq!(&l.display[l.links[0].disp.clone()], "✦ Tune ▾");

        let u = render("see https://example.com/a.", false);
        assert_eq!(u.links[0].target, "https://example.com/a");
    }

    #[test]
    fn emphasis_rules() {
        assert_eq!(render("snake_case_name", false).display, "snake_case_name");
        assert_eq!(render("a * b * c", false).display, "a * b * c");
        assert_eq!(render("_it_ and ***both***", false).display, "it and both");
        assert_eq!(render(r"\*literal\*", false).display, "*literal*");
        assert_eq!(render("~~gone~~", false).spans, vec![(0..4, STRIKE)]);
        assert_eq!(render("**`code` inside**", false).display, "code inside");
    }

    #[test]
    fn rule_and_table() {
        let r = render("---", false);
        assert_eq!((r.kind, r.display.as_str()), (LineKind::Rule, ""));
        let t = render("| a | b |", false);
        assert_eq!(t.display, "| a | b |");
        assert_eq!(t.spans.iter().filter(|(_, f)| *f == MARKER).count(), 3);
    }

    #[test]
    fn source_style_shows_markup_dimmed() {
        let t = "# Plan\nSome **bold**, *it*, `code`, ~~x~~ and [link](https://a.b)\n- item\n> quote\n- [x] done\n```rust\nfn a() {}\n```\nafter";
        let s = style_source(t);
        let span = |needle: &str| {
            let at = t.find(needle).unwrap();
            s.flags_for(&(at..at + needle.len()))
        };
        assert_eq!(span("# "), MARKER);
        assert_eq!(span("bold"), BOLD);
        assert_eq!(span("**"), MARKER);
        assert_eq!(span("it"), ITALIC);
        assert_eq!(span("code"), CODE);
        assert_eq!(span("~~"), MARKER);
        assert_eq!(span("link"), LINK);
        assert_eq!(span("](https://a.b)"), MARKER);
        assert_eq!(span("- "), MARKER);
        assert_eq!(s.class_at(0), Some(LineClass::Heading));
        assert_eq!(s.class_at(t.find("> quote").unwrap()), Some(LineClass::Quote));
        assert_eq!(s.class_at(t.find("- [x]").unwrap()), Some(LineClass::Done));
        // The fence: dim delimiters, plain body, one block.
        let open = t.find("```rust").unwrap();
        assert_eq!(span("```rust"), MARKER);
        assert_eq!(span("fn a() {}"), 0);
        assert_eq!(s.class_at(t.find("fn a").unwrap()), Some(LineClass::Code));
        assert_eq!(s.blocks, vec![open..t.find("\nafter").unwrap()]);
        assert_eq!(s.class_at(t.len()), None);
        // Inline markup inside the fence is not styled.
        assert!(style_source("```\n**no**\n").spans.iter().all(|(_, f)| *f == MARKER));
    }

    #[test]
    fn editing_helpers() {
        assert_eq!(continuation("- a"), Some(("- ".into(), false)));
        assert_eq!(continuation("  * "), Some(("  * ".into(), true)));
        assert_eq!(continuation("9. x"), Some(("10. ".into(), false)));
        assert_eq!(continuation("- [x] done"), Some(("- [ ] ".into(), false)));
        assert_eq!(continuation("> q"), Some(("> ".into(), false)));
        assert_eq!(continuation("plain"), None);

        assert_eq!(cycle_task("todo"), (0..0, "- [ ] ".into()));
        assert_eq!(cycle_task("- todo"), (2..2, "[ ] ".into()));
        assert_eq!(cycle_task("- [ ] todo"), (3..4, "x".into()));
        assert_eq!(cycle_task("- [x] todo"), (3..4, " ".into()));

        assert_eq!(set_heading("## Hi", 1), (0..3, "# ".into()));
        assert_eq!(set_heading("Hi", 2), (0..0, "## ".into()));
        assert_eq!(set_heading("### Hi", 0), (0..4, String::new()));
    }
}
