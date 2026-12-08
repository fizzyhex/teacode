//! What a notification says: the Rust mirror of the shared content builder
//! (`packages/protocol/src/notification-content.ts`), so Windows toasts and
//! the phone's push notifications read alike. The desktop gets the daemon's
//! events directly, so it builds the same words itself. Pure code, no I/O.
//!
//! - Title: the agent's nickname or name, with its role in parentheses
//!   ("Atlas (Research)") or else the session title ("Atlas · Market analysis").
//! - Body: the first meaningful sentence or two of the final reply, as plain
//!   text, at most 140 characters, cut at a word boundary with "…". A question
//!   reads "Asked: … (A / B)"; a failure "Turn failed: …".
//! - Files: up to three lines of a light type mark plus the base name, then
//!   "+N more".
//!
//! Keep the rules in step with the TypeScript; the tests below share its cases.

/// What happened, in the order that wins when several arrive at once.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum NotifyKind {
    /// The agent finished its turn and handed back to the user.
    Handoff,
    /// A turn failed.
    Failure,
    /// The agent asked the user something (`tc ask`) and is waiting.
    Question,
}

pub const BODY_MAX: usize = 140;
pub const TITLE_MAX: usize = 60;
pub const FILE_LINES_MAX: usize = 3;
const AGENT_MAX: usize = 28;
const SESSION_TITLE_MAX: usize = 32;
const OPTION_MAX: usize = 24;
const OPTIONS_TOTAL_MAX: usize = 60;

/// Everything the builder reads.
#[derive(Debug, Clone, Default)]
pub struct ContentInput<'a> {
    /// What clients show for the model, e.g. "Claude Code".
    pub agent: &'a str,
    /// The owner's name for it; shown instead of `agent`.
    pub nickname: Option<&'a str>,
    /// The model's role (`researcher`); `default` or none shows nothing.
    pub role: Option<&'a str>,
    pub session_title: &'a str,
    /// The linked device a peer session lives on (Windows shows it as attribution).
    pub device: Option<&'a str>,
    /// handoff: the final reply (markdown); question: the question; failure: the error.
    pub text: &'a str,
    /// A question's options (listed when short).
    pub options: &'a [String],
    /// Files the turn produced or linked, in order (a trailing `/` marks a folder).
    pub files: &'a [String],
}

/// The rendered content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotifyContent {
    pub kind: NotifyKind,
    pub title: String,
    pub body: String,
    /// "📄 report.pdf", "‹› auth.ts", …, then "+N more".
    pub file_lines: Vec<String>,
    /// "on <device>" for a peer session.
    pub context: Option<String>,
}

/// The notification for a handoff, question or failure.
pub fn build(kind: NotifyKind, input: &ContentInput) -> NotifyContent {
    NotifyContent {
        kind,
        title: title(input),
        body: body(kind, input),
        file_lines: if kind == NotifyKind::Failure { Vec::new() } else { file_lines(input.files) },
        context: input.device.map(str::trim).filter(|d| !d.is_empty()).map(|d| format!("on {d}")),
    }
}

/// "Research" for `researcher`; nothing for `default`. Unknown roles show as given.
pub fn role_label(role: Option<&str>) -> String {
    let r = role.unwrap_or("").trim();
    match r {
        "" | "default" => String::new(),
        "researcher" => "Research".into(),
        "licensing" => "Licensing".into(),
        _ => {
            let mut c = r.chars();
            c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
        }
    }
}

fn title(input: &ContentInput) -> String {
    let name = input.nickname.map(str::trim).filter(|n| !n.is_empty()).unwrap_or(input.agent.trim());
    let who = clip(name, AGENT_MAX);
    let role = role_label(input.role);
    let session = clip(input.session_title.trim(), SESSION_TITLE_MAX);
    if !who.is_empty() && !role.is_empty() {
        return clip(&format!("{who} ({role})"), TITLE_MAX);
    }
    if !who.is_empty() && !session.is_empty() && session.to_lowercase() != who.to_lowercase() {
        return clip(&format!("{who} · {session}"), TITLE_MAX);
    }
    let one = if !who.is_empty() { who } else if !session.is_empty() { session } else { "teacode".into() };
    clip(&one, TITLE_MAX)
}

fn options_text(options: &[String]) -> String {
    let opts: Vec<String> = options.iter().map(|o| collapse(o)).filter(|o| !o.is_empty()).collect();
    if opts.len() < 2 || opts.len() > 4 || opts.iter().any(|o| o.chars().count() > OPTION_MAX) {
        return String::new();
    }
    let joined = opts.join(" / ");
    if joined.chars().count() <= OPTIONS_TOTAL_MAX {
        joined
    } else {
        String::new()
    }
}

fn body(kind: NotifyKind, input: &ContentInput) -> String {
    match kind {
        NotifyKind::Handoff => {
            let lead = lead_sentences(input.text, BODY_MAX);
            if lead.is_empty() {
                "Finished. Your turn.".into()
            } else {
                lead
            }
        }
        NotifyKind::Question => {
            let q = plain_text(input.text);
            if q.is_empty() {
                return "Has a question for you.".into();
            }
            let opts = options_text(input.options);
            let suffix = if opts.is_empty() { String::new() } else { format!(" ({opts})") };
            let asked = "Asked: ".chars().count();
            let room = BODY_MAX as isize - asked as isize - suffix.chars().count() as isize;
            // Long questions keep their words; the options go first.
            if room < 40 {
                format!("Asked: {}", clip(&q, BODY_MAX - asked))
            } else {
                format!("Asked: {}{suffix}", clip(&q, room as usize))
            }
        }
        NotifyKind::Failure => {
            let first = input.text.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
            let reason = plain_text(first);
            let reason = strip_prefix_ci(&reason, "turn failed:").trim().to_string();
            if reason.is_empty() {
                "Turn failed.".into()
            } else {
                format!("Turn failed: {}", clip(&reason, BODY_MAX - "Turn failed: ".chars().count()))
            }
        }
    }
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> &'a str {
    if s.len() >= prefix.len() && s.is_char_boundary(prefix.len()) && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
        &s[prefix.len()..]
    } else {
        s
    }
}

fn collapse(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---- Text -----------------------------------------------------------------------

struct Block {
    text: String,
    heading: bool,
}

/// Markdown as paragraphs of plain text: no fences, tables, rules, link targets,
/// emphasis or markers; each list item and heading is its own block.
fn plain_blocks(md: &str) -> Vec<Block> {
    let mut blocks: Vec<Block> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    fn flush(current: &mut Vec<String>, blocks: &mut Vec<Block>) {
        if !current.is_empty() {
            blocks.push(Block { text: current.join(" "), heading: false });
            current.clear();
        }
    }
    let mut fence: Option<(char, usize)> = None;
    for line in md.replace("\r\n", "\n").split('\n') {
        let indent = line.len() - line.trim_start_matches(' ').len();
        let opener = (indent <= 3)
            .then(|| {
                let t = &line[indent..];
                let c = t.chars().next()?;
                if c != '`' && c != '~' {
                    return None;
                }
                let n = t.chars().take_while(|&x| x == c).count();
                (n >= 3).then_some((c, n, t[n..].trim().is_empty()))
            })
            .flatten();
        if let Some((fc, fl)) = fence {
            if let Some((c, n, bare)) = opener {
                if c == fc && n >= fl && bare {
                    fence = None;
                }
            }
            continue;
        }
        if let Some((c, n, _)) = opener {
            flush(&mut current, &mut blocks);
            fence = Some((c, n));
            continue;
        }
        let t = line.trim();
        let table = t.len() >= 2 && t.starts_with('|') && t.ends_with('|');
        let rule = {
            let s: String = t.chars().filter(|c| !c.is_whitespace()).collect();
            s.len() >= 3 && s.chars().all(|c| c == s.chars().next().unwrap()) && matches!(s.chars().next(), Some('-' | '*' | '_'))
        };
        let html_only = t.starts_with('<') && t.ends_with('>') && t[1..].chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '/') && !t[1..t.len() - 1].contains('>');
        if t.is_empty() || table || rule || html_only {
            flush(&mut current, &mut blocks);
            continue;
        }
        if indent <= 3 {
            let hashes = t.chars().take_while(|&c| c == '#').count();
            if (1..=6).contains(&hashes) && t[hashes..].starts_with(char::is_whitespace) {
                flush(&mut current, &mut blocks);
                let h = t[hashes..].trim();
                let h = h.trim_end_matches('#').trim_end();
                blocks.push(Block { text: h.to_string(), heading: true });
                continue;
            }
        }
        if let Some(item) = list_item(t) {
            flush(&mut current, &mut blocks);
            current.push(item.to_string());
            flush(&mut current, &mut blocks);
            continue;
        }
        current.push(t.trim_start_matches('>').trim_start().to_string());
    }
    flush(&mut current, &mut blocks);
    blocks
        .into_iter()
        .map(|b| Block { text: inline_plain(&b.text), heading: b.heading })
        .filter(|b| !b.text.is_empty())
        .collect()
}

/// The text of a list item (`- x`, `* x`, `1. x`, `2) x`, with `[ ]` / `[x]`), or `None`.
fn list_item(t: &str) -> Option<&str> {
    let rest = if let Some(r) = t.strip_prefix(['-', '*', '+']) {
        r
    } else {
        let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        t[digits..].strip_prefix(['.', ')'])?
    };
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = rest.trim_start();
    for box_ in ["[ ]", "[x]", "[X]"] {
        if let Some(r) = rest.strip_prefix(box_) {
            if r.starts_with(char::is_whitespace) {
                return Some(r.trim_start());
            }
        }
    }
    Some(rest)
}

/// Blocks as one line; each but the last ends like a sentence, so "first sentence" stops there.
fn join_blocks(blocks: &[&Block]) -> String {
    let n = blocks.len();
    let parts: Vec<String> = blocks
        .iter()
        .enumerate()
        .map(|(i, b)| {
            if i + 1 < n && !b.text.ends_with(['.', '!', '?', ':', '…']) {
                format!("{}.", b.text)
            } else {
                b.text.clone()
            }
        })
        .collect();
    collapse(&parts.join(" "))
}

/// Markdown as one line of plain text.
pub fn plain_text(md: &str) -> String {
    let blocks = plain_blocks(md);
    join_blocks(&blocks.iter().collect::<Vec<_>>())
}

/// Inline markdown to text: images and links keep their text, `<file:…>` its
/// base name, HTML tags go, code ticks and emphasis marks go.
fn inline_plain(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let img = c == '!' && chars.get(i + 1) == Some(&'[');
        if c == '[' || img {
            let at = if img { i + 1 } else { i };
            if let Some((text, end)) = link_at(&chars, at) {
                out.push_str(&text);
                i = end;
                continue;
            }
        }
        if c == '<' {
            if let Some(close) = chars[i + 1..].iter().position(|&ch| ch == '>') {
                let inner: String = chars[i + 1..i + 1 + close].iter().collect();
                let lower = inner.to_ascii_lowercase();
                if (lower.starts_with("http:") || lower.starts_with("https:") || lower.starts_with("file:")) && !inner.contains(char::is_whitespace) {
                    out.push_str(base_name(&inner));
                    i += close + 2;
                    continue;
                }
                let tag = inner.trim_start_matches('/');
                if tag.chars().next().is_some_and(|ch| ch.is_ascii_alphabetic()) {
                    i += close + 2;
                    continue;
                }
            }
        }
        if c == '`' {
            i += 1;
            continue;
        }
        if c == '*' || c == '~' {
            // Emphasis and strikethrough marks; a lone `*` between spaces stays.
            let prev_space = i == 0 || chars[i - 1].is_whitespace();
            let next_space = chars.get(i + 1).is_none_or(|n| n.is_whitespace());
            if !(prev_space && next_space) {
                i += 1;
                continue;
            }
        }
        if c == '_' {
            let prev = if i == 0 { None } else { chars.get(i - 1) };
            let next = chars.get(i + 1);
            let inner_word = prev.is_some_and(|p| p.is_alphanumeric()) && next.is_some_and(|n| n.is_alphanumeric());
            if !inner_word {
                i += 1;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    collapse(&out)
}

/// A `[text](target)` link starting at `chars[start] == '['`: its text and the index after it.
fn link_at(chars: &[char], start: usize) -> Option<(String, usize)> {
    let close = find_close(chars, start)?;
    if chars.get(close + 1) != Some(&'(') {
        return None;
    }
    let end = chars[close + 2..].iter().position(|&ch| ch == ')')? + close + 2;
    Some((chars[start + 1..close].iter().collect(), end + 1))
}

/// At most `max` characters, cut at a word boundary with "…".
pub fn clip(text: &str, max: usize) -> String {
    let t = collapse(text);
    let chars: Vec<char> = t.chars().collect();
    if chars.len() <= max {
        return t;
    }
    let head: String = chars[..max - 1].iter().collect();
    // The head already ends on a whole word when the next character is a space.
    let space = if chars[max - 1] == ' ' { Some(head.len()) } else { head.rfind(' ') };
    let cut = match space {
        Some(at) if head[..at].chars().count() >= max / 2 => &head[..at],
        _ => head.as_str(),
    };
    format!("{}…", cut.trim_end_matches(|c: char| c.is_whitespace() || ",;:.-–—".contains(c)))
}

/// The first meaningful sentence or two of a reply, as plain text, at most `max` characters.
pub fn lead_sentences(md: &str, max: usize) -> String {
    let blocks = plain_blocks(md);
    // Headings label a reply; the first sentences after them say what happened.
    let prose: Vec<&Block> = blocks.iter().filter(|b| !b.heading).collect();
    let text = if prose.is_empty() { join_blocks(&blocks.iter().collect::<Vec<_>>()) } else { join_blocks(&prose) };
    if text.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    let mut count = 0;
    for s in split_sentences(&text) {
        let next = if out.is_empty() { s.clone() } else { format!("{out} {s}") };
        if count >= 1 && (next.chars().count() > max || count >= 2) {
            break;
        }
        out = next;
        count += 1;
        // One sentence is enough when it's already a full line's worth.
        if out.chars().count() as f64 >= max as f64 * 0.6 {
            break;
        }
        // "…the following files:" introduces a list the file lines already show.
        if out.ends_with(':') && out.chars().count() >= 24 {
            break;
        }
    }
    clip(&out, max)
}

/// Splits after `. ! ? … :` followed by whitespace ("auth.ts" and "3.5" stay whole).
fn split_sentences(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < chars.len() {
        if matches!(chars[i], '.' | '!' | '?' | '…' | ':') && chars.get(i + 1).is_some_and(|c| c.is_whitespace()) {
            let s: String = chars[start..=i].iter().collect();
            if !s.trim().is_empty() {
                out.push(s.trim().to_string());
            }
            i += 1;
            while i < chars.len() && chars[i].is_whitespace() {
                i += 1;
            }
            start = i;
            continue;
        }
        i += 1;
    }
    let rest: String = chars[start.min(chars.len())..].iter().collect();
    if !rest.trim().is_empty() {
        out.push(rest.trim().to_string());
    }
    out
}

// ---- Files ----------------------------------------------------------------------

/// The light type mark for a file: an emoji, "‹›" for code, or nothing.
pub fn file_mark(path: &str) -> Option<&'static str> {
    let p = path.trim().replace('\\', "/");
    if p.ends_with('/') {
        return Some("📁");
    }
    let name = base_name(&p).to_lowercase();
    if matches!(name.as_str(), "dockerfile" | "makefile" | "justfile" | "rakefile" | "gemfile" | "cmakelists.txt") {
        return Some("‹›");
    }
    let dot = name.rfind('.')?;
    if dot == 0 || dot == name.len() - 1 {
        return None;
    }
    Some(match &name[dot + 1..] {
        "pdf" | "doc" | "docx" | "odt" | "rtf" | "txt" | "md" | "markdown" | "mdx" | "rst" | "pages" | "epub" | "ppt" | "pptx"
        | "key" => "📄",
        "xlsx" | "xls" | "xlsm" | "ods" | "numbers" | "csv" | "tsv" | "json" | "jsonl" | "ndjson" | "parquet" | "sqlite" | "db" => "📊",
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "avif" | "heic" | "tif" | "tiff" => "🖼️",
        "mp4" | "mov" | "webm" | "mkv" | "avi" | "m4v" | "wmv" => "🎞️",
        "mp3" | "wav" | "ogg" | "oga" | "flac" | "m4a" | "aac" | "opus" | "wma" => "🎵",
        "zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar" | "zst" => "🗜️",
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" | "rs" | "py" | "go" | "java" | "kt" | "kts" | "swift" | "c"
        | "h" | "cc" | "cpp" | "hpp" | "cs" | "fs" | "rb" | "php" | "lua" | "luau" | "sh" | "bash" | "zsh" | "ps1" | "psm1"
        | "bat" | "cmd" | "sql" | "html" | "htm" | "css" | "scss" | "sass" | "less" | "vue" | "svelte" | "astro" | "dart"
        | "scala" | "zig" | "nim" | "ex" | "exs" | "erl" | "hs" | "ml" | "clj" | "r" | "jl" | "toml" | "yaml" | "yml" | "xml"
        | "ini" | "gradle" | "cmake" | "mk" | "dockerfile" | "wgsl" | "glsl" | "hlsl" | "shader" | "gd" | "proto"
        | "graphql" | "gql" => "‹›",
        _ => return None,
    })
}

/// The last part of a path, without a trailing slash.
pub fn base_name(path: &str) -> &str {
    let t = path.trim_end_matches(['/', '\\']);
    t.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(t)
}

/// "📄 report.pdf", "‹› auth.ts", "notes" (no mark when the type is unclear).
pub fn file_line(path: &str) -> String {
    let p = path.trim().replace('\\', "/");
    let name = base_name(&p);
    let name = if name.is_empty() { path.trim() } else { name };
    match file_mark(&p) {
        Some(mark) => format!("{mark} {name}"),
        None => name.to_string(),
    }
}

/// Up to three lines, then "+N more"; the same path twice counts once.
pub fn file_lines(files: &[String]) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    let mut unique: Vec<&String> = Vec::new();
    for f in files {
        let path = f.trim();
        if path.is_empty() {
            continue;
        }
        let key = path.replace('\\', "/").trim_end_matches('/').to_lowercase();
        if keys.contains(&key) {
            continue;
        }
        keys.push(key);
        unique.push(f);
    }
    let mut lines: Vec<String> = unique.iter().take(FILE_LINES_MAX).map(|f| file_line(f)).collect();
    if unique.len() > FILE_LINES_MAX {
        lines.push(format!("+{} more", unique.len() - FILE_LINES_MAX));
    }
    lines
}

/// The local files a reply links (`[x](file:///…)`, `![x](./a.png)`, `<file:…>`)
/// or names as path chips (`` `src/auth.ts` ``), in order, once each.
pub fn reply_files(md: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in linked_files(md).into_iter().chain(code_span_files(md)) {
        if !out.iter().any(|o| o.eq_ignore_ascii_case(&p)) {
            out.push(p);
        }
    }
    out
}

/// Paths named in inline code spans outside fences (the desktop's path chips).
fn code_span_files(md: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_fence = false;
    for line in md.lines() {
        let t = line.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let mut rest = line;
        while let Some(open) = rest.find('`') {
            let after = &rest[open + 1..];
            let Some(close) = after.find('`') else { break };
            let code = &after[..close];
            if let Some(target) = crate::markdown::code_span_path(code) {
                if let Some(p) = file_link_path(&strip_line_suffix(&target)) {
                    out.push(p);
                }
            }
            rest = &after[close + 1..];
        }
    }
    out
}

/// Drops a `:12` / `:12-40` line suffix from a `file:` target.
fn strip_line_suffix(target: &str) -> String {
    if let Some((head, tail)) = target.rsplit_once(':') {
        if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit() || c == '-') && head.len() > "file:".len() {
            return head.to_string();
        }
    }
    target.to_string()
}

/// Local files a reply links to (`[name](file:///…)`, `[x](./out.png)`,
/// `<file:…>`, bare `file://` URLs), in order, as normalised paths.
pub fn linked_files(md: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |p: Option<String>| {
        if let Some(p) = p {
            if !out.contains(&p) {
                out.push(p);
            }
        }
    };
    let mut in_fence = false;
    for line in md.lines() {
        if line.trim_start().starts_with("```") || line.trim_start().starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            match chars[i] {
                '[' => {
                    if let Some(close) = find_close(&chars, i) {
                        if chars.get(close + 1) == Some(&'(') {
                            if let Some(end) = chars[close + 2..].iter().position(|&c| c == ')') {
                                let target: String = chars[close + 2..close + 2 + end].iter().collect();
                                // `[x](path "title")`
                                let target = target.split(" \"").next().unwrap_or("").to_string();
                                push(file_link_path(&target));
                                i = close + 3 + end;
                                continue;
                            }
                        }
                    }
                }
                '<' => {
                    if let Some(end) = chars[i + 1..].iter().position(|&c| c == '>') {
                        let inner: String = chars[i + 1..i + 1 + end].iter().collect();
                        if inner.to_ascii_lowercase().starts_with("file:") {
                            push(file_link_path(&inner));
                            i += end + 2;
                            continue;
                        }
                    }
                }
                'f' | 'F' => {
                    let rest: String = chars[i..].iter().take(7).collect();
                    if rest.eq_ignore_ascii_case("file://") && (i == 0 || chars[i - 1].is_whitespace() || chars[i - 1] == '(') {
                        let end = chars[i..].iter().position(|c| c.is_whitespace() || *c == ')').map_or(chars.len(), |e| i + e);
                        let url: String = chars[i..end].iter().collect();
                        // A bare URL ends a sentence: its full stop isn't part of it.
                        push(file_link_path(url.trim_end_matches(['.', ',', ';', ':', '!', '?'])));
                        i = end;
                        continue;
                    }
                }
                _ => {}
            }
            i += 1;
        }
    }
    out
}

fn find_close(chars: &[char], start: usize) -> Option<usize> {
    let mut depth = 0;
    for (j, &c) in chars.iter().enumerate().skip(start) {
        match c {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    return Some(j);
                }
            }
            _ => {}
        }
    }
    None
}

/// The local path a link target names (forward slashes, `file://` and any
/// fragment dropped, percent escapes decoded), or `None` for web links, other
/// schemes, anchors and network shares. Mirrors the protocol's `fileLinkPath`;
/// a plain target must look like a path (a slash or a file extension).
pub fn file_link_path(raw: &str) -> Option<String> {
    let mut t = raw.trim();
    if t.starts_with('<') && t.ends_with('>') && t.len() >= 2 {
        t = t[1..t.len() - 1].trim();
    }
    if t.is_empty() || t.starts_with('#') {
        return None;
    }
    let is_file = t.len() >= 5 && t[..5].eq_ignore_ascii_case("file:");
    let mut path = if is_file {
        let rest = &t[5..];
        let rest = rest.strip_prefix("//localhost").or_else(|| rest.strip_prefix("//")).unwrap_or(rest);
        let rest = rest.split(['?', '#']).next().unwrap_or("");
        let decoded = percent_decode(rest);
        let b = decoded.as_bytes();
        if b.len() > 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' {
            decoded[1..].to_string()
        } else {
            decoded
        }
    } else {
        let b = t.as_bytes();
        let drive = b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'/' | b'\\');
        let scheme = t.find(':').is_some_and(|c| c > 0 && t[..c].chars().all(|ch| ch.is_ascii_alphanumeric() || "+.-".contains(ch)));
        if (scheme && !drive) || t.starts_with("www.") {
            return None;
        }
        let no_frag = t.split('#').next().unwrap_or("");
        let decoded = percent_decode(no_frag);
        let looks_like_path = decoded.contains('/') || decoded.contains('\\') || base_name(&decoded).contains('.');
        if !looks_like_path {
            return None;
        }
        decoded
    };
    path = path.replace('\\', "/");
    if path.is_empty() || path.starts_with("//") || path.starts_with("/??/") || path.contains(['\0', '\r', '\n']) {
        return None;
    }
    Some(path)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

#[cfg(test)]
mod tests {
    //! Cases shared with packages/protocol/src/notification-content.test.ts.
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    fn handoff(input: ContentInput) -> NotifyContent {
        build(NotifyKind::Handoff, &input)
    }

    #[test]
    fn file_types_and_lines() {
        for (path, line) in [
            ("report.pdf", "📄 report.pdf"),
            ("notes/README.md", "📄 README.md"),
            ("C:\\work\\letter.docx", "📄 letter.docx"),
            ("findings.xlsx", "📊 findings.xlsx"),
            ("out/data.CSV", "📊 data.CSV"),
            ("results.json", "📊 results.json"),
            ("shot.PNG", "🖼️ shot.PNG"),
            ("logo.svg", "🖼️ logo.svg"),
            ("demo.mp4", "🎞️ demo.mp4"),
            ("voice.m4a", "🎵 voice.m4a"),
            ("release.tar.gz", "🗜️ release.tar.gz"),
            ("build.zip", "🗜️ build.zip"),
            ("src/auth.ts", "‹› auth.ts"),
            ("crates/app/src/main.rs", "‹› main.rs"),
            ("scripts/run.py", "‹› run.py"),
            ("Dockerfile", "‹› Dockerfile"),
            ("packages/pwa/", "📁 pwa"),
            ("LICENSE", "LICENSE"),
            ("blob.xyz", "blob.xyz"),
            (".env", ".env"),
        ] {
            assert_eq!(file_line(path), line, "{path}");
        }
    }

    #[test]
    fn file_lines_cap_and_dedupe() {
        assert_eq!(file_lines(&s(&["a.pdf", "b.xlsx"])), s(&["📄 a.pdf", "📊 b.xlsx"]));
        assert_eq!(
            file_lines(&s(&["a.pdf", "b.xlsx", "c.png", "d.ts", "e.zip"])),
            s(&["📄 a.pdf", "📊 b.xlsx", "🖼️ c.png", "+2 more"])
        );
        assert_eq!(file_lines(&s(&["src/a.ts", "src\\a.ts", "SRC/A.ts", " ", "b.md"])), s(&["‹› a.ts", "📄 b.md"]));
        assert!(file_lines(&[]).is_empty());
        assert_eq!(file_lines(&s(&["a", "b", "c", "d"])), s(&["a", "b", "c", "+1 more"]));
    }

    #[test]
    fn reply_files_links_and_chips() {
        let md = "Wrote [the report](file:///C:/work/report.pdf) and `src/auth.ts`.\nSee also <file:///C:/work/report.pdf>, plus https://example.com/x.pdf.";
        assert_eq!(reply_files(md), s(&["C:/work/report.pdf", "src/auth.ts"]));
        let links = "See [r](file:///C:/work/report%20final.pdf) and [site](https://example.com), ![c](./out/chart.png), \
                     <file:///home/u/notes.md>, [x](www.example.com), [y](#a), [share](//server/s/a.txt) and file:///tmp/log.txt.\n\
                     ```\n[inside](./fenced.rs)\n```";
        assert_eq!(linked_files(links), s(&["C:/work/report final.pdf", "./out/chart.png", "/home/u/notes.md", "/tmp/log.txt"]));
    }

    #[test]
    fn plain_text_strips_markdown() {
        let md = "# Done\n\nI **updated** the [parser](file:///x/parser.ts) and `auth.ts`, _carefully_.\n\n```ts\nconst secret = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- first item\n- [x] second item\n> quoted line\n---\n<details>";
        assert_eq!(plain_text(md), "Done. I updated the parser and auth.ts, carefully. first item. second item. quoted line");
    }

    #[test]
    fn clip_cuts_at_words() {
        assert_eq!(clip("short", 10), "short");
        assert_eq!(clip("The quick brown fox jumps over the lazy dog", 20), "The quick brown fox…");
        assert_eq!(clip(&"a".repeat(30), 10), format!("{}…", "a".repeat(9)));
        assert_eq!(clip("Updated the parser, then the lexer and more", 20), "Updated the parser…");
    }

    #[test]
    fn lead_sentences_rules() {
        assert_eq!(
            lead_sentences("## Summary\n\nI've finished the market analysis and generated the following files:\n\n- report.pdf", BODY_MAX),
            "I've finished the market analysis and generated the following files:"
        );
        assert_eq!(lead_sentences("Fixed it. Tests pass. Also refactored a lot of unrelated things.", BODY_MAX), "Fixed it. Tests pass.");
        assert_eq!(
            lead_sentences("Updated auth.ts and resolved all 3 failing tests. Next I'd look at the cache layer.", BODY_MAX),
            "Updated auth.ts and resolved all 3 failing tests. Next I'd look at the cache layer."
        );
        let out = lead_sentences(&format!("{}end.", "word ".repeat(60)), BODY_MAX);
        assert!(out.chars().count() <= BODY_MAX && out.ends_with('…'), "{out}");
        assert_eq!(lead_sentences("```\nonly code\n```", BODY_MAX), "");
        assert_eq!(lead_sentences("# Only a heading", BODY_MAX), "Only a heading");
    }

    #[test]
    fn roles() {
        assert_eq!(role_label(Some("researcher")), "Research");
        assert_eq!(role_label(Some("licensing")), "Licensing");
        assert_eq!(role_label(Some("default")), "");
        assert_eq!(role_label(None), "");
        assert_eq!(role_label(Some("development")), "Development");
    }

    #[test]
    fn handoff_matches_the_mock() {
        let reply = "I've finished the market analysis and generated the following files:\n\n- [report.pdf](file:///C:/w/report.pdf)\n- [findings.xlsx](file:///C:/w/findings.xlsx)";
        let files = reply_files(reply);
        let n = handoff(ContentInput { agent: "Atlas", role: Some("researcher"), session_title: "Market analysis", text: reply, files: &files, ..Default::default() });
        assert_eq!(n.title, "Atlas (Research)");
        assert_eq!(n.body, "I've finished the market analysis and generated the following files:");
        assert_eq!(n.file_lines, s(&["📄 report.pdf", "📊 findings.xlsx"]));
        assert_eq!(n.context, None);
    }

    #[test]
    fn titles() {
        let t = |agent: &str, nickname: Option<&str>, role: Option<&str>, session: &str| {
            handoff(ContentInput { agent, nickname, role, session_title: session, ..Default::default() }).title
        };
        assert_eq!(t("Codex", None, None, "Fix the build"), "Codex · Fix the build");
        assert_eq!(t("Codex", Some("Architect"), Some("default"), "Fix"), "Architect · Fix");
        assert_eq!(t("", None, None, "Fix the build"), "Fix the build");
        assert_eq!(t("", None, None, ""), "teacode");
        let long = t("Claude", None, None, "A very long session title that goes on and on about many things");
        assert!(long.chars().count() <= TITLE_MAX && long.starts_with("Claude · A very long session") && long.ends_with('…'), "{long}");
    }

    #[test]
    fn bodies() {
        assert_eq!(handoff(ContentInput { text: "```\ncode\n```", ..Default::default() }).body, "Finished. Your turn.");

        let q = |text: &str, options: &[String]| build(NotifyKind::Question, &ContentInput { text, options, ..Default::default() }).body;
        assert_eq!(q("Which database should I use?", &s(&["Postgres", "SQLite", "Other"])), "Asked: Which database should I use? (Postgres / SQLite / Other)");
        assert_eq!(q("Pick one", &s(&["A very long option label that keeps going", "B"])), "Asked: Pick one");
        let long = q(&"Why ".repeat(80), &s(&["Yes", "No"]));
        assert!(long.chars().count() <= BODY_MAX && long.ends_with("… (Yes / No)"), "{long}");
        assert_eq!(q("", &[]), "Has a question for you.");

        let f = |text: &str| build(NotifyKind::Failure, &ContentInput { text, files: &s(&["a.pdf"]), ..Default::default() });
        assert_eq!(f("Turn failed: 429 rate limited\nstack…").body, "Turn failed: 429 rate limited");
        assert!(f("x").file_lines.is_empty());
        assert_eq!(f("").body, "Turn failed.");
        assert!(f(&"x ".repeat(200)).body.chars().count() <= BODY_MAX);
    }

    #[test]
    fn peers_say_where() {
        let n = handoff(ContentInput { agent: "Atlas", device: Some("Laptop"), text: "Done.", ..Default::default() });
        assert_eq!(n.context.as_deref(), Some("on Laptop"));
    }
}
