//! File chips in agent replies, ported from the PWA (packages/pwa/src/
//! components/MessageBody.tsx, lib/files.ts, lib/markdown.ts).
//!
//! A reply's links to local files (`[name](file:///…)`, `[x](./out.png)`,
//! `<file:…>`, bare `file://` URLs and drive paths) read as amber chips: a
//! file icon, the name, and a dimmed `:12-40` when the link names lines. A
//! file that isn't there any more is muted and struck through, and clicking
//! it says why. The owner opens anything else, whatever its name: the
//! desktop never blocks a file as sensitive.
//!
//! Whether a file is there comes from a small cache of disk checks, so a
//! frame never touches the disk more than once every few seconds per link.

use super::*;

/// Breathing room inside a chip's edge (a narrow no-break space).
pub(super) const CHIP_PAD: &str = "\u{202F}";
/// Room left in a chip's text for its icon: two figure spaces, which never
/// break a line, about an icon and a small gap wide.
pub(super) const CHIP_ICON_ROOM: &str = "\u{2007}\u{2007}";
/// A chip icon's size against 13.5px text (the PWA's 12px icons).
pub(super) const CHIP_ICON: f32 = 12.0;

/// How long a disk check is trusted.
const LOOK_TTL: Duration = Duration::from_secs(5);

/// A local file a reply links to: the path as written (decoded, without
/// `file://` or a fragment) and the lines it points at, if any.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct FileTarget {
    pub path: String,
    pub lines: Option<(u32, u32)>,
}

/// The local file a link target names, or `None` for anything else (web and
/// mail links, other schemes, in-page anchors, network shares). Mirrors the
/// PWA's `fileLinkPath`, plus the `#L12-L40` / `:12-40` lines a link may carry.
/// Without `file:` a target must look like a path (see `looks_like_path`):
/// `[site](www.example.com)` is a web link.
pub(super) fn file_link_target(url: &str) -> Option<FileTarget> {
    let t = url.trim();
    let t = t.strip_prefix('<').and_then(|r| r.strip_suffix('>')).unwrap_or(t).trim();
    let file_scheme = t.len() >= 5 && t[..5].eq_ignore_ascii_case("file:");
    image_src_target(url).filter(|target| file_scheme || looks_like_path(&target.path))
}

/// Whether a scheme-less link target reads as a path rather than a web
/// address: a drive letter, a leading `/`, `\`, `./`, `../` or `~`, or a
/// separator and a file name with an extension.
fn looks_like_path(p: &str) -> bool {
    let b = p.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return true;
    }
    let rest = p.trim_start_matches('.');
    if p.starts_with('~') || (p.len() - rest.len() <= 2 && rest.starts_with(['/', '\\'])) {
        return true;
    }    let Some((_, name)) = p.rsplit_once(['/', '\\']) else { return false };
    name.rsplit_once('.').is_some_and(|(stem, ext)| !stem.is_empty() && !ext.is_empty())
}

/// The local file an image's source names: like `file_link_target`, but any
/// scheme-less source counts (`![x](out.png)` is always a file).
pub(super) fn image_src_target(url: &str) -> Option<FileTarget> {
    let mut t = url.trim();
    if t.starts_with('<') && t.ends_with('>') {
        t = t[1..t.len() - 1].trim();
    }
    if t.is_empty() || t.starts_with('#') {
        return None;
    }
    let (mut path, mut lines) = if t.len() >= 5 && t[..5].eq_ignore_ascii_case("file:") {
        let rest = &t[5..];
        let rest = rest.strip_prefix("//").map(|r| r.strip_prefix("localhost").unwrap_or(r)).unwrap_or(rest);
        let (body, frag) = match rest.split_once('#') {
            Some((b, f)) => (b, Some(f)),
            None => (rest, None),
        };
        let body = body.split('?').next().unwrap_or(body);
        let decoded = percent_decode_url_path(body);
        (strip_leading_slash_before_drive(&decoded).to_string(), frag.and_then(fragment_lines))
    } else {
        if has_scheme(t) {
            return None;
        }
        match t.rsplit_once('#') {
            Some((b, f)) if fragment_lines(f).is_some() => (percent_decode_url_path(b), fragment_lines(f)),
            _ => (percent_decode_url_path(t), None),
        }
    };
    if lines.is_none() {
        if let Some((p, l)) = split_path_lines(&path) {
            path = p;
            lines = Some(l);
        }
    }
    let p = path.trim();
    // A network share or device path (`\\host\s`, `/\host\s`, `//host/s`,
    // `\\?\UNC\…`, `\\.\pipe\…`) is never this machine's file: it reads as
    // plain text and is never looked up.
    if p.is_empty() || crate::util::is_non_local_path(p) || p.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return None;
    }
    Some(FileTarget { path: p.to_string(), lines })
}

/// What a web link opens, or `None` when it isn't one the shell may be
/// handed: only `http:`, `https:` and `mailto:` (the PWA's `isSafeUrl`), and
/// `www.example.com` (no scheme) as `https://…`. Anything else (`file:`,
/// `search-ms:`, `ms-settings:`, `javascript:`, a leading `/`, `\`, `.`, `~`
/// or `#`, a drive path, control characters) is never opened: it reads as
/// plain text. Local files go through the file chips instead.
pub(super) fn safe_web_url(url: &str) -> Option<String> {
    let mut t = url.trim();
    if t.starts_with('<') && t.ends_with('>') {
        t = t[1..t.len() - 1].trim();
    }
    if t.is_empty() || t.chars().any(|c| c.is_control()) || t.starts_with(['#', '/', '.', '\\', '~']) {
        return None;
    }
    let b = t.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        // A drive path (`C:\x`, `C:x`), or a one-letter scheme.
        return None;
    }
    if let Some(colon) = t.find(':').filter(|_| has_scheme(t)) {
        let scheme = t[..colon].to_ascii_lowercase();
        return matches!(scheme.as_str(), "http" | "https" | "mailto").then(|| t.to_string());
    }
    // No scheme: a bare host such as `www.example.com`. A `:` here (`host:8080`)
    // can't be a scheme, which has_scheme would have taken.
    Some(format!("https://{t}"))
}

/// `https:`, `mailto:`, `tab:` … but not a drive letter (`C:\`, `C:/`).
fn has_scheme(t: &str) -> bool {
    let Some(colon) = t.find(':') else { return false };
    let scheme = &t[..colon];
    let mut chars = scheme.chars();
    let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'));
    let drive = scheme.len() == 1 && matches!(t.as_bytes().get(colon + 1), Some(b'/' | b'\\'));
    valid && !drive
}

/// `L12`, `L12-L40`, `L12-40`.
fn fragment_lines(f: &str) -> Option<(u32, u32)> {
    if !f.starts_with(['L', 'l']) {
        return None;
    }
    super::viewer::parse_line_range(f)
}

/// `src/app.rs:12-40` / `src/app.rs:12` → the path and its lines. Only after
/// a file name with an extension, so `C:` and `host:8080` stay as they are.
fn split_path_lines(path: &str) -> Option<(String, (u32, u32))> {
    let (head, tail) = path.rsplit_once(':')?;
    let (a, b) = match tail.split_once('-') {
        Some((a, b)) => (a, b),
        None => (tail, tail),
    };
    if a.is_empty() || !a.bytes().all(|c| c.is_ascii_digit()) || !b.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let name = head.rsplit(['/', '\\']).next().unwrap_or(head);
    if head.len() < 2 || !name.contains('.') || name.ends_with('.') {
        return None;
    }
    let a: u32 = a.parse().ok()?;
    let b: u32 = if b.is_empty() { a } else { b.parse().ok()? };
    (a > 0).then(|| (head.to_string(), (a, b.max(a))))
}

/// The `:12-40` a chip shows for a link's lines.
pub(super) fn lines_suffix(lines: (u32, u32)) -> String {
    if lines.0 == lines.1 {
        format!(":{}", lines.0)
    } else {
        format!(":{}-{}", lines.0, lines.1)
    }
}

/// A chip's name and line suffix. A label that already ends in its lines
/// (`app.rs:12-40`) has them split off and dimmed rather than repeated; a
/// label that is the whole path or URL (a path named in code or prose)
/// shows `display` (the path relative to the session's folders, see
/// `FileLook::display`), or just the file's name without one.
pub(super) fn chip_label(label: &str, target: &FileTarget, display: Option<&str>) -> (String, Option<String>) {
    let label = label.trim();
    let slash = |s: &str| s.trim().replace('\\', "/");
    let looks_like_target = label.is_empty()
        || slash(label).eq_ignore_ascii_case(&slash(&target.path))
        || label.to_ascii_lowercase().starts_with("file:")
        || file_link_target(label).is_some_and(|t| slash(&t.path).eq_ignore_ascii_case(&slash(&target.path)));
    let name = if looks_like_target {
        display.map(str::to_string).unwrap_or_else(|| file_base_name(&target.path))
    } else {
        label.to_string()
    };
    if looks_like_target {
        // A path's lines are the dimmed suffix, never part of its name.
        return (name, target.lines.map(lines_suffix));
    }
    let Some(lines) = target.lines else { return (name, None) };
    let suffix = lines_suffix(lines);
    match name.strip_suffix(suffix.as_str()) {
        Some(stripped) if !stripped.is_empty() => (stripped.to_string(), Some(suffix)),
        _ => (name, Some(suffix)),
    }
}

/// The last path segment (the file's name).
pub(super) fn file_base_name(path: &str) -> String {
    path.trim_end_matches(['/', '\\'])
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string()
}

pub(super) fn is_image_name(path: &str) -> bool {
    is_image_extension(Path::new(path))
}

// ---------------------------------------------------------------------------
// Is it there? (cached)
// ---------------------------------------------------------------------------

/// What the disk says about a linked file.
#[derive(Clone, Debug)]
pub(super) struct FileLook {
    /// Where it was found, or where it was looked for first.
    pub path: PathBuf,
    pub exists: bool,
    pub dir: bool,
    /// For a file named like a picture: whether its first bytes are one.
    pub real_image: bool,
    /// The full path, `.` and `..` folded away, in this system's separators
    /// (what "Copy path" copies and a chip's tooltip shows).
    pub full: String,
    /// How a chip that shows the path itself reads it: relative to the
    /// session folder, else its repository, else `~/…`, else in full, always
    /// with forward slashes (packages/protocol file-links `displayPath`).
    pub display: String,
    /// The file is on another machine (a linked device's session): `path` is
    /// the copy fetched from there, `full` where it is over there.
    pub remote: bool,
    /// On another machine, and still being fetched: not known to be gone.
    pub pending: bool,
}

impl FileLook {
    /// Known not to be there (a file still on its way isn't).
    pub fn gone(&self) -> bool {
        !self.exists && !self.pending
    }
}

/// A path with `.` and `..` folded away, in forward slashes.
pub(super) fn lexical_slash(path: &str) -> String {
    let p = path.replace('\\', "/");
    let (prefix, rest) = match p.strip_prefix('/') {
        Some(rest) => ("/", rest),
        None => ("", p.as_str()),
    };
    let mut out: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." if out.last().is_some_and(|s| *s != ".." && !s.ends_with(':')) => {
                out.pop();
            }
            ".." if out.last().is_some_and(|s| s.ends_with(':')) => {}
            s => out.push(s),
        }
    }
    let joined = out.join("/");
    // `C:` alone is the drive's current folder; its root is `C:/`.
    if joined.len() == 2 && joined.ends_with(':') { format!("{joined}/") } else { format!("{prefix}{joined}") }
}

/// `path` relative to `base` when it is inside it (case-insensitive for
/// drive paths), else `None`. Both in forward slashes.
fn inside_of(path: &str, base: Option<&str>) -> Option<String> {
    let b = base?.trim_end_matches('/');
    if b.is_empty() {
        return None;
    }
    let drive = b.as_bytes().get(1) == Some(&b':');
    let inside = path.len() > b.len() + 1
        && path.as_bytes()[b.len()] == b'/'
        && if drive { path[..b.len()].eq_ignore_ascii_case(b) } else { &path[..b.len()] == b };
    inside.then(|| path[b.len() + 1..].to_string()).filter(|r| !r.is_empty() && r != "/")
}

/// How a path chip reads (see `FileLook::display`). `path` is absolute.
pub(super) fn display_path(path: &str, cwd: Option<&str>, repo_root: Option<&str>, home: Option<&str>) -> String {
    let p = lexical_slash(path);
    let base = |b: Option<&str>| b.map(lexical_slash);
    let (cwd, repo_root, home) = (base(cwd), base(repo_root), base(home));
    if let Some(rel) = inside_of(&p, cwd.as_deref()).or_else(|| inside_of(&p, repo_root.as_deref())) {
        return rel;
    }
    match inside_of(&p, home.as_deref()) {
        Some(rel) => format!("~/{rel}"),
        None => p,
    }
}

thread_local! {
    static REPO_ROOTS: RefCell<HashMap<PathBuf, Option<PathBuf>>> = RefCell::new(HashMap::new());
}

/// The git repository holding `dir` (the nearest folder up with a `.git`), remembered.
pub(super) fn repo_root_of(dir: &Path) -> Option<PathBuf> {
    if let Some(hit) = REPO_ROOTS.with(|m| m.borrow().get(dir).cloned()) {
        return hit;
    }
    let root = dir.ancestors().find(|d| !crate::util::is_non_local(d) && d.join(".git").exists()).map(Path::to_path_buf);
    REPO_ROOTS.with(|m| {
        let mut m = m.borrow_mut();
        if m.len() > 64 {
            m.clear();
        }
        m.insert(dir.to_path_buf(), root.clone());
    });
    root
}

type LookKey = (String, String, String);

thread_local! {
    static LOOKS: RefCell<HashMap<LookKey, (FileLook, Instant)>> = RefCell::new(HashMap::new());
}

/// Where a linked file is: against the session folder, then (for a
/// relative link) the folder of the reply's own file. Remembered for a few
/// seconds, so drawing a frame doesn't touch the disk.
pub(super) fn look_up_file(raw: &str, cwd: Option<&str>, section_path: Option<&str>) -> FileLook {
    let key = (raw.to_string(), cwd.unwrap_or("").to_string(), section_path.unwrap_or("").to_string());
    if let Some(hit) = LOOKS.with(|m| m.borrow().get(&key).filter(|(_, at)| at.elapsed() < LOOK_TTL).map(|(l, _)| l.clone())) {
        return hit;
    }
    let look = look_on_disk(raw, cwd, section_path);
    LOOKS.with(|m| {
        let mut m = m.borrow_mut();
        if m.len() > 1024 {
            m.clear();
        }
        m.insert(key, (look.clone(), Instant::now()));
    });
    look
}

/// `look_up_file` for a file `session_id`'s transcript names: a session on
/// another machine (a linked device's) has it fetched from there instead
/// (see `session_files`), since this disk doesn't hold it.
pub(super) fn look_up_session_file(session_id: Option<&str>, raw: &str, cwd: Option<&str>, section_path: Option<&str>) -> FileLook {
    match session_id.filter(|id| super::session_files::is_remote_session(id)) {
        Some(id) => super::session_files::look_up(id, raw, cwd),
        None => {
            let look = look_up_file(raw, cwd, section_path);
            match session_id {
                // A path as the agent's shell spells it (a sandbox's `~`, Git Bash `/tmp`
                // or `/c/`) may not be where this app looks: the daemon knows where it is.
                Some(id) if !look.exists && shell_spelled(raw) => super::session_files::look_up(id, raw, cwd),
                _ => look,
            }
        }
    }
}

/// Whether the agent's shell may read `raw` somewhere other than this app does:
/// `~` (a sandboxed session's home is its own), and on Windows Git Bash's `/...`.
fn shell_spelled(raw: &str) -> bool {
    let t = raw.trim();
    t == "~" || t.starts_with("~/") || (cfg!(windows) && t.starts_with('/') && !t.starts_with("//"))
}

/// Drops what's remembered about a file, so the next look reads the disk.
pub(super) fn forget_file(raw: &str) {
    LOOKS.with(|m| m.borrow_mut().retain(|k, _| k.0 != raw));
}

fn look_on_disk(raw: &str, cwd: Option<&str>, section_path: Option<&str>) -> FileLook {
    let primary = resolve_candidate_path(&expand_tilde_path(raw), cwd);
    // Never ask the disk about a share: that alone connects to the host.
    let local = !(crate::util::is_non_local_path(raw) || crate::util::is_non_local(&primary));
    let cwd_path = cwd.map(str::trim).filter(|c| !c.is_empty()).map(crate::util::expand_tilde);
    let repo_root = cwd_path.as_deref().filter(|_| local).and_then(repo_root_of);
    let home = crate::util::home_dir();
    let names = |path: &Path| {
        let slash = lexical_slash(&path.to_string_lossy());
        let lossy = |p: &Option<PathBuf>| p.as_ref().map(|p| p.to_string_lossy().into_owned());
        let display = display_path(&slash, lossy(&cwd_path).as_deref(), lossy(&repo_root).as_deref(), lossy(&home).as_deref());
        let full = if cfg!(windows) { slash.replace('/', "\\") } else { slash };
        (full, display)
    };
    let missing = |path: PathBuf| {
        let (full, display) = names(&path);
        FileLook { path, exists: false, dir: false, real_image: false, full, display, remote: false, pending: false }
    };
    if !local {
        return missing(primary);
    }
    let mut found = primary.exists().then(|| primary.clone());
    if found.is_none() && !crate::util::expand_tilde(raw).is_absolute() {
        let rel = raw.strip_prefix("./").or_else(|| raw.strip_prefix(".\\")).unwrap_or(raw);
        found = section_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|s| crate::util::expand_tilde(s).parent().map(|d| d.join(rel)))
            .filter(|p| !crate::util::is_non_local(p) && p.exists());
    }
    match found {
        Some(path) => {
            let dir = path.is_dir();
            let real_image = !dir && is_image_extension(&path) && sniff_image(&path);
            let (full, display) = names(&path);
            FileLook { path, exists: true, dir, real_image, full, display, remote: false, pending: false }
        }
        None => missing(primary),
    }
}

/// Whether a file's first bytes are a picture's (any format the app shows),
/// so a `.png` that is really text gets a placeholder, not a broken frame.
pub(super) fn sniff_image(path: &Path) -> bool {
    use std::io::Read;
    let mut head = [0u8; 512];
    let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
    let h = &head[..n];
    let svg_named = path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("svg"));
    if svg_named {
        let text = String::from_utf8_lossy(h).to_ascii_lowercase();
        return text.contains("<svg") || text.contains("<?xml");
    }
    h.starts_with(b"\x89PNG")
        || h.starts_with(&[0xFF, 0xD8, 0xFF])
        || h.starts_with(b"GIF8")
        || (h.len() >= 12 && &h[..4] == b"RIFF" && &h[8..12] == b"WEBP")
        || h.starts_with(b"BM")
        || h.starts_with(b"II*\0")
        || h.starts_with(b"MM\0*")
        || h.starts_with(&[0, 0, 1, 0])
}

// ---------------------------------------------------------------------------
// Why a file can't be shown (lib/files.ts fileUnavailableCopy)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FileUnavailable {
    /// Moved, deleted or never there.
    Missing,
    /// Named like a picture, but its contents aren't one.
    NotImage,
}

impl FileUnavailable {
    pub fn label(self) -> &'static str {
        match self {
            Self::Missing => "File not available",
            Self::NotImage => "Not a real image",
        }
    }

    pub fn detail(self) -> &'static str {
        match self {
            Self::Missing => "This file isn't there any more. It may have been moved, renamed or deleted.",
            Self::NotImage => "This file is named like an image, but its contents aren't one, so it can't be shown here.",
        }
    }
}

/// A tooltip that wraps: room for a sentence of explanation.
struct WrappedTip {
    text: SharedString,
}

impl Render for WrappedTip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .mt(px(6.))
            .max_w(px(280.))
            .px(px(8.))
            .py(px(5.))
            .rounded(px(5.))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .shadow(crate::theme::float_shadow())
            .text_size(px(11.5))
            .line_height(px(16.))
            .text_color(colors::TEXT_PRIMARY())
            .child(self.text.clone())
    }
}

/// A picture the reply shows (or links) that can't be: what it is and a
/// short reason, with the reason in full on hover. Quiet: no hint line.
pub(super) fn file_unavailable_card(id: SharedString, name: String, reason: FileUnavailable) -> AnyElement {
    let detail: SharedString = reason.detail().into();
    div()
        .id(id)
        // Its own size, not the reply's width (the PWA's inline card).
        .self_start()
        .max_w_full()
        .min_w_0()
        .flex()
        .items_center()
        .gap(px(9.))
        .px(px(12.))
        .py(px(8.))
        .rounded(px(6.))
        .border_1()
        .border_dashed()
        .border_color(colors::BORDER_STRONG())
        .bg(colors::BG_SURFACE())
        .tooltip(move |_, cx| cx.new(|_| WrappedTip { text: detail.clone() }).into())
        .child(icon(Icon::Warning, 16.0, colors::TEXT_MUTED()).flex_shrink_0())
        .child(
            div()
                .min_w_0()
                .flex()
                .flex_col()
                .child(
                    div()
                        .truncate()
                        .text_size(px(12.5))
                        .line_height(px(17.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(colors::TEXT_PRIMARY())
                        .child(name),
                )
                .child(
                    div()
                        .text_size(px(11.5))
                        .line_height(px(15.))
                        .text_color(colors::TEXT_MUTED())
                        .child(reason.label()),
                ),
        )
        .into_any_element()
}

// ---------------------------------------------------------------------------
// The app's side: where a reply's links resolve, and opening them
// ---------------------------------------------------------------------------

impl TeaCodeApp {
    /// The session folder and reply file a section's relative links resolve against.
    pub(super) fn link_base(&self, section_id: Option<&str>) -> (Option<String>, Option<String>) {
        let detail = self.active_detail();
        let cwd = detail.and_then(|d| d.folder().map(String::from)).or_else(|| self.active_cwd.clone());
        let section_path = section_id.and_then(|id| {
            let d = detail?;
            d.sections
                .iter()
                .chain(d.subagents.iter().flat_map(|s| s.sections.iter()))
                .find(|s| s.id == id)
                .map(|s| s.path.clone())
        });
        (cwd, section_path)
    }

    /// A file chip's menu: open it in a tab (`open_file::route_for_file` picks it:
    /// markdown in its editor, code and text in a viewer at the chip's lines, anything
    /// else in a browser tab), or with the OS app; copy its full native path, reveal it
    /// in the file manager. A missing file only offers its path.
    pub(super) fn linked_file_menu(&self, link: &LinkAction, url: &str, section_id: Option<&str>) -> Vec<MenuEntry> {
        let Some(target) = file_link_target(url) else { return Vec::new() };
        let (cwd, section_path) = self.link_base(section_id);
        let look = look_up_session_file(self.active_session_id.as_deref(), &target.path, cwd.as_deref(), section_path.as_deref());
        let mut out = Vec::new();
        if look.exists {
            if look.dir {
                out.push(item("Open folder", None, MenuAction::Link(link.clone())));
            } else {
                out.push(item("Open in new tab", None, MenuAction::OpenFileTab(look.path.clone(), target.lines)));
                if !super::docs::is_markdown_path(&look.path) {
                    out.push(item("Open in default app", None, MenuAction::OpenPathExternal(look.path.clone())));
                }
            }
        }
        out.push(item("Copy path", None, MenuAction::CopyText(look.full.clone(), "path")));
        // A linked device's file has no folder here to show it in.
        if look.exists && !look.remote {
            out.push(item("Reveal in file explorer", None, MenuAction::RevealInFolder(PathBuf::from(&look.full))));
        }
        out
    }

    /// Opens a file a reply links to as before (a reply file jumps to its
    /// section, markdown opens in a tab, anything else with its app), or says
    /// why it can't when it isn't there any more.
    pub(super) fn open_linked_file(&mut self, url: String, section_id: Option<String>, cx: &mut Context<Self>) {
        let Some(target) = file_link_target(&url) else { return };
        if let Some((subagent_id, sec)) = self.find_target_section(&url) {
            self.jump_to_section(subagent_id, sec, cx);
            return;
        }
        let (cwd, section_path) = self.link_base(section_id.as_deref());
        // Clicking always asks the disk afresh.
        forget_file(&target.path);
        let session = self.active_session_id.clone();
        if let Some(id) = session.as_deref() {
            super::session_files::forget(id, &target.path);
        }
        let look = look_up_session_file(session.as_deref(), &target.path, cwd.as_deref(), section_path.as_deref());
        if look.pending {
            // On its way from the device that has it; the chip comes alive when it lands.
            return;
        }
        if !look.exists {
            self.toast(FileUnavailable::Missing.detail(), false, cx);
            cx.notify();
            return;
        }
        self.open_mentioned_file(look.path, target.lines, cx);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_link_targets_follow_the_pwa() {
        let t = file_link_target("file:///C:/Users/me/popcorn%20empire.png").unwrap();
        assert_eq!(t.path, "C:/Users/me/popcorn empire.png");
        assert_eq!(t.lines, None);
        assert_eq!(file_link_target("<file:///tmp/a.txt>").unwrap().path, "/tmp/a.txt");
        assert_eq!(file_link_target("./out/plan.md").unwrap().path, "./out/plan.md");
        assert_eq!(file_link_target("C:\\work\\x.rs").unwrap().path, "C:\\work\\x.rs");
        assert!(file_link_target("https://example.com/a.png").is_none());
        assert!(file_link_target("mailto:a@b.c").is_none());
        assert!(file_link_target("tab:s-1:chat").is_none());
        assert!(file_link_target("#section").is_none());
        assert!(file_link_target("//server/share/a.txt").is_none());
        assert!(file_link_target("file:////server/share/a.txt").is_none());
    }

    /// Network shares and device paths, in every spelling a reply might use,
    /// are never file chips (parsing only: nothing here touches the disk).
    #[test]
    fn network_paths_are_never_file_targets() {
        for url in [
            r"/\localhost\s\x.txt",
            r"\\localhost\s\x.txt",
            "//localhost/s/x.txt",
            "/%5Clocalhost%5Cs%5Cx.txt",
            "/%5C%5Clocalhost/s/x.txt",
            "file:////localhost/s/x.txt",
            "file:///%5Clocalhost%5Cs%5Cx.txt",
            "file://localhost//localhost/s/x.txt",
            "<file:////localhost/s/x.txt>",
            r"\\?\UNC\localhost\s\x.txt",
            r"\\.\pipe\x",
            "file:///%5C%5C.%5Cpipe%5Cx",
        ] {
            assert!(file_link_target(url).is_none(), "{url}");
            assert!(image_src_target(url).is_none(), "{url}");
        }
        assert!(image_src_target(r"/\localhost\s\pic.png").is_none());
    }

    #[test]
    fn scheme_less_links_are_files_only_when_they_look_like_paths() {
        for web in ["www.example.com", "example.com/docs", "README.md", "teacode.dev", "...x"] {
            assert!(file_link_target(web).is_none(), "{web}");
        }
        for path in ["C:/x", "D:\\a", "/etc/hosts", "\\temp\\a", "./a", "../b", "~/notes", "src/lib.rs", "a\\b.txt", "<./out.png>"] {
            assert!(file_link_target(path).is_some(), "{path}");
        }
        assert!(file_link_target("file:README.md").is_some());
        assert_eq!(image_src_target("out.png").unwrap().path, "out.png");
    }

    #[test]
    fn file_links_carry_their_lines() {
        let t = file_link_target("file:///C:/src/app.rs#L12-L40").unwrap();
        assert_eq!((t.path.as_str(), t.lines), ("C:/src/app.rs", Some((12, 40))));
        let t = file_link_target("src/app.rs:12-40").unwrap();
        assert_eq!((t.path.as_str(), t.lines), ("src/app.rs", Some((12, 40))));
        let t = file_link_target("src/app.rs#L7").unwrap();
        assert_eq!((t.path.as_str(), t.lines), ("src/app.rs", Some((7, 7))));
        // A drive letter is not a line number.
        assert_eq!(file_link_target("C:/x").unwrap().lines, None);
    }

    #[test]
    fn chip_labels_split_off_lines_and_shorten_paths() {
        let t = file_link_target("file:///C:/src/app.rs#L12-L40").unwrap();
        assert_eq!(chip_label("app.rs:12-40", &t, None), ("app.rs".into(), Some(":12-40".into())));
        assert_eq!(chip_label("the app", &t, None), ("the app".into(), Some(":12-40".into())));
        let t = file_link_target("file:///C:/a/b/out.png").unwrap();
        assert_eq!(chip_label("file:///C:/a/b/out.png", &t, None), ("out.png".into(), None));
    }

    /// Mirrors packages/daemon/src/__tests__/path-chips.test.ts "how a path chip reads".
    #[test]
    fn path_chips_read_relative_to_the_session_repo_or_home() {
        let d = |p: &str| display_path(p, Some("C:\\work\\repo\\app"), Some("C:/work/repo"), Some("C:/Users/me"));
        assert_eq!(d("C:\\work\\repo\\app\\src\\main.rs"), "src/main.rs");
        assert_eq!(d("c:/WORK/repo/app/src/main.rs"), "src/main.rs");
        assert_eq!(d("C:/work/repo/docs/plan.md"), "docs/plan.md");
        assert_eq!(d("C:/work/repo/app/../README.md"), "README.md");
        assert_eq!(d("C:/Users/me/notes/todo.md"), "~/notes/todo.md");
        assert_eq!(d("D:\\other\\x.txt"), "D:/other/x.txt");
        assert_eq!(d("C:/work/repo/app"), "app");
        assert_eq!(d("C:/Users/me"), "C:/Users/me");
        let posix = |p: &str| display_path(p, Some("/home/me/repo"), None, Some("/home/me"));
        assert_eq!(posix("/home/me/repo/src/a.ts"), "src/a.ts");
        assert_eq!(posix("/home/me/Repo/src/a.ts"), "~/Repo/src/a.ts");
        assert_eq!(posix("/etc/hosts"), "/etc/hosts");
    }

    #[test]
    fn path_chips_show_the_trimmed_path_and_dim_their_lines() {
        let t = file_link_target("file:src/app.rs:12").unwrap();
        assert_eq!((t.path.as_str(), t.lines), ("src/app.rs", Some((12, 12))));
        assert_eq!(chip_label("src/app.rs:12", &t, Some("src/app.rs")), ("src/app.rs".into(), Some(":12".into())));
        let t = file_link_target("file:C:/work/notes.txt").unwrap();
        assert_eq!(chip_label("C:\\work\\notes.txt", &t, Some("~/notes.txt")), ("~/notes.txt".into(), None));
        // A folder named in code is still a file target, never a web address.
        assert_eq!(file_link_target("file:packages/pwa/").unwrap().path, "packages/pwa/");
    }

    #[test]
    fn shell_spelled_paths_ask_the_daemon() {
        assert!(shell_spelled("~/pics/a.png"));
        assert!(!shell_spelled("pics/a.png"));
        assert!(!shell_spelled("//server/share/a.png"));
        assert_eq!(shell_spelled("/tmp/b/burger.png"), cfg!(windows));
    }

    #[test]
    fn looks_report_missing_files_and_fake_images() {
        let dir = std::env::temp_dir().join(format!("tc-chip-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let real = dir.join("real.png");
        std::fs::write(&real, b"\x89PNG\r\n\x1a\n....").unwrap();
        let fake = dir.join("fake.png");
        std::fs::write(&fake, b"not a picture").unwrap();
        let cwd = dir.to_string_lossy().into_owned();
        let l = look_up_file("real.png", Some(&cwd), None);
        assert!(l.exists && l.real_image);
        let l = look_up_file("fake.png", Some(&cwd), None);
        assert!(l.exists && !l.real_image);
        assert!(!look_up_file("gone.png", Some(&cwd), None).exists);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
