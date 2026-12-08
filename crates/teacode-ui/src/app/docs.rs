//! Markdown documents as tabs: notes, files and popped-out sections.
//!
//! A section tab *is* the section's pin: opening one pins it for the agent,
//! closing it unpins. Notes live in the session's `notes/` folder and save
//! themselves; any other markdown file opens in place.

use super::*;
use crate::doc::{DocEditor, DocEvent, DocKind, LineElement, LineGeom, LineLook};
use crate::live_md::{self, LineKind, SegKind, StyledLine};
use gpui::{canvas, DispatchPhase, ElementInputHandler, MouseMoveEvent as MoveEv, MouseUpEvent as UpEv, Subscription};

/// Widest a document's text column grows.
const DOC_MAX_W: f32 = 720.0;
/// Least height of a note's page, so a blank note still reads as a page.
const NOTE_MIN_H: f32 = 160.0;
/// What a note's page adds around its text column: the bubble's padding and edge.
const NOTE_CHROME_W: f32 = 14.0 * 2.0 + 2.0;
/// Space above a document's first line.
const DOC_PAD_TOP: f32 = 44.0;

pub(super) struct DocTab {
    pub id: String,
    pub session_id: String,
    pub kind: DocKind,
    pub editor: Entity<DocEditor>,
    /// The pane, drawn as its own cached view that redraws when the editor
    /// changes (typing redraws the document, not the whole workspace).
    pub view: Entity<super::AppRegion>,
    _sub: Subscription,
}

/// The daemon's chat folder (`TEACODE_CHAT_DIR`, else `~/.chat`).
pub(super) fn chat_root() -> Option<PathBuf> {
    std::env::var_os("TEACODE_CHAT_DIR")
        .map(PathBuf::from)
        .or_else(|| crate::util::home_dir().map(|h| h.join(".chat")))
}

fn notes_dir(session_id: &str) -> Option<PathBuf> {
    Some(chat_root()?.join(session_id).join("notes"))
}

fn open_docs_file() -> Option<PathBuf> {
    crate::util::ui_state_file("open-docs.json")
}

fn same_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| p.to_string_lossy().replace('\\', "/").to_lowercase();
    a == b || norm(a) == norm(b)
}

pub(super) fn is_markdown_path(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "md" | "markdown" | "mdx"))
}

/// How a link reads in a document: the decoration drawn around its label
/// and its colours, matching the chat's link pills.
fn link_face(label: &str, target: &str, image: bool) -> (String, String, SpanStyle) {
    let pill = |c: Rgba| SpanStyle {
        color: Some(c.into()),
        background: Some(pill_bg(c).into()),
        weight: Some(FontWeight::MEDIUM),
        ..Default::default()
    };
    if image {
        let pre = if label.is_empty() { "\u{a0}▣ image" } else { "\u{a0}▣ " };
        return (pre.into(), "\u{a0}".into(), pill(colors::ACCENT_BLUE()));
    }
    let spans = crate::markdown::parse_inlines(&format!("[{label}]({target})"), false);
    let span = match spans.into_iter().next() {
        Some(InlineSpan::Bold(inner)) => inner.into_iter().next(),
        s => s,
    };
    match span {
        Some(InlineSpan::ScriptLink { .. }) => ("\u{a0}▶ ".into(), "\u{a0}".into(), pill(colors::ACCENT_AMBER())),
        Some(InlineSpan::PromptScriptLink { .. }) => ("\u{a0}▶ ".into(), " ▾\u{a0}".into(), pill(colors::ACCENT_GREEN())),
        Some(InlineSpan::QuotedReplyLink { .. }) => ("\u{a0}↩ ".into(), "\u{a0}".into(), pill(colors::ACCENT_BLUE())),
        Some(InlineSpan::PromptLink { .. }) => ("\u{a0}✦ ".into(), " ▾\u{a0}".into(), pill(colors::ACCENT_PURPLE())),
        Some(InlineSpan::TabLink { tab_id, .. }) => {
            let (glyph, c) = if tab_id.contains(":browser:") {
                ("🌐", colors::ACCENT_BLUE())
            } else if tab_id.contains(":term:") {
                ("⌘", colors::ACCENT_GREEN())
            } else if tab_id.contains(":sub:") {
                ("✦", colors::ACCENT_AMBER())
            } else if tab_id.contains(":doc:") {
                ("▤", colors::ACCENT_AMBER())
            } else {
                ("💬", colors::ACCENT_AMBER())
            };
            (format!("\u{a0}{glyph} "), "\u{a0}".into(), pill(c))
        }
        _ => (
            String::new(),
            String::new(),
            SpanStyle { color: Some(colors::ACCENT_BLUE().into()), underline: true, ..Default::default() },
        ),
    }
}

fn decorate(label: &str, target: &str, image: bool) -> (String, String) {
    let (pre, post, _) = link_face(label, target, image);
    (pre, post)
}

/// The chat's action for a document link.
fn link_action(label: &str, target: &str) -> LinkAction {
    let spans = crate::markdown::parse_inlines(&format!("[{label}]({target})"), false);
    let span = match spans.into_iter().next() {
        Some(InlineSpan::Bold(inner)) => inner.into_iter().next(),
        s => s,
    };
    match span {
        Some(InlineSpan::ScriptLink { script_path, args, .. }) => LinkAction::RunScript { script_path, args },
        Some(InlineSpan::PromptScriptLink { label, script_path, args_template }) => {
            LinkAction::PromptScript { label, script_path, args_template }
        }
        Some(InlineSpan::QuotedReplyLink { reply_text, .. }) => LinkAction::Reply(reply_text),
        Some(InlineSpan::PromptLink { label, template }) => LinkAction::Prompt { label, template },
        Some(InlineSpan::TabLink { tab_id, .. }) => LinkAction::FocusTab(tab_id),
        _ => LinkAction::Url(target.trim().trim_start_matches('<').trim_end_matches('>').to_string()),
    }
}

fn look(kind: LineKind) -> LineLook {
    let body = LineLook {
        font_size: px(14.5),
        line_height: px(24.),
        color: colors::TEXT_PRIMARY().into(),
        weight: FontWeight::NORMAL,
        mono: false,
    };
    match kind {
        LineKind::Heading(1) => LineLook { font_size: px(25.), line_height: px(34.), weight: FontWeight::SEMIBOLD, ..body },
        LineKind::Heading(2) => LineLook { font_size: px(19.5), line_height: px(28.), weight: FontWeight::SEMIBOLD, ..body },
        LineKind::Heading(3) => LineLook { font_size: px(16.5), line_height: px(25.), weight: FontWeight::SEMIBOLD, ..body },
        LineKind::Heading(_) => LineLook { weight: FontWeight::SEMIBOLD, ..body },
        LineKind::Quote => LineLook { color: colors::TEXT_SECONDARY().into(), ..body },
        LineKind::Task(true) => LineLook { color: colors::TEXT_SECONDARY().into(), ..body },
        LineKind::Table => LineLook { font_size: px(13.), line_height: px(22.), mono: true, ..body },
        _ => body,
    }
}

fn code_look() -> LineLook {
    LineLook {
        font_size: px(13.),
        line_height: px(21.),
        color: gpui::rgb(0xd4d4d8).into(),
        weight: FontWeight::NORMAL,
        mono: true,
    }
}

/// Space above a line, so headings open sections and paragraphs breathe.
fn gap_above(kind: LineKind, first: bool) -> f32 {
    if first {
        return 0.0;
    }
    match kind {
        LineKind::Heading(1) => 18.0,
        LineKind::Heading(2) => 14.0,
        LineKind::Heading(_) => 10.0,
        _ => 0.0,
    }
}

/// One thing in a document's column, in order.
enum Piece {
    Line {
        src: Range<usize>,
        styled: Rc<StyledLine>,
        look: LineLook,
        overrides: Vec<(Range<usize>, SpanStyle)>,
        caret: Option<usize>,
        selection: Option<Range<usize>>,
        gap: f32,
        quote: bool,
        code: Option<(bool, bool)>,
        placeholder: Option<SharedString>,
        row: Option<u64>,
    },
    Widget {
        src: Range<usize>,
        kind: SegKind,
        body: String,
        row: Option<u64>,
    },
    /// Rows far off screen, as one block of their last drawn height.
    Gap(Pixels),
}

/// The part of a document's column worth laying out, in column coordinates,
/// and the column's width (row heights hold only at the width they were drawn).
#[derive(Clone, Copy)]
struct Viewport {
    top: Pixels,
    bottom: Pixels,
    width: u32,
}

/// Rows past the viewport become one spacer, when their height is known.
struct Culler {
    view: Option<Viewport>,
    /// Column y of the next row.
    y: Pixels,
    gap: Pixels,
}

impl Culler {
    /// The key a row's height is kept under: its source and state, at this width.
    fn key(&self, parts: impl Hash) -> Option<u64> {
        let view = self.view?;
        let mut h = DefaultHasher::new();
        view.width.hash(&mut h);
        parts.hash(&mut h);
        Some(h.finish())
    }

    /// Whether the row (of height `known`, if drawn before) can be skipped; a
    /// skipped row joins the pending gap. `keep` rows are always drawn.
    fn skip(&mut self, known: Option<Pixels>, keep: bool) -> bool {
        let Some(view) = self.view else { return false };
        let Some(h) = known else {
            self.y += px(24.);
            return false;
        };
        let off = self.y + h < view.top || self.y > view.bottom;
        self.y += h;
        if off && !keep {
            self.gap += h;
        }
        off && !keep
    }

    fn flush(&mut self, out: &mut Vec<Piece>) {
        if self.gap > px(0.) {
            out.push(Piece::Gap(std::mem::replace(&mut self.gap, px(0.))));
        }
    }
}

impl TeaCodeApp {
    // -----------------------------------------------------------------------
    // Opening & closing
    // -----------------------------------------------------------------------

    pub(super) fn doc(&self, id: &str) -> Option<&DocTab> {
        self.docs.iter().find(|d| d.id == id)
    }

    fn session_docs(&self, sid: &str) -> impl Iterator<Item = &DocTab> {
        let sid = sid.to_string();
        self.docs.iter().filter(move |d| d.session_id == sid)
    }

    /// The open tab of a popped-out section, by its display path.
    pub(super) fn section_doc(&self, display_path: &str) -> Option<String> {
        let sid = self.active_session_id.clone()?;
        self.docs
            .iter()
            .find(|d| d.session_id == sid && matches!(&d.kind, DocKind::Section { display_path: p } if p == display_path))
            .map(|d| d.id.clone())
    }

    fn find_doc_by_path(&self, sid: &str, path: &Path, cx: &App) -> Option<String> {
        self.session_docs(sid)
            .find(|d| d.editor.read(cx).path.as_deref().is_some_and(|p| same_path(p, path)))
            .map(|d| d.id.clone())
    }

    fn adopt_doc(&mut self, sid: String, editor: Entity<DocEditor>, cx: &mut Context<Self>) -> String {
        let id = editor.read(cx).id.clone();
        let kind = editor.read(cx).kind.clone();
        let doc_id = id.clone();
        let sub = cx.subscribe(&editor, move |this, _ed, ev: &DocEvent, cx| match ev {
            DocEvent::FollowLink { label, target, image, anchor } => {
                this.follow_doc_link(&doc_id, label.clone(), target.clone(), *image, *anchor, cx);
            }
            // The focused doc's view redraws on the editor's own notify, and
            // the title bar (its tab's dirty mark) with it. A doc saved while
            // out of view (save all) needs the app to redraw its tab.
            DocEvent::Saved { new_file } => {
                if *new_file {
                    this.persist_open_docs(cx);
                }
                if this.focused_doc.as_deref() != Some(doc_id.as_str()) {
                    cx.notify();
                }
            }
            DocEvent::SaveFailed(msg) => this.toast(msg.clone(), true, cx),
        });
        let app = cx.entity();
        let pane_id = id.clone();
        let view = cx.new(|cx| {
            let mut region = super::AppRegion::new(&app, move |this, _window, cx| this.render_doc_pane(&pane_id, cx), cx);
            region.follow(&editor, cx);
            region
        });
        self.docs.push(DocTab { id: id.clone(), session_id: sid, kind, editor, view, _sub: sub });
        id
    }

    fn next_doc_id(&mut self) -> String {
        self.next_doc += 1;
        format!("d{}", self.next_doc)
    }

    /// Shows a document: beside the conversation, or as the focused tab.
    fn show_doc(&mut self, id: &str, beside: bool, focus: bool, cx: &mut Context<Self>) {
        let tab = ActiveTab::Doc(id.to_string());
        if beside {
            self.open_beside(tab, cx);
        } else {
            self.active_tab = Some(tab);
        }
        if focus {
            self.pending_doc_focus = Some(id.to_string());
        }
        cx.notify();
    }

    /// Opens a markdown file (or focuses it if it's already open).
    pub(super) fn open_doc_path(&mut self, path: PathBuf, beside: bool, cx: &mut Context<Self>) -> Option<String> {
        let Some(sid) = self.active_session_id.clone() else {
            self.toast("Open a session first", false, cx);
            return None;
        };
        self.open_doc_in(&sid, path, beside, cx).map_err(|e| self.toast(e, true, cx)).ok()
    }

    /// Opens a markdown file in a session's tabs; it's shown if that session is.
    pub(super) fn open_doc_in(&mut self, sid: &str, path: PathBuf, beside: bool, cx: &mut Context<Self>) -> Result<String, String> {
        let visible = self.is_active(sid);
        if let Some(id) = self.find_doc_by_path(sid, &path, cx) {
            if visible {
                self.show_doc(&id, beside, true, cx);
            }
            return Ok(id);
        }
        let sid = sid.to_string();
        let in_notes = notes_dir(&sid).is_some_and(|n| path.parent().is_some_and(|p| same_path(p, &n)));
        let section = self.section_for_path(&sid, &path);
        let kind = match &section {
            Some(display_path) => DocKind::Section { display_path: display_path.clone() },
            None if in_notes => DocKind::Note,
            None => DocKind::File,
        };
        let editor = self.load_doc(kind, path.clone(), cx).map_err(|e| {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            format!("Couldn't open {name}: {e}")
        })?;
        let id = self.adopt_doc(sid.clone(), editor, cx);
        if let Some(display_path) = section {
            self.pin_section_rpc(&sid, &display_path, true);
        }
        if visible {
            self.show_doc(&id, beside, true, cx);
        }
        self.persist_open_docs(cx);
        Ok(id)
    }

    fn load_doc(&mut self, kind: DocKind, path: PathBuf, cx: &mut Context<Self>) -> std::io::Result<Entity<DocEditor>> {
        let raw = std::fs::read_to_string(&path)?;
        let id = self.next_doc_id();
        Ok(cx.new(move |cx| DocEditor::open(id, kind, path, raw, cx)))
    }

    /// Ctrl+Shift+N: a fresh note beside the conversation.
    pub(super) fn new_note(&mut self, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else {
            self.toast("Open a session first", false, cx);
            return;
        };
        let Some(dir) = notes_dir(&sid) else { return };
        let id = self.next_doc_id();
        let editor = cx.new(|cx| DocEditor::new_note(id, dir, cx));
        let id = self.adopt_doc(sid, editor, cx);
        self.show_doc(&id, true, true, cx);
    }

    /// The section (by display path) a file is, if it's one of this session's responses.
    fn section_for_path(&self, sid: &str, path: &Path) -> Option<String> {
        let detail = self.session_details.get(sid)?;
        detail
            .sections
            .iter()
            .chain(detail.subagents.iter().flat_map(|s| s.sections.iter()))
            .find(|s| same_path(&crate::util::expand_tilde(&s.path), path) || same_path(&crate::util::expand_tilde(&s.display_path), path))
            .map(|s| s.display_path.clone())
    }

    fn section_file(&self, display_path: &str) -> Option<PathBuf> {
        let detail = self.active_detail()?;
        let sec = detail
            .sections
            .iter()
            .chain(detail.subagents.iter().flat_map(|s| s.sections.iter()))
            .find(|s| s.display_path == display_path || s.path == display_path)?;
        let p = crate::util::expand_tilde(&sec.path);
        Some(if p.is_absolute() { p } else { crate::util::expand_tilde(&sec.display_path) })
    }

    fn pin_section_rpc(&self, sid: &str, display_path: &str, pin: bool) {
        let method = if pin { "section.pin" } else { "section.unpin" };
        self.client.call(method, method, json!({ "sessionId": sid, "sectionPath": display_path }));
    }

    /// The pin button and "Pop out section": the section opens as a tab beside
    /// the chat (and the agent hears it was pinned); again closes it.
    pub(super) fn set_pinned(&mut self, display_path: String, pin: bool, cx: &mut Context<Self>) {
        match (pin, self.section_doc(&display_path)) {
            (true, Some(id)) => self.show_doc(&id, true, false, cx),
            (true, None) => {
                if let Some(path) = self.section_file(&display_path) {
                    if let Some(id) = self.open_doc_path(path, true, cx) {
                        // Reading, not writing: leave focus with the conversation.
                        if self.pending_doc_focus.as_deref() == Some(id.as_str()) {
                            self.pending_doc_focus = None;
                        }
                    }
                }
            }
            (false, Some(id)) => self.close_doc(id, cx),
            (false, None) => {
                if let Some(sid) = self.active_session_id.clone() {
                    self.pin_section_rpc(&sid, &display_path, false);
                }
            }
        }
    }

    /// Opens tabs for sections the daemon has pinned and restores this
    /// session's notes and files from last time.
    pub(super) fn sync_session_docs(&mut self, sid: &str, cx: &mut Context<Self>) {
        if !self.is_active(sid) {
            return;
        }
        if self.docs_restored.insert(sid.to_string()) {
            for p in load_open_docs(sid) {
                if p.is_file() && self.find_doc_by_path(sid, &p, cx).is_none() {
                    let kind = if notes_dir(sid).is_some_and(|n| p.parent().is_some_and(|d| same_path(d, &n))) {
                        DocKind::Note
                    } else {
                        DocKind::File
                    };
                    if let Ok(editor) = self.load_doc(kind, p, cx) {
                        self.adopt_doc(sid.to_string(), editor, cx);
                    }
                }
            }
        }
        let pinned = self.session_details.get(sid).map(|d| d.pinned_sections.clone()).unwrap_or_default();
        for display_path in pinned {
            if self.section_doc(&display_path).is_none() {
                if let Some(path) = self.section_file(&display_path).filter(|p| p.is_file()) {
                    let kind = DocKind::Section { display_path };
                    if let Ok(editor) = self.load_doc(kind, path, cx) {
                        self.adopt_doc(sid.to_string(), editor, cx);
                    }
                }
            }
        }
    }

    /// The daemon says a section was pinned or unpinned (by us, or the agent).
    pub(super) fn on_section_pinned(&mut self, sid: &str, display_path: String, pinned: bool, cx: &mut Context<Self>) {
        if !self.is_active(sid) {
            return;
        }
        match (pinned, self.section_doc(&display_path)) {
            (true, None) => self.sync_session_docs(sid, cx),
            (false, Some(id)) => self.remove_doc(&id, cx),
            _ => {}
        }
    }

    /// Ctrl+W and the tab's ×: saves, unpins a section, and closes.
    pub(super) fn close_doc(&mut self, id: String, cx: &mut Context<Self>) {
        let Some(doc) = self.doc(&id) else { return };
        let editor = doc.editor.clone();
        editor.update(cx, |e, cx| {
            e.save_now(cx);
        });
        let sid = doc.session_id.clone();
        if let DocKind::Section { display_path } = editor.read(cx).kind.clone() {
            self.pin_section_rpc(&sid, &display_path, false);
        }
        self.remove_doc(&id, cx);
    }

    fn remove_doc(&mut self, id: &str, cx: &mut Context<Self>) {
        let (ic, _, title) = self.doc_face(id, cx);
        self.drop_ghost_tab_as(format!("doc:{id}"), Some((ic, title)));
        let order = self.tab_order.borrow().clone();
        self.docs.retain(|d| d.id != id);
        if self.active_tab == Some(ActiveTab::Doc(id.to_string())) {
            // Land on the tab to the left, as closing a tab usually does.
            let key = format!("doc:{id}");
            let ix = order.iter().position(|k| *k == key).unwrap_or(0);
            self.active_tab = order[..ix].iter().rev().find_map(|k| self.tab_from_key(k)).or(Some(ActiveTab::Chat));
        }
        self.persist_open_docs(cx);
        cx.notify();
    }

    /// Flushes pending edits and catches up with changes made on disk.
    pub(super) fn tick_docs(&mut self, cx: &mut Context<Self>) {
        for d in &self.docs {
            d.editor.update(cx, |e, cx| e.poll_disk(cx));
        }
    }

    /// Writes every open document now (before sending, or quitting).
    pub(super) fn save_all_docs(&mut self, cx: &mut Context<Self>) {
        for d in &self.docs {
            d.editor.update(cx, |e, cx| {
                e.save_now(cx);
            });
        }
    }

    fn persist_open_docs(&self, cx: &App) {
        let Some(file) = open_docs_file() else { return };
        let mut all: HashMap<String, Vec<String>> = std::fs::read_to_string(&file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let mut sids: Vec<String> = self.docs.iter().map(|d| d.session_id.clone()).collect();
        sids.extend(self.docs_restored.iter().cloned());
        sids.sort();
        sids.dedup();
        for sid in sids {
            let paths: Vec<String> = self
                .session_docs(&sid)
                .filter_map(|d| {
                    let e = d.editor.read(cx);
                    (!matches!(e.kind, DocKind::Section { .. })).then(|| e.path.as_ref().map(|p| p.to_string_lossy().into_owned())).flatten()
                })
                .collect();
            if paths.is_empty() {
                all.remove(&sid);
            } else {
                all.insert(sid, paths);
            }
        }
        if let Ok(s) = serde_json::to_string_pretty(&all) {
            let _ = std::fs::write(file, s);
        }
    }

    // -----------------------------------------------------------------------
    // Links
    // -----------------------------------------------------------------------

    fn follow_doc_link(&mut self, doc_id: &str, label: String, target: String, image: bool, anchor: Point<Pixels>, cx: &mut Context<Self>) {
        let base = self.doc(doc_id).and_then(|d| d.editor.read(cx).path.clone()).and_then(|p| p.parent().map(Path::to_path_buf));
        let action = if image { LinkAction::Url(target.trim().trim_start_matches('<').trim_end_matches('>').to_string()) } else { link_action(&label, &target) };
        let LinkAction::Url(url) = action else {
            self.run_link(action, None, Some(anchor), cx);
            return;
        };
        let lower = url.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:") {
            cx.open_url(&url);
            return;
        }
        let Some(raw) = strip_file_url_to_path_str(&url) else { return };
        let path = {
            let p = crate::util::expand_tilde(&raw);
            match (&base, p.is_absolute()) {
                (Some(b), false) => b.join(raw.trim_start_matches("./")),
                _ => p,
            }
        };
        if !crate::util::is_non_local(&path) && path.is_file() {
            if is_markdown_path(&path) {
                self.open_doc_path(path, false, cx);
            } else if is_image_extension(&path) {
                let title = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                self.open_image_lightbox(path, title, None, cx);
            } else if let Err(e) = open_path_external(&path) {
                self.toast(format!("Could not open file: {e}"), true, cx);
            }
        } else if let Some((sub, sec)) = self.find_target_section(&url) {
            self.jump_to_section(sub, sec, cx);
        } else {
            self.toast(format!("Nothing at {url}"), false, cx);
        }
    }

    // -----------------------------------------------------------------------
    // Rendering
    // -----------------------------------------------------------------------

    /// Run once per frame, with the window: which document has focus.
    pub(super) fn sync_doc_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(id) = self.pending_doc_focus.take() {
            match self.doc(&id) {
                Some(d) => {
                    let h = d.editor.read(cx).focus_handle.clone();
                    h.focus(window, cx);
                }
                None => {}
            }
        }
        self.focused_doc = self
            .docs
            .iter()
            .find(|d| d.editor.read(cx).focus_handle.is_focused(window))
            .map(|d| d.id.clone());
    }

    pub(super) fn doc_face(&self, id: &str, cx: &App) -> (Icon, Rgba, String) {
        match self.doc(id) {
            Some(d) => {
                let e = d.editor.read(cx);
                let color = match e.kind {
                    DocKind::Section { .. } => colors::ACCENT_AMBER(),
                    DocKind::Note => colors::ACCENT_LEAF(),
                    DocKind::File => colors::TEXT_SECONDARY(),
                };
                (Icon::FileText, color, e.title())
            }
            None => (Icon::FileText, colors::TEXT_MUTED(), "Document".into()),
        }
    }

    /// Lays a document out as lines and widgets.
    fn doc_pieces(&self, editor: &DocEditor, focused: bool, view: Option<Viewport>) -> Vec<Piece> {
        let text = editor.text();
        let (lines, segs) = editor.structure();
        let sel = editor.ed.sel.clone();
        let cursor = editor.ed.cursor();
        let touches = |r: &Range<usize>| focused && sel.start <= r.end && sel.end >= r.start;
        let blank_note = editor.kind == DocKind::Note && editor.is_blank() && lines.len() <= 1;

        let mut out = Vec::with_capacity(lines.len());
        let mut cull = Culler { view, y: px(0.), gap: px(0.) };
        // The caret's row is always drawn: moving, revealing and IME all ask where it is.
        let has_caret = |r: &Range<usize>| cursor >= r.start && cursor <= r.end;
        let push_line = |out: &mut Vec<Piece>, src: Range<usize>, styled: Rc<StyledLine>, look: LineLook, code: Option<(bool, bool)>, first: bool, row: Option<u64>| {
            let active = touches(&src);
            let caret = (focused && cursor >= src.start && cursor <= src.end && sel.is_empty())
                .then(|| styled.map.to_disp(cursor - src.start));
            let selection = (!sel.is_empty() && sel.start <= src.end && sel.end > src.start).then(|| {
                let a = styled.map.to_disp(sel.start.max(src.start) - src.start);
                let b = if sel.end > src.end { styled.display.len() + 1 } else { styled.map.to_disp(sel.end - src.start) };
                a..b
            });
            let caret = caret.or_else(|| (focused && !sel.is_empty() && cursor >= src.start && cursor <= src.end).then(|| styled.map.to_disp(cursor - src.start)));
            let overrides = if active || code.is_some() {
                Vec::new()
            } else {
                styled
                    .links
                    .iter()
                    .map(|l| (l.disp.clone(), link_face(&l.label, &l.target, l.image).2))
                    .collect()
            };
            out.push(Piece::Line {
                gap: if code.is_some() { 0.0 } else { gap_above(styled.kind, first) },
                quote: styled.kind == LineKind::Quote,
                src,
                styled,
                look,
                overrides,
                caret,
                selection,
                code,
                placeholder: None,
                row,
            });
        };

        for seg in segs.iter() {
            let src = lines[seg.lines.start].start..lines[seg.lines.end - 1].end;
            let widget = match &seg.kind {
                SegKind::Line => None,
                SegKind::Fence { closed: true, .. } | SegKind::Svg | SegKind::Image { .. } if !touches(&src) => Some(()),
                _ => None,
            };
            if widget.is_some() {
                let row = cull.key(("widget", &text[src.clone()]));
                if cull.skip(row.and_then(|k| editor.row_height(k)), has_caret(&src)) {
                    continue;
                }
                cull.flush(&mut out);
                let body = match &seg.kind {
                    SegKind::Fence { .. } => {
                        let inner_start = lines[seg.lines.start].end + 1;
                        let inner_end = if seg.lines.len() >= 2 { lines[seg.lines.end - 1].start } else { inner_start };
                        text.get(inner_start..inner_end.max(inner_start)).unwrap_or("").trim_end_matches('\n').to_string()
                    }
                    _ => text[src.clone()].to_string(),
                };
                out.push(Piece::Widget { src, kind: seg.kind.clone(), body, row });
                continue;
            }
            let is_code = matches!(seg.kind, SegKind::Fence { .. } | SegKind::Svg);
            let n = seg.lines.len();
            for (k, li) in seg.lines.clone().enumerate() {
                let r = lines[li].clone();
                let line = &text[r.clone()];
                if is_code {
                    let delim = matches!(seg.kind, SegKind::Fence { .. }) && (k == 0 || (k == n - 1 && n > 1));
                    let edges = (k == 0, k == n - 1);
                    let row = cull.key(("code", line, delim, edges));
                    if cull.skip(row.and_then(|k| editor.row_height(k)), has_caret(&r)) {
                        continue;
                    }
                    cull.flush(&mut out);
                    let styled = Rc::new(live_md::plain_line(line, if delim { live_md::MARKER } else { 0 }));
                    push_line(&mut out, r, styled, code_look(), Some(edges), false, row);
                } else {
                    let prev_blank = li == 0 || text[lines[li - 1].clone()].trim().is_empty();
                    let active = touches(&r);
                    let row = cull.key(("line", line, active, prev_blank, li == 0));
                    if cull.skip(row.and_then(|k| editor.row_height(k)), has_caret(&r)) {
                        continue;
                    }
                    cull.flush(&mut out);
                    let styled = editor.styled(line, active, prev_blank, &decorate);
                    let lk = look(styled.kind);
                    push_line(&mut out, r, styled, lk, None, li == 0, row);
                }
            }
        }
        cull.flush(&mut out);
        if blank_note {
            if let Some(Piece::Line { placeholder, look: lk, .. }) = out.first_mut() {
                *placeholder = Some("Untitled".into());
                *lk = look(LineKind::Heading(1));
            }
        }
        out
    }

    pub(super) fn render_doc_pane(&self, id: &str, cx: &mut Context<Self>) -> AnyElement {
        let Some(doc) = self.doc(id) else {
            return div().size_full().into_any_element();
        };
        let editor = doc.editor.clone();
        let sid = doc.session_id.clone();
        let focused = self.focused_doc.as_deref() == Some(id);
        // Lay out what's within a screen of the viewport (as of the last frame);
        // the rest is spacers. Until the pane has a size, everything is drawn.
        let viewport = {
            let e = editor.read(cx);
            let view = e.scroll.bounds();
            let scroll_w = f32::from(view.size.width);
            let view_h = view.size.height;
            (scroll_w > 80.0 && view_h > px(0.)).then(|| {
                let col_w = (scroll_w - 96.0).min(DOC_MAX_W);
                let top = -e.scroll.offset().y - px(DOC_PAD_TOP);
                Viewport { top: top - view_h, bottom: top + view_h * 2., width: col_w.to_bits() }
            })
        };
        let (pieces, focus, scroll, bar, smooth, doc_path) = {
            let e = editor.read(cx);
            e.geoms.borrow_mut().clear();
            (
                self.doc_pieces(e, focused, viewport),
                e.focus_handle.clone(),
                e.scroll.clone(),
                e.bar.clone(),
                e.smooth.clone(),
                e.path.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            )
        };

        let mut children: Vec<AnyElement> = Vec::with_capacity(pieces.len());
        for piece in pieces {
            match piece {
                Piece::Line { src, styled, look, overrides, caret, selection, gap, quote, code, placeholder, row } => {
                    // What the row adds around the text: its gap and a code block's padding.
                    let extra = gap
                        + code.map_or(0., |(first, last)| (if first { 8. } else { 0. }) + (if last { 8. } else { 0. }));
                    let row = row.map(|k| (k, px(extra)));
                    let el = LineElement::new(editor.clone(), src, styled, look, overrides, placeholder, caret, selection, focused, row);
                    let row = div().w_full().min_w_0().flex_shrink_0().pt(px(gap));
                    let row = match code {
                        Some((first, last)) => row.child(
                            div()
                                .w_full()
                                .px(px(14.))
                                .when(first, |d| d.pt(px(8.)).rounded_t(px(8.)))
                                .when(last, |d| d.pb(px(8.)).rounded_b(px(8.)))
                                .bg(colors::BG_ELEVATED())
                                .child(el),
                        ),
                        None if quote => row.child(
                            div().w_full().pl(px(14.)).border_l_2().border_color(colors::BORDER_STRONG()).child(el),
                        ),
                        None => row.child(el),
                    };
                    children.push(row.into_any_element());
                }
                Piece::Widget { src, kind, body, row } => {
                    children.push(self.render_doc_widget(&editor, id, &sid, &doc_path, src, kind, body, row, cx));
                }
                Piece::Gap(h) => children.push(div().w_full().flex_shrink_0().h(h).into_any_element()),
            }
        }

        // The caret stays in view as you type and move.
        let reveal = {
            let editor = editor.clone();
            let scroll = scroll.clone();
            canvas(
                move |_, window, cx| {
                    let e = editor.read(cx);
                    if !e.reveal_cursor.replace(false) {
                        return;
                    }
                    let Some((p, lh)) = e.point_for_index(e.ed.cursor()) else { return };
                    let view = scroll.bounds();
                    let margin = px(36.);
                    let mut off = scroll.offset();
                    if p.y < view.top() + margin {
                        off.y += view.top() + margin - p.y;
                    } else if p.y + lh > view.bottom() - margin {
                        off.y -= p.y + lh - (view.bottom() - margin);
                    } else {
                        return;
                    }
                    off.y = off.y.min(px(0.)).max(-scroll.max_offset().y);
                    scroll.set_offset(off);
                    window.request_animation_frame();
                },
                |_, _, _, _| {},
            )
            .w_full()
            .h_0()
        };

        // Keyboard text input (IME included) and drag selection.
        let plumbing = {
            let editor = editor.clone();
            let focus = focus.clone();
            let scroll = scroll.clone();
            canvas(
                |_, _, _| {},
                move |bounds, _, window, cx| {
                    window.handle_input(&focus, ElementInputHandler::new(bounds, editor.clone()), cx);
                    let ed = editor.clone();
                    let sc = scroll.clone();
                    window.on_mouse_event(move |ev: &MoveEv, phase, window, cx| {
                        if phase != DispatchPhase::Bubble || !ed.read(cx).selecting {
                            return;
                        }
                        if ev.pressed_button != Some(MouseButton::Left) {
                            ed.update(cx, |e, _| e.selecting = false);
                            return;
                        }
                        // Past the top or bottom edge, the document scrolls along.
                        let view = sc.bounds();
                        let mut off = sc.offset();
                        if ev.position.y < view.top() {
                            off.y = (off.y + (view.top() - ev.position.y).min(px(40.))).min(px(0.));
                            sc.set_offset(off);
                        } else if ev.position.y > view.bottom() {
                            off.y = (off.y - (ev.position.y - view.bottom()).min(px(40.))).max(-sc.max_offset().y);
                            sc.set_offset(off);
                        }
                        ed.update(cx, |e, cx| e.drag_to(ev.position, cx));
                        window.refresh();
                    });
                    let ed = editor.clone();
                    window.on_mouse_event(move |_: &UpEv, phase, _, cx| {
                        if phase == DispatchPhase::Bubble && ed.read(cx).selecting {
                            ed.update(cx, |e, _| e.selecting = false);
                        }
                    });
                },
            )
            .absolute()
            .size_full()
        };

        let scroll_w = f32::from(scroll.bounds().size.width);
        let col_w = (scroll_w > 80.0).then(|| px((scroll_w - 96.0).min(DOC_MAX_W)));
        let key_editor = editor.clone();
        let mouse_editor = editor.clone();
        let right_editor = editor.clone();
        let doc_id = id.to_string();
        let is_note = editor.read(cx).kind == DocKind::Note;
        let column = div()
            .relative()
            .when_some(col_w, |d, w| d.w(w))
            .when(col_w.is_none() && !is_note, |d| d.w_full().max_w(px(DOC_MAX_W)).px(px(48.)))
            .when(col_w.is_none() && is_note, |d| d.w_full())
            .min_w_0()
            .flex()
            .flex_col()
            .children(children)
            .child(reveal);
        // A note is a page of its own: the fill, edge, radius and padding of a sent message's bubble.
        let page = if is_note {
            div()
                .min_w_0()
                .min_h(px(NOTE_MIN_H))
                .px(px(14.))
                .py(px(10.))
                .rounded(px(10.))
                .bg(sent_bubble_bg())
                .border_1()
                .border_color(sent_bubble_border())
                .when_some(col_w, |d, w| d.w(w + px(NOTE_CHROME_W)))
                .when(col_w.is_none(), |d| d.w_full().max_w(px(DOC_MAX_W + NOTE_CHROME_W)))
                .child(column)
        } else {
            column
        };

        div()
            .id(SharedString::from(format!("doc-pane-{id}")))
            .relative()
            .size_full()
            .min_w_0()
            .track_focus(&focus)
            .key_context("Doc")
            .on_key_down(move |ev: &KeyDownEvent, window, cx| {
                if key_editor.update(cx, |e, cx| e.key_down(ev, window, cx)) {
                    cx.stop_propagation();
                }
            })
            .on_mouse_down(MouseButton::Left, move |ev: &MouseDownEvent, window, cx| {
                if mouse_editor.update(cx, |e, cx| e.mouse_down(ev, window, cx)) {
                    cx.stop_propagation();
                }
            })
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    right_editor.update(cx, |e, cx| e.mouse_down(ev, window, cx));
                    this.open_doc_menu(&doc_id, ev.position, cx);
                    cx.stop_propagation();
                }),
            )
            .child(
                div()
                    .id(SharedString::from(format!("doc-scroll-{id}")))
                    .size_full()
                    .overflow_y_scroll()
                    .scroll_with(&scroll, &smooth)
                    .cursor_text()
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .flex_col()
                            .items_center()
                            .pt(px(DOC_PAD_TOP))
                            .pb(px(160.))
                            .child(page),
                    ),
            )
            .child(plumbing)
            .child(scrollbar(scroll, bar))
            .into_any_element()
    }

    /// A visual card, code block, SVG or image, with a pencil in the margin
    /// that turns it back into source.
    #[allow(clippy::too_many_arguments)]
    fn render_doc_widget(
        &self,
        editor: &Entity<DocEditor>,
        doc_id: &str,
        sid: &str,
        doc_path: &str,
        src: Range<usize>,
        kind: SegKind,
        body: String,
        row: Option<u64>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let key = format!("doc:{doc_id}:{}", src.start);
        let inner = match &kind {
            SegKind::Fence { lang, .. } if lang.eq_ignore_ascii_case("visual") => {
                self.render_visual_block(sid, doc_path, key.clone(), GROUP_POPOUT, &body, cx)
            }
            SegKind::Fence { lang, .. } => self.render_code_block(sid, key.clone(), GROUP_POPOUT, lang, &body, cx),
            SegKind::Svg => self.render_inline_svg(&key, &body, cx),
            SegKind::Image { alt, src: url } => self.render_markdown_image(sid, doc_path, &key, alt, url, None, cx),
            SegKind::Line => div().into_any_element(),
        };
        let group = SharedString::from(format!("docw-{key}"));
        let reg = {
            let editor = editor.clone();
            let src = src.clone();
            canvas(
                move |bounds, _, cx| {
                    let e = editor.read(cx);
                    e.geoms.borrow_mut().push(LineGeom { src: src.clone(), bounds, text: None });
                    if let Some(key) = row {
                        e.set_row_height(key, bounds.size.height);
                    }
                },
                |_, _, _, _| {},
            )
            .absolute()
            .size_full()
        };
        let edit_editor = editor.clone();
        let at = src.start;
        div()
            .id(SharedString::from(format!("docw-{key}")))
            .group(group.clone())
            .relative()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .py(px(6.))
            .cursor_default()
            .child(reg)
            .child(inner)
            .child(
                div()
                    .absolute()
                    .top(px(8.))
                    .left(px(-34.))
                    .opacity(0.0)
                    .group_hover(group, |s| s.opacity(1.0))
                    .child(
                        icon_button(SharedString::from(format!("docw-edit-{key}")), Icon::PencilSimple, 13.0)
                            .tooltip(tooltip("Edit source", None))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(move |_, window, cx| {
                                edit_editor.update(cx, |e, cx| e.edit_at(at, window, cx));
                            }),
                    ),
            )
            .into_any_element()
    }

    fn open_doc_menu(&mut self, id: &str, position: Point<Pixels>, cx: &mut Context<Self>) {
        let Some(doc) = self.doc(id) else { return };
        let e = doc.editor.read(cx);
        let has_sel = !e.ed.sel.is_empty();
        let path = e.path.clone();
        let entries = vec![
            disabled_if(item("Cut", Some("Ctrl+X"), MenuAction::DocEdit(id.into(), DocOp::Cut)), !has_sel),
            disabled_if(item("Copy", Some("Ctrl+C"), MenuAction::DocEdit(id.into(), DocOp::Copy)), !has_sel),
            item("Paste", Some("Ctrl+V"), MenuAction::DocEdit(id.into(), DocOp::Paste)),
            MenuEntry::Separator,
            item("Select All", Some("Ctrl+A"), MenuAction::DocEdit(id.into(), DocOp::SelectAll)),
        ];
        let mut entries = entries;
        if let Some(p) = path {
            entries.push(MenuEntry::Separator);
            if let Some((a, b)) = e.selected_line_numbers() {
                let what = if a == b { format!("Mention line {a} in chat") } else { format!("Mention lines {a}\u{2013}{b} in chat") };
                entries.push(item(what, Some("Ctrl+L"), MenuAction::MentionFileLines(p.clone(), (a, b))));
            }
            entries.push(item("Mention file in chat", if has_sel { None } else { Some("Ctrl+L") }, MenuAction::MentionFile(p.clone())));
            entries.push(item("Copy path", None, MenuAction::CopyText(p.to_string_lossy().into_owned(), "path")));
            entries.push(item("Reveal in folder", None, MenuAction::RevealInFolder(p)));
        }
        self.open_menu(position, entries, None, cx);
    }

    pub(super) fn doc_edit(&mut self, id: &str, op: DocOp, window: &mut Window, cx: &mut Context<Self>) {
        let Some(doc) = self.doc(id) else { return };
        let editor = doc.editor.clone();
        let h = editor.read(cx).focus_handle.clone();
        h.focus(window, cx);
        editor.update(cx, |e, cx| match op {
            DocOp::Cut => e.cut(cx),
            DocOp::Copy => e.copy(cx),
            DocOp::Paste => e.paste(cx),
            DocOp::SelectAll => e.select_all(cx),
        });
    }

    /// Doc tabs for the strip, after the subagents.
    pub(super) fn render_doc_tabs(&self, active_sid: &str, present: &[String], cx: &mut Context<Self>) -> Vec<AnyElement> {
        let mut out = Vec::new();
        for d in self.session_docs(active_sid) {
            let id = d.id.clone();
            let me = ActiveTab::Doc(id.clone());
            let is_active = self.active_tab.as_ref() == Some(&me);
            let (ic, color, title) = self.doc_face(&id, cx);
            let e = d.editor.read(cx);
            let dirty = e.is_dirty() && e.path.is_some();
            let where_ = match (&e.kind, &e.path) {
                (DocKind::Section { display_path }, _) => display_path.clone(),
                (_, Some(p)) => p.to_string_lossy().into_owned(),
                _ => "New note".into(),
            };
            let tab_id = me.tab_id(active_sid);
            let key = format!("doc:{id}");
            out.extend(self.ghosts_before(Some(&key), present));
            let group = SharedString::from(format!("doctab-g-{id}"));
            let tile_menu = self.tile_menu_entries(&me);
            let path = e.path.clone();
            let (id_click, id_mid, id_menu, id_close) = (id.clone(), id.clone(), id.clone(), id.clone());
            let tab = self
                .draggable(
                    self.raise_tab(
                        &key,
                        tab_item(
                            SharedString::from(format!("doctab-{id}")),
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
                .tooltip(tooltip(format!("{where_} [{tab_id}]"), None))
                .group(group.clone())
                .on_click(cx.listener(move |this, _ev, _w, cx| {
                    this.active_tab = Some(ActiveTab::Doc(id_click.clone()));
                    this.pending_doc_focus = Some(id_click.clone());
                    cx.notify();
                }))
                .on_mouse_down(
                    MouseButton::Middle,
                    cx.listener(move |this, _ev, _w, cx| {
                        this.close_doc(id_mid.clone(), cx);
                        cx.stop_propagation();
                    }),
                )
                .on_mouse_down(
                    MouseButton::Right,
                    cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                        let mut entries = tile_menu.clone();
                        if let Some(p) = &path {
                            entries.push(icon_item(Icon::At, "Mention in chat", None, MenuAction::MentionFile(p.clone())));
                            entries.push(icon_item(Icon::Copy, "Copy path", None, MenuAction::CopyText(p.to_string_lossy().into_owned(), "path")));
                            entries.push(icon_item(Icon::Folder, "Reveal in folder", None, MenuAction::RevealInFolder(p.clone())));
                        }
                        entries.push(icon_item(Icon::Link, "Copy Tab ID", None, MenuAction::CopyText(tab_id.clone(), "Tab ID")));
                        entries.push(MenuEntry::Separator);
                        entries.push(icon_item(Icon::X, "Close tab", Some("Ctrl+W"), MenuAction::CloseDoc(id_menu.clone())));
                        this.open_menu(ev.position, entries, None, cx);
                        cx.stop_propagation();
                    }),
                )
                .child(
                    div()
                        .id(SharedString::from(format!("doctabx-{id}")))
                        .size(px(18.))
                        .flex_shrink_0()
                        .rounded(px(4.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .opacity(if is_active || dirty { 1.0 } else { 0.0 })
                        .group_hover(group.clone(), |s| s.opacity(1.0))
                        .hover(|s| s.bg(colors::BG_HOVER()))
                        .on_click(cx.listener(move |this, _ev, _w, cx| {
                            this.close_doc(id_close.clone(), cx);
                            cx.stop_propagation();
                        }))
                        // Unsaved: a dot that turns into × on hover.
                        .child(if dirty {
                            div()
                                .size(px(6.))
                                .rounded_full()
                                .bg(colors::TEXT_SECONDARY())
                                .group_hover(group, |s| s.opacity(0.0))
                                .into_any_element()
                        } else {
                            icon(Icon::X, 11.0, colors::TEXT_MUTED()).into_any_element()
                        }),
                );
            out.push(tab.into_any_element());
        }
        out
    }
}

/// Edit commands from a document's context menu.
#[derive(Clone, Copy)]
pub(super) enum DocOp {
    Cut,
    Copy,
    Paste,
    SelectAll,
}

fn load_open_docs(sid: &str) -> Vec<PathBuf> {
    let Some(file) = open_docs_file() else { return Vec::new() };
    let all: HashMap<String, Vec<String>> =
        std::fs::read_to_string(file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    all.get(sid).map(|v| v.iter().map(PathBuf::from).collect()).unwrap_or_default()
}


