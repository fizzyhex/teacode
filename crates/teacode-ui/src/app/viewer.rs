//! A read-only viewer tab for code and text files, opened from path chips
//! and file tokens (markdown keeps its editor tab, pictures their lightbox,
//! anything binary the OS app). Mirrors the phone app's viewer and the shared
//! rules in packages/protocol/src/file-viewer.ts: the `:line` / `:start-end`
//! range a chip names is scrolled to and highlighted, a big file shows its
//! first lines and says so, and a binary file goes to the OS app instead.
//! Colours are Tree-sitter's (crate::highlight), computed off the UI thread.
//! An open viewer follows the file: it reloads when the file changes on disk.

use std::io::Read;
use std::time::SystemTime;

use gpui::{uniform_list, HighlightStyle, Hsla, ListHorizontalSizingBehavior, ScrollStrategy, StyledText, UniformListScrollHandle};

use super::*;
use crate::highlight::canonical_lang;

/// Bytes of a file the viewer reads at most; past this it shows the first lines.
pub(super) const VIEWER_MAX_BYTES: usize = 1024 * 1024;
/// Lines the viewer shows at most.
pub(super) const VIEWER_MAX_LINES: usize = 10_000;
/// How much of a file's start decides whether it is text.
const SNIFF_BYTES: usize = 8 * 1024;
/// One line's height, and the code's size.
const LINE_H: f32 = 19.0;
const CODE_SIZE: f32 = 12.5;
/// A tab is drawn as this many spaces.
const TAB_SPACES: &str = "    ";

// ---------------------------------------------------------------------------
// The rules (file-viewer.ts)
// ---------------------------------------------------------------------------

/// The lines a chip suffix or link fragment names: `:12`, `:12-40`, `12-40`,
/// `#L12`, `#L12-L40`, `L12-40` (a trailing `:col` is ignored); reversed
/// ranges come back in order. `None` for anything else, or line 0.
pub(super) fn parse_line_range(raw: &str) -> Option<(u32, u32)> {
    let t = raw.trim();
    let t = t.strip_prefix([':', '#']).unwrap_or(t);
    let t = t.strip_prefix(['L', 'l']).unwrap_or(t);
    let (range, col) = match t.split_once(':') {
        Some((r, c)) => (r, Some(c)),
        None => (t, None),
    };
    if col.is_some_and(|c| c.is_empty() || !c.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    let (a, b) = match range.split_once('-') {
        Some((a, b)) => (a, b.strip_prefix(['L', 'l']).unwrap_or(b)),
        None => (range, range),
    };
    let num = |s: &str| (!s.is_empty() && s.len() <= 9 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse::<u32>().ok()).flatten();
    let (a, b) = (num(a)?, num(b)?);
    (a >= 1 && b >= 1).then(|| (a.min(b), a.max(b)))
}

/// A range held to the lines shown (1-based, inclusive); `None` when it starts past them.
pub(super) fn clamp_line_range(range: Option<(u32, u32)>, total: usize) -> Option<(u32, u32)> {
    let (a, b) = range?;
    let total = u32::try_from(total).unwrap_or(u32::MAX);
    (total >= 1 && a <= total).then(|| (a.max(1), b.min(total)))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum TextEncoding {
    Utf8,
    Utf16Le,
    Utf16Be,
    Binary,
}

/// Whether a file's first bytes read as text: a UTF-16 byte-order mark says
/// so; otherwise a NUL byte, or over 10% control characters, mean binary.
pub(super) fn sniff_text_encoding(head: &[u8]) -> TextEncoding {
    let h = &head[..head.len().min(SNIFF_BYTES)];
    if h.starts_with(&[0xFF, 0xFE]) {
        return TextEncoding::Utf16Le;
    }
    if h.starts_with(&[0xFE, 0xFF]) {
        return TextEncoding::Utf16Be;
    }
    let mut control = 0usize;
    for &c in h {
        if c == 0 {
            return TextEncoding::Binary;
        }
        if (c < 0x20 && !matches!(c, 9 | 10 | 12 | 13 | 27)) || c == 0x7F {
            control += 1;
        }
    }
    if !h.is_empty() && control * 10 > h.len() { TextEncoding::Binary } else { TextEncoding::Utf8 }
}

fn decode_text(bytes: &[u8], enc: TextEncoding) -> String {
    let text = match enc {
        TextEncoding::Utf16Le | TextEncoding::Utf16Be => {
            let units: Vec<u16> = bytes[2..]
                .chunks_exact(2)
                .map(|p| if enc == TextEncoding::Utf16Le { u16::from_le_bytes([p[0], p[1]]) } else { u16::from_be_bytes([p[0], p[1]]) })
                .collect();
            String::from_utf16_lossy(&units)
        }
        _ => String::from_utf8_lossy(bytes).into_owned(),
    };
    text.strip_prefix('\u{FEFF}').map(str::to_string).unwrap_or(text)
}

/// A text's lines (`\n`, `\r\n` or `\r`), at most `max`, and whether there
/// was more. `cut` says the bytes stopped short of the file's end, so the
/// last, partial line is dropped (unless it is the only one).
pub(super) fn viewer_lines(text: &str, cut: bool, max: usize) -> (Vec<String>, bool) {
    let mut lines: Vec<String> = text.replace("\r\n", "\n").split(['\n', '\r']).map(str::to_string).collect();
    if lines.len() > 1 && lines.last().is_some_and(String::is_empty) && !cut {
        lines.pop();
    }
    let mut truncated = cut;
    if cut && lines.len() > 1 {
        lines.pop();
    }
    if lines.len() > max {
        lines.truncate(max);
        truncated = true;
    }
    (lines, truncated)
}

/// Pictures, video and sound keep their own handling; these are never text.
const NOT_VIEWED: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg", "tif", "tiff", "heic", "mp4", "m4v", "mov", "webm",
    "mkv", "avi", "mp3", "m4a", "aac", "wav", "ogg", "oga", "opus", "flac", "pdf", "zip", "gz", "tgz", "bz2", "xz", "7z",
    "rar", "zst", "tar", "exe", "dll", "so", "dylib", "bin", "o", "a", "lib", "obj", "pdb", "class", "jar", "war", "wasm",
    "pyc", "node", "iso", "dmg", "msi", "apk", "ipa", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "key",
    "pages", "numbers", "psd", "ai", "blend", "fbx", "glb", "gltf", "unitypackage", "ttf", "otf", "woff", "woff2", "eot",
    "sqlite", "db", "mdb", "parquet", "npy", "pt", "onnx", "safetensors", "ckpt",
];

/// Whether a file opens in the viewer (else: its own handling, or the OS app).
pub(super) fn opens_in_viewer(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
    !ext.is_some_and(|e| NOT_VIEWED.contains(&e.as_str()))
}

/// The language hint (a fence alias) for a file: its extension, or a known name.
pub(super) fn viewer_lang_hint(path: &Path) -> String {
    let name = path.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let named = match name.as_str() {
        ".bashrc" | ".bash_profile" | ".zshrc" | ".profile" | ".envrc" => Some("bash"),
        "cargo.lock" | "pipfile" => Some("toml"),
        ".babelrc" | ".eslintrc" | ".prettierrc" => Some("json"),
        "tsconfig.json" => Some("jsonc"),
        _ => None,
    };
    if let Some(n) = named {
        return n.to_string();
    }
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[dot + 1..].to_string(),
        _ => String::new(),
    }
}

/// What the viewer makes of a file on disk.
#[derive(Debug, PartialEq)]
pub(super) enum ViewerLoad {
    Text { lines: Vec<String>, truncated: bool },
    Binary,
}

/// Reads at most VIEWER_MAX_BYTES of a file and decides what it is.
pub(super) fn read_for_viewer(path: &Path) -> std::io::Result<ViewerLoad> {
    let mut file = std::fs::File::open(path)?;
    let len = file.metadata()?.len();
    let mut bytes = Vec::with_capacity((len as usize).min(VIEWER_MAX_BYTES));
    file.by_ref().take(VIEWER_MAX_BYTES as u64).read_to_end(&mut bytes)?;
    let enc = sniff_text_encoding(&bytes);
    if enc == TextEncoding::Binary {
        return Ok(ViewerLoad::Binary);
    }
    let cut = len > bytes.len() as u64;
    let (lines, truncated) = viewer_lines(&decode_text(&bytes, enc), cut, VIEWER_MAX_LINES);
    Ok(ViewerLoad::Text { lines, truncated })
}

/// When a file was last written and how long it is, to notice changes cheaply.
fn stamp_of(path: &Path) -> Option<(SystemTime, u64)> {
    let m = std::fs::metadata(path).ok()?;
    Some((m.modified().ok()?, m.len()))
}

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

/// Per-line colour spans (byte ranges into the line).
type LineColors = Rc<Vec<Vec<(Range<usize>, Hsla)>>>;

pub(super) struct ViewerTab {
    pub id: String,
    pub session_id: String,
    pub path: PathBuf,
    /// The path as chips read it (relative to the session's folders).
    pub display: String,
    /// The full native path (what "Copy path" copies).
    pub full: String,
    pub range: Option<(u32, u32)>,
    lines: Rc<Vec<SharedString>>,
    colors: LineColors,
    truncated: bool,
    /// The file isn't there (any more).
    gone: bool,
    /// The longest line, which sets how far the list scrolls sideways.
    longest: usize,
    stamp: Option<(SystemTime, u64)>,
    scroll: UniformListScrollHandle,
    /// Bumped on each load, so a stale background highlight is dropped.
    generation: u64,
}

#[derive(Default)]
pub(super) struct Viewers {
    tabs: Vec<ViewerTab>,
    next: usize,
}

impl TeaCodeApp {
    pub(super) fn viewer(&self, id: &str) -> Option<&ViewerTab> {
        self.viewers.tabs.iter().find(|v| v.id == id)
    }

    fn viewer_mut(&mut self, id: &str) -> Option<&mut ViewerTab> {
        self.viewers.tabs.iter_mut().find(|v| v.id == id)
    }

    pub(super) fn session_viewers(&self, sid: &str) -> impl Iterator<Item = &ViewerTab> {
        let sid = sid.to_string();
        self.viewers.tabs.iter().filter(move |v| v.session_id == sid)
    }

    pub(super) fn viewer_alive(&self, id: &str, sid: &str) -> bool {
        self.viewers.tabs.iter().any(|v| v.id == id && v.session_id == sid)
    }

    /// Opens a code or text file in a viewer tab (beside the conversation, or
    /// as its own tab), at `range`. A binary file opens in its OS app instead.
    pub(super) fn open_viewer(&mut self, path: PathBuf, range: Option<(u32, u32)>, beside: bool, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else {
            self.toast("Open a session first", false, cx);
            return;
        };
        let load = match read_for_viewer(&path) {
            Ok(load) => load,
            Err(_) => {
                self.toast(file_chips::FileUnavailable::Missing.detail(), false, cx);
                return;
            }
        };
        let ViewerLoad::Text { lines, truncated } = load else {
            if let Err(e) = open_path_external(&path) {
                self.toast(format!("Could not open file: {e}"), true, cx);
            }
            return;
        };
        let same = |p: &Path| p == path || p.to_string_lossy().replace('\\', "/").eq_ignore_ascii_case(&path.to_string_lossy().replace('\\', "/"));
        let id = match self.viewers.tabs.iter().position(|v| v.session_id == sid && same(&v.path)) {
            Some(ix) => {
                let v = &mut self.viewers.tabs[ix];
                v.range = range;
                v.id.clone()
            }
            None => {
                self.viewers.next += 1;
                let id = format!("v{}", self.viewers.next);
                let (display, full) = self.viewer_names(&path);
                self.viewers.tabs.push(ViewerTab {
                    id: id.clone(),
                    session_id: sid,
                    path: path.clone(),
                    display,
                    full,
                    range,
                    lines: Rc::new(Vec::new()),
                    colors: Rc::new(Vec::new()),
                    truncated: false,
                    gone: false,
                    longest: 0,
                    stamp: None,
                    scroll: UniformListScrollHandle::new(),
                    generation: 0,
                });
                id
            }
        };
        self.set_viewer_text(&id, lines, truncated, cx);
        self.scroll_viewer_to_range(&id);
        let tab = ActiveTab::Viewer(id);
        if beside {
            self.open_beside(tab, cx);
        } else {
            self.active_tab = Some(tab);
        }
        cx.notify();
    }

    /// How a viewer's header reads a path, and its full native form.
    fn viewer_names(&self, path: &Path) -> (String, String) {
        let full = path.to_string_lossy().into_owned();
        let cwd = self.active_detail().and_then(|d| d.folder().map(String::from)).or_else(|| self.active_cwd.clone());
        let cwd_path = cwd.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(crate::util::expand_tilde);
        let repo = cwd_path.as_deref().and_then(file_chips::repo_root_of);
        let home = crate::util::home_dir();
        let s = |p: &Option<PathBuf>| p.as_ref().map(|p| p.to_string_lossy().into_owned());
        let display = file_chips::display_path(&full, s(&cwd_path).as_deref(), s(&repo).as_deref(), s(&home).as_deref());
        (display, full)
    }

    /// New text for a viewer: shown plain now, coloured once the background pass lands.
    fn set_viewer_text(&mut self, id: &str, lines: Vec<String>, truncated: bool, cx: &mut Context<Self>) {
        let Some(v) = self.viewer_mut(id) else { return };
        let lines: Vec<String> = lines.into_iter().map(|l| l.replace('\t', TAB_SPACES)).collect();
        v.longest = lines.iter().enumerate().max_by_key(|(_, l)| l.chars().count()).map(|(i, _)| i).unwrap_or(0);
        v.truncated = truncated;
        v.gone = false;
        v.stamp = stamp_of(&v.path);
        v.generation += 1;
        let generation = v.generation;
        let lang = viewer_lang_hint(&v.path);
        let code = lines.join("\n");
        v.lines = Rc::new(lines.into_iter().map(SharedString::from).collect());
        if canonical_lang(&lang).is_none() || code.len() > crate::highlight::MAX_HIGHLIGHT_BYTES {
            v.colors = Rc::new(Vec::new());
            return;
        }
        let id = id.to_string();
        cx.spawn(async move |this, cx| {
            let colors = cx
                .background_executor()
                .spawn(async move {
                    highlight_code(&lang, &code)
                        .into_iter()
                        .map(|line| {
                            let mut at = 0;
                            let mut spans = Vec::new();
                            for sp in line {
                                let end = at + sp.text.len();
                                if sp.highlight_idx.is_some() && end > at {
                                    spans.push((at..end, Hsla::from(color_for_highlight(sp.highlight_idx))));
                                }
                                at = end;
                            }
                            spans
                        })
                        .collect::<Vec<_>>()
                })
                .await;
            let _ = this.update(cx, |app, cx| {
                if let Some(v) = app.viewer_mut(&id).filter(|v| v.generation == generation) {
                    v.colors = Rc::new(colors);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Brings a viewer's range into view: centred when it fits, else from its top.
    fn scroll_viewer_to_range(&self, id: &str) {
        let Some(v) = self.viewer(id) else { return };
        match clamp_line_range(v.range, v.lines.len()) {
            Some((a, b)) if b - a < 24 => v.scroll.scroll_to_item(((a + b) / 2 - 1) as usize, ScrollStrategy::Center),
            Some((a, _)) => v.scroll.scroll_to_item((a as usize).saturating_sub(4), ScrollStrategy::Top),
            None => v.scroll.scroll_to_item(0, ScrollStrategy::Top),
        }
    }

    pub(super) fn close_viewer(&mut self, id: String, cx: &mut Context<Self>) {
        let (ic, _, title) = self.viewer_face(&id);
        self.drop_ghost_tab_as(format!("view:{id}"), Some((ic, title)));
        let order = self.tab_order.borrow().clone();
        self.viewers.tabs.retain(|v| v.id != id);
        if self.active_tab == Some(ActiveTab::Viewer(id.clone())) {
            let key = format!("view:{id}");
            let ix = order.iter().position(|k| *k == key).unwrap_or(0);
            self.active_tab = order[..ix].iter().rev().find_map(|k| self.tab_from_key(k)).or(Some(ActiveTab::Chat));
        }
        cx.notify();
    }

    /// Follows open files: reloads any that changed on disk (once a second, a stat each).
    pub(super) fn tick_viewers(&mut self, cx: &mut Context<Self>) {
        let changed: Vec<(String, PathBuf)> = self
            .viewers
            .tabs
            .iter()
            .filter(|v| stamp_of(&v.path) != v.stamp)
            .map(|v| (v.id.clone(), v.path.clone()))
            .collect();
        for (id, path) in changed {
            match read_for_viewer(&path) {
                Ok(ViewerLoad::Text { lines, truncated }) => self.set_viewer_text(&id, lines, truncated, cx),
                _ => {
                    if let Some(v) = self.viewer_mut(&id) {
                        v.gone = true;
                        v.stamp = stamp_of(&path);
                    }
                }
            }
            cx.notify();
        }
    }

    pub(super) fn viewer_face(&self, id: &str) -> (Icon, Rgba, String) {
        match self.viewer(id) {
            Some(v) => {
                let name = file_chips::file_base_name(&v.full);
                let title = match v.range {
                    Some(r) => format!("{name}{}", file_chips::lines_suffix(r)),
                    None => name,
                };
                (Icon::File, colors::TEXT_SECONDARY(), title)
            }
            None => (Icon::File, colors::TEXT_MUTED(), "File".into()),
        }
    }

    fn viewer_menu(&self, id: &str) -> Vec<MenuEntry> {
        let Some(v) = self.viewer(id) else { return Vec::new() };
        let me = ActiveTab::Viewer(id.to_string());
        let mut entries = self.tile_menu_entries(&me);
        match clamp_line_range(v.range, v.lines.len()) {
            Some(r) => entries.push(icon_item(Icon::At, "Mention lines in chat", None, MenuAction::MentionFileLines(v.path.clone(), r))),
            None => entries.push(icon_item(Icon::At, "Mention in chat", None, MenuAction::MentionFile(v.path.clone()))),
        }
        entries.push(icon_item(Icon::Copy, "Copy path", None, MenuAction::CopyText(v.full.clone(), "path")));
        entries.push(icon_item(Icon::ArrowSquareOut, "Open in default app", None, MenuAction::OpenPathExternal(v.path.clone())));
        entries.push(icon_item(Icon::Folder, "Reveal in folder", None, MenuAction::RevealInFolder(v.path.clone())));
        entries.push(icon_item(Icon::Link, "Copy Tab ID", None, MenuAction::CopyText(me.tab_id(&v.session_id), "Tab ID")));
        entries.push(MenuEntry::Separator);
        entries.push(icon_item(Icon::X, "Close tab", Some("Ctrl+W"), MenuAction::CloseViewer(id.to_string())));
        entries
    }

    pub(super) fn render_viewer_tabs(&self, active_sid: &str, present: &[String], cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut out = Vec::new();
        for v in self.session_viewers(active_sid) {
            let id = v.id.clone();
            let me = ActiveTab::Viewer(id.clone());
            let is_active = self.active_tab.as_ref() == Some(&me);
            let (ic, color, title) = self.viewer_face(&id);
            let key = format!("view:{id}");
            out.extend(self.ghosts_before(Some(&key), present));
            let group = SharedString::from(format!("viewtab-g-{id}"));
            let (id_click, id_mid, id_menu, id_close) = (id.clone(), id.clone(), id.clone(), id.clone());
            let tab = self
                .draggable(
                    self.raise_tab(
                        &key,
                        tab_item(
                            SharedString::from(format!("viewtab-{id}")),
                            ic,
                            if is_active { color } else { tint(color, 0.7) },
                            title,
                            is_active,
                        ),
                    ),
                    &me,
                    cx,
                )
                .children(self.tiled_mark(&me, is_active))
                .tooltip(tooltip(format!("{} [{}]", v.full, me.tab_id(active_sid)), None))
                .group(group.clone())
                .on_click(cx.listener(move |this, _ev, _w, cx| {
                    this.active_tab = Some(ActiveTab::Viewer(id_click.clone()));
                    cx.notify();
                }))
                .on_mouse_down(
                    MouseButton::Middle,
                    cx.listener(move |this, _ev, _w, cx| {
                        this.close_viewer(id_mid.clone(), cx);
                        cx.stop_propagation();
                    }),
                )
                .on_mouse_down(
                    MouseButton::Right,
                    cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                        let entries = this.viewer_menu(&id_menu);
                        this.open_menu(ev.position, entries, None, cx);
                        cx.stop_propagation();
                    }),
                )
                .child(
                    div()
                        .id(SharedString::from(format!("viewtabx-{id}")))
                        .size(px(18.))
                        .flex_shrink_0()
                        .rounded(px(4.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .opacity(if is_active { 1.0 } else { 0.0 })
                        .group_hover(group, |s| s.opacity(1.0))
                        .hover(|s| s.bg(colors::BG_HOVER()))
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.close_viewer(id_close.clone(), cx);
                            cx.stop_propagation();
                        }))
                        .child(icon(Icon::X, 11.0, colors::TEXT_MUTED())),
                );
            out.push(tab.into_any_element());
        }
        out
    }

    /// A small icon button in the viewer's header.
    fn viewer_button(
        &self,
        id: String,
        which: Icon,
        tip: &'static str,
        action: impl Fn(&mut Self, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .id(SharedString::from(id))
            .size(px(scale::CONTROL_SM))
            .flex_shrink_0()
            .rounded(px(scale::RADIUS))
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(|s| s.bg(colors::BG_HOVER()))
            .tooltip(tooltip(tip, None))
            .on_click(cx.listener(move |this, _ev, _window, cx| action(this, cx)))
            .child(icon(which, scale::ICON_SM, colors::TEXT_SECONDARY()))
            .into_any_element()
    }

    pub(super) fn render_viewer_pane(&self, id: &str, cx: &mut Context<Self>) -> AnyElement {
        let Some(v) = self.viewer(id) else { return div().size_full().into_any_element() };
        let lines = v.lines.clone();
        let colors_ = v.colors.clone();
        let range = clamp_line_range(v.range, lines.len());
        let digits = lines.len().max(1).to_string().len();
        let gutter_w = digits as f32 * 7.2 + 24.0;
        let title = match v.range {
            Some(r) => format!("{}{}", v.display, file_chips::lines_suffix(r)),
            None => v.display.clone(),
        };

        let mut header = div()
            .h(px(34.))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(6.))
            .pl(px(12.))
            .pr(px(6.))
            .border_b_1()
            .border_color(colors::BORDER_SUBTLE())
            .bg(colors::BG_SURFACE())
            .child(icon(Icon::File, scale::ICON, colors::TEXT_SECONDARY()))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .font_family(MONO_FONT)
                    .text_size(px(12.))
                    .text_color(colors::TEXT_PRIMARY())
                    .child(title),
            )
            .child({
                let full = v.full.clone();
                self.viewer_button(format!("viewcopy-{id}"), Icon::Copy, "Copy path", move |this, cx| this.copy_with_toast(full.clone(), "path", cx), cx)
            });
        // The desktop's own disk: the file is right here to show in its folder.
        let path = v.path.clone();
        header = header.child(self.viewer_button(
            format!("viewreveal-{id}"),
            Icon::Folder,
            "Reveal in folder",
            move |this, cx| {
                if let Err(err) = reveal_in_folder(&path) {
                    this.toast(format!("Could not reveal file: {err}"), true, cx);
                }
            },
            cx,
        ));

        let notice = if v.gone {
            Some("This file isn't there any more. Showing it as it was.".to_string())
        } else if v.truncated {
            Some(format!("Showing the first {} lines.", group_thousands(lines.len())))
        } else {
            None
        };

        let list = uniform_list(SharedString::from(format!("viewer-list-{id}")), lines.len(), move |rows, _window, _cx| {
            rows.map(|i| {
                let n = i + 1;
                let in_range = range.is_some_and(|(a, b)| (a as usize..=b as usize).contains(&n));
                let text = lines[i].clone();
                let highlights: Vec<(Range<usize>, HighlightStyle)> = colors_
                    .get(i)
                    .map(|spans| {
                        spans
                            .iter()
                            .filter(|(r, _)| r.end <= text.len())
                            .map(|(r, c)| (r.clone(), HighlightStyle { color: Some(*c), ..Default::default() }))
                            .collect()
                    })
                    .unwrap_or_default();
                div()
                    .h(px(LINE_H))
                    .flex()
                    .items_center()
                    .whitespace_nowrap()
                    .when(in_range, |d| d.bg(tint(colors::ACCENT_AMBER(), 0.12)))
                    .child(
                        div()
                            .w(px(gutter_w))
                            .h_full()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .justify_end()
                            .pr(px(12.))
                            .when(in_range, |d| d.border_l_2().border_color(colors::ACCENT_AMBER()))
                            .text_color(if in_range { colors::ACCENT_AMBER() } else { colors::TEXT_MUTED() })
                            .child(n.to_string()),
                    )
                    .child(
                        div()
                            .pr(px(16.))
                            .text_color(colors::TEXT_PRIMARY())
                            .child(StyledText::new(text).with_highlights(highlights)),
                    )
            })
            .collect::<Vec<_>>()
        })
        .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
        .with_width_from_item(Some(v.longest))
        .track_scroll(&v.scroll)
        .flex_1()
        .min_h_0()
        .py(px(6.))
        .font_family(MONO_FONT)
        .text_size(px(CODE_SIZE))
        .line_height(px(LINE_H));

        div()
            .size_full()
            .min_w_0()
            .flex()
            .flex_col()
            // The same opaque page as notes and other documents.
            .bg(colors::BG_ELEVATED())
            .child(header)
            .children(notice.map(|n| {
                div()
                    .flex_shrink_0()
                    .px(px(12.))
                    .py(px(6.))
                    .border_b_1()
                    .border_color(colors::BORDER_SUBTLE())
                    .bg(colors::BG_SURFACE())
                    .text_size(px(11.5))
                    .text_color(colors::TEXT_SECONDARY())
                    .child(n)
            }))
            .child(list)
            .into_any_element()
    }
}

/// `12345` → `12,345`.
fn group_thousands(n: usize) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Mirrors packages/protocol/src/file-viewer.test.ts.
    #[test]
    fn line_ranges_parse_like_the_pwa() {
        assert_eq!(parse_line_range(":12"), Some((12, 12)));
        assert_eq!(parse_line_range(":12-40"), Some((12, 40)));
        assert_eq!(parse_line_range("12-40"), Some((12, 40)));
        assert_eq!(parse_line_range("#L7"), Some((7, 7)));
        assert_eq!(parse_line_range("#L12-L40"), Some((12, 40)));
        assert_eq!(parse_line_range("L12-40"), Some((12, 40)));
        assert_eq!(parse_line_range(":12:4"), Some((12, 12)));
        assert_eq!(parse_line_range(":40-12"), Some((12, 40)));
        for bad in ["", ":", ":0", "0-3", ":a", "12-", ":-3", "C:", "12-40-50", ":1234567890"] {
            assert_eq!(parse_line_range(bad), None, "{bad}");
        }
        assert_eq!(clamp_line_range(Some((12, 40)), 100), Some((12, 40)));
        assert_eq!(clamp_line_range(Some((90, 140)), 100), Some((90, 100)));
        assert_eq!(clamp_line_range(Some((101, 140)), 100), None);
        assert_eq!(clamp_line_range(Some((1, 1)), 0), None);
    }

    #[test]
    fn binary_files_are_told_from_text() {
        assert_eq!(sniff_text_encoding("fn main() {\r\n\tprintln!(\"héllo ☕\");\r\n}\n".as_bytes()), TextEncoding::Utf8);
        assert_eq!(sniff_text_encoding(b"\x1b[32mok\x1b[0m\n"), TextEncoding::Utf8);
        assert_eq!(sniff_text_encoding(&[0x63, 0x61, 0x66, 0xe9, 0x0a]), TextEncoding::Utf8);
        assert_eq!(sniff_text_encoding(b"\x89PNG\r\n\x1a\n\0\0\0\r"), TextEncoding::Binary);
        let controls: Vec<u8> = (0..100).map(|i| if i % 3 == 0 { 1 } else { b'A' }).collect();
        assert_eq!(sniff_text_encoding(&controls), TextEncoding::Binary);
        let mut late = vec![b'a'; 9000];
        late[8500] = 0;
        assert_eq!(sniff_text_encoding(&late), TextEncoding::Utf8);
        let utf16 = [0xff, 0xfe, b'h', 0, b'i', 0, b'\n', 0];
        assert_eq!(sniff_text_encoding(&utf16), TextEncoding::Utf16Le);
        assert_eq!(decode_text(&utf16, TextEncoding::Utf16Le), "hi\n");
    }

    #[test]
    fn big_files_show_their_first_lines() {
        assert_eq!(viewer_lines("a\r\nb\rc\n", false, 10), (vec!["a".into(), "b".into(), "c".into()], false));
        assert_eq!(viewer_lines("1\n2\n3\n4", false, 2), (vec!["1".into(), "2".into()], true));
        assert_eq!(viewer_lines("1\n2\n3 partia", true, 10), (vec!["1".into(), "2".into()], true));
        assert_eq!(viewer_lines("only", true, 10), (vec!["only".into()], true));

        let dir = std::env::temp_dir().join(format!("tc-viewer-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let big = dir.join("big.log");
        let line = "x".repeat(99) + "\n";
        std::fs::write(&big, line.repeat(20_000)).unwrap();
        match read_for_viewer(&big).unwrap() {
            ViewerLoad::Text { lines, truncated } => {
                assert_eq!(lines.len(), VIEWER_MAX_LINES);
                assert!(truncated);
            }
            other => panic!("{other:?}"),
        }
        let small = dir.join("small.rs");
        std::fs::write(&small, "fn a() {}\n").unwrap();
        assert_eq!(read_for_viewer(&small).unwrap(), ViewerLoad::Text { lines: vec!["fn a() {}".into()], truncated: false });
        let bin = dir.join("blob.dat");
        std::fs::write(&bin, [0u8, 1, 2, 3, 0xff]).unwrap();
        assert_eq!(read_for_viewer(&bin).unwrap(), ViewerLoad::Binary);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn code_opens_in_the_viewer_and_media_does_not() {
        for p in ["src/app.rs", "README.md", "notes.txt", "Makefile", ".env", "data.csv"] {
            assert!(opens_in_viewer(Path::new(p)), "{p}");
        }
        for p in ["shot.png", "clip.MP4", "song.mp3", "app.exe", "doc.pdf", "pkg.zip"] {
            assert!(!opens_in_viewer(Path::new(p)), "{p}");
        }
        assert_eq!(viewer_lang_hint(Path::new("crates/x/src/main.rs")), "rs");
        assert_eq!(viewer_lang_hint(Path::new("App.TSX")), "tsx");
        assert_eq!(viewer_lang_hint(Path::new(".zshrc")), "bash");
        assert_eq!(viewer_lang_hint(Path::new("Cargo.lock")), "toml");
        assert_eq!(viewer_lang_hint(Path::new("Makefile")), "");
        assert_eq!(group_thousands(10000), "10,000");
        assert_eq!(group_thousands(999), "999");
    }
}
