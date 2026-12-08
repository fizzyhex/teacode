//! `@file` mentions: files join models in the composer's `@` menu.
//!
//! Open documents and the session's notes are offered straight away; typing
//! searches the working directory too. A chosen file reads `@name` in the
//! composer and reaches the agent as its absolute path. A mention may name
//! lines too (`@name:12-40`): typed by hand, or from a doc's selection.

use super::*;
use super::docs::{chat_root, is_markdown_path};
use crate::input::file_token_ranges;
use crate::doc::DocKind;
use crate::protocol::FileRef;

/// Folders never worth searching for a mention.
const SKIP_DIRS: &[&str] = &[
    "node_modules", "target", "dist", "build", "out", "coverage", "vendor", "__pycache__", "venv", "Library", "Temp",
];
const INDEX_MAX_FILES: usize = 40_000;
const INDEX_MAX_DEPTH: usize = 12;
const INDEX_STALE: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq)]
pub(super) struct FileMention {
    pub label: String,
    pub path: PathBuf,
}

/// A file offered in the `@` menu.
#[derive(Clone, Debug)]
pub(super) struct FileHit {
    pub path: PathBuf,
    /// Where it is, as shown under its name.
    pub place: String,
    /// Already open in a tab.
    pub open: bool,
}

#[derive(Default)]
pub(super) struct FileIndex {
    root: String,
    files: Arc<Vec<String>>,
    built: Option<Instant>,
    building: bool,
}

fn walk(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let Ok(ft) = entry.file_type() else { continue };
            let path = entry.path();
            if ft.is_dir() {
                if depth < INDEX_MAX_DEPTH && !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push((path, depth + 1));
                }
            } else if ft.is_file() {
                if let Ok(rel) = path.strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                    if out.len() >= INDEX_MAX_FILES {
                        return out;
                    }
                }
            }
        }
    }
    out
}

/// How well `query` names a file: higher is better, 0 is no match.
fn file_score(query: &str, rel: &str) -> u32 {
    let q = query.to_lowercase();
    let rel_l = rel.to_lowercase();
    let name = rel_l.rsplit('/').next().unwrap_or(&rel_l);
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name);
    let subseq = |hay: &str| {
        let mut it = hay.chars();
        q.chars().all(|c| it.any(|h| h == c))
    };
    if name == q || stem == q {
        100
    } else if name.starts_with(&q) {
        80
    } else if name.contains(&q) {
        60
    } else if rel_l.contains(&q) {
        40
    } else if subseq(name) {
        20
    } else if q.contains('/') && subseq(&rel_l) {
        10
    } else {
        0
    }
}

impl TeaCodeApp {
    fn notes_files(&self, sid: &str) -> Vec<PathBuf> {
        let Some(dir) = chat_root().map(|r| r.join(sid).join("notes")) else { return Vec::new() };
        let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
        let mut files: Vec<(std::time::SystemTime, PathBuf)> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| is_markdown_path(p))
            .map(|p| (std::fs::metadata(&p).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH), p))
            .collect();
        files.sort_by(|a, b| b.0.cmp(&a.0));
        files.into_iter().map(|(_, p)| p).collect()
    }

    /// Starts (re)indexing the working directory in the background if needed.
    pub(super) fn refresh_file_index(&mut self, cx: &mut Context<Self>) {
        let Some(root) = self.active_cwd.clone().filter(|c| !c.is_empty()) else { return };
        let idx = &mut self.file_index;
        let fresh = idx.root == root && idx.built.is_some_and(|t| t.elapsed() < INDEX_STALE);
        if fresh || (idx.building && idx.root == root) {
            return;
        }
        idx.building = true;
        if idx.root != root {
            idx.root = root.clone();
            idx.files = Arc::new(Vec::new());
        }
        let task = cx.background_executor().spawn({
            let root = root.clone();
            async move { walk(&crate::util::expand_tilde(&root)) }
        });
        cx.spawn(async move |this, cx| {
            let files = task.await;
            let _ = this.update(cx, |app, cx| {
                if app.file_index.root == root {
                    app.file_index.files = Arc::new(files);
                    app.file_index.built = Some(Instant::now());
                    app.file_index.building = false;
                    if app.picker.is_some() {
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    /// Files for the `@` menu: open documents and notes first, then (when
    /// something is typed) matches from the working directory.
    pub(super) fn picker_files(&self, mode: &PickerMode, query: &str, cx: &App) -> Vec<FileHit> {
        if !matches!(mode, PickerMode::Insert { .. }) {
            return Vec::new();
        }
        let Some(sid) = self.active_session_id.clone() else { return Vec::new() };
        let query = query.trim();
        let root = self.active_cwd.as_deref().map(crate::util::expand_tilde);
        let notes = chat_root().map(|r| r.join(&sid).join("notes"));
        let place = |p: &Path| -> String {
            if notes.as_deref().is_some_and(|n| p.parent() == Some(n)) {
                return "notes".into();
            }
            if let Some(r) = &root {
                if let Ok(rel) = p.strip_prefix(r) {
                    return rel.parent().map(|d| d.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                }
            }
            p.parent().map(|d| crate::util::tilde_path(d)).unwrap_or_default()
        };

        let mut seen: Vec<PathBuf> = Vec::new();
        let mut hits: Vec<(u32, FileHit)> = Vec::new();
        let offer = |path: PathBuf, open: bool, rank: u32, hits: &mut Vec<(u32, FileHit)>, seen: &mut Vec<PathBuf>| {
            if seen.iter().any(|s| s == &path) {
                return;
            }
            let rel = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let score = if query.is_empty() { rank } else { file_score(query, &rel) };
            if score == 0 {
                return;
            }
            seen.push(path.clone());
            hits.push((score + if open { 5 } else { 0 }, FileHit { place: place(&path), path, open }));
        };
        for d in self.docs.iter().filter(|d| d.session_id == sid) {
            if let Some(p) = d.editor.read(cx).path.clone() {
                offer(p, true, 50, &mut hits, &mut seen);
            }
        }
        for p in self.notes_files(&sid) {
            offer(p, false, 40, &mut hits, &mut seen);
        }
        if !query.is_empty() {
            if let Some(r) = &root {
                let mut scored: Vec<(u32, &String)> = self
                    .file_index
                    .files
                    .iter()
                    .filter_map(|rel| Some((file_score(query, rel), rel)).filter(|(s, _)| *s > 0))
                    .collect();
                scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.len().cmp(&b.1.len())));
                for (score, rel) in scored.into_iter().take(24) {
                    let path = r.join(rel);
                    if !seen.contains(&path) {
                        seen.push(path.clone());
                        hits.push((score, FileHit { place: place(&path), path, open: false }));
                    }
                }
            }
        }
        hits.sort_by(|a, b| b.0.cmp(&a.0));
        hits.into_iter().take(if query.is_empty() { 5 } else { 8 }).map(|(_, h)| h).collect()
    }

    /// The name a file goes by in the composer, made unique among the
    /// files already mentioned.
    fn file_label(&self, path: &Path) -> String {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let clash = self.file_mentions.iter().any(|m| m.label == name && m.path != path);
        match (clash, path.parent().and_then(|p| p.file_name())) {
            (true, Some(parent)) => format!("{}/{name}", parent.to_string_lossy()),
            _ => name,
        }
    }

    fn remember_file(&mut self, path: PathBuf, cx: &mut Context<Self>) -> String {
        if let Some(m) = self.file_mentions.iter().find(|m| m.path == path) {
            return m.label.clone();
        }
        let label = self.file_label(&path);
        self.file_mentions.push(FileMention { label: label.clone(), path });
        self.push_file_tokens(cx);
        label
    }

    fn push_file_tokens(&mut self, cx: &mut Context<Self>) {
        let labels: Vec<String> = self.file_mentions.iter().map(|m| m.label.clone()).collect();
        self.chat_input.update(cx, |i, _| i.set_file_tokens(labels));
    }

    /// Picking a file from the `@` menu.
    pub(super) fn choose_file(&mut self, hit: FileHit, window: &mut Window, cx: &mut Context<Self>) {
        let Some(picker) = self.picker.take() else { return };
        if let PickerMode::Insert { range } = picker.mode {
            let label = self.remember_file(hit.path, cx);
            self.chat_input.update(cx, |i, cx| i.replace_range(range, &format!("@{label} "), cx));
        }
        self.focus_composer(window, cx);
        cx.notify();
    }

    /// "Mention selection in chat" (Ctrl+L in a doc): `@file:12-40` for the
    /// lines the doc's selection covers, or the whole file with none.
    pub(super) fn mention_doc_selection(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(doc) = self.doc(id) else { return false };
        let e = doc.editor.read(cx);
        let Some(path) = e.path.clone() else {
            if e.is_blank() {
                return false;
            }
            // A note gets its file on its first save.
            let editor = doc.editor.clone();
            let lines = editor.read(cx).selected_line_numbers();
            editor.update(cx, |e, cx| {
                e.save_now(cx);
            });
            let Some(path) = editor.read(cx).path.clone() else { return false };
            self.mention_file(path, lines, window, cx);
            return true;
        };
        let lines = e.selected_line_numbers();
        self.mention_file(path, lines, window, cx);
        true
    }

    /// "Mention in chat": `@file` (or `@file:12-40`) at the composer's caret.
    pub(super) fn mention_file(&mut self, path: PathBuf, lines: Option<(u32, u32)>, window: &mut Window, cx: &mut Context<Self>) {
        // Unsaved notes have nothing to point at yet.
        if let Some(d) = self.docs.iter().find(|d| d.editor.read(cx).path.as_deref() == Some(path.as_path())) {
            d.editor.clone().update(cx, |e, cx| {
                e.save_now(cx);
            });
        }
        self.focus_composer(window, cx);
        let label = self.remember_file(path, cx);
        let needs_space = {
            let i = self.chat_input.read(cx);
            i.value()[..i.cursor()].chars().next_back().is_some_and(|c| !c.is_whitespace())
        };
        let token = format!("{}@{label}{} ", if needs_space { " " } else { "" }, lines.map(line_suffix).unwrap_or_default());
        self.chat_input.update(cx, |i, cx| i.insert(&token, cx));
    }

    /// Dropped or pasted files become mentions.
    pub(super) fn file_tokens_for(&mut self, paths: &[PathBuf], cx: &mut Context<Self>) -> Vec<String> {
        paths
            .iter()
            .map(|p| if p.is_file() { format!("@{}", self.remember_file(p.clone(), cx)) } else { prompt_path(p) })
            .collect()
    }

    /// Forgets mentions whose token was deleted from the composer.
    pub(super) fn sync_file_mentions(&mut self, cx: &mut Context<Self>) {
        if self.file_mentions.is_empty() {
            return;
        }
        let text = self.chat_input.read(cx).value().to_string();
        let labels: Vec<String> = self.file_mentions.iter().map(|m| m.label.clone()).collect();
        let present = file_token_ranges(&text, &labels);
        let before = self.file_mentions.len();
        self.file_mentions.retain(|m| present.iter().any(|(_, l)| *l == m.label));
        if self.file_mentions.len() != before {
            self.push_file_tokens(cx);
        }
    }

    /// The composer's mentioned files, saved to disk, ready to send.
    pub(super) fn take_file_mentions(&mut self, text: &str, cx: &mut Context<Self>) -> Vec<FileRef> {
        let labels: Vec<String> = self.file_mentions.iter().map(|m| m.label.clone()).collect();
        let present = file_token_ranges(text, &labels);
        let mentions = std::mem::take(&mut self.file_mentions);
        self.push_file_tokens(cx);
        self.save_all_docs(cx);
        mentions
            .into_iter()
            .filter(|m| present.iter().any(|(_, l)| *l == m.label))
            .map(|m| FileRef { label: m.label, path: m.path.to_string_lossy().into_owned() })
            .collect()
    }

    /// Sections edited by hand since the agent last heard, by display path.
    pub(super) fn take_edited_sections(&mut self, sid: &str, cx: &mut Context<Self>) -> Vec<String> {
        let mut out = Vec::new();
        for d in self.docs.iter().filter(|d| d.session_id == sid) {
            if let DocKind::Section { display_path } = &d.kind {
                let edited = d.editor.read(cx).unannounced_edit;
                if edited {
                    d.editor.clone().update(cx, |e, _| e.unannounced_edit = false);
                    out.push(display_path.clone());
                }
            }
        }
        out
    }

    /// A file token was clicked (composer or sent message): open it, with
    /// its lines selected when it names some. Markdown opens in its editor
    /// tab, code and text in the viewer (both beside the conversation),
    /// anything else (or a binary file) with its app.
    pub(super) fn open_mentioned_file(&mut self, path: PathBuf, lines: Option<(u32, u32)>, cx: &mut Context<Self>) {
        if is_markdown_path(&path) {
            let Some(id) = self.open_doc_path(path, true, cx) else { return };
            if let (Some((a, b)), Some(doc)) = (lines, self.doc(&id)) {
                doc.editor.clone().update(cx, |e, cx| e.select_lines(a, b, cx));
            }
        } else if path.is_file() && super::viewer::opens_in_viewer(&path) {
            self.open_viewer(path, lines, true, cx);
        } else if let Err(e) = open_path_external(&path) {
            self.toast(format!("Could not open file: {e}"), true, cx);
        }
    }

    pub(super) fn on_file_token_clicked(&mut self, label: &str, lines: Option<(u32, u32)>, cx: &mut Context<Self>) {
        if let Some(m) = self.file_mentions.iter().find(|m| m.label == label).cloned() {
            self.open_mentioned_file(m.path, lines, cx);
        }
    }

    /// Composer state that follows a session's draft around.
    pub(super) fn stash_file_mentions(&mut self, sid: String) {
        let cur = std::mem::take(&mut self.file_mentions);
        self.draft_file_mentions.insert(sid, cur);
    }

    pub(super) fn restore_file_mentions(&mut self, sid: &str, cx: &mut Context<Self>) {
        self.file_mentions = self.draft_file_mentions.get(sid).cloned().unwrap_or_default();
        self.push_file_tokens(cx);
    }

    pub(super) fn render_file_row(&self, hit: &FileHit, highlighted: bool, live: bool, id: SharedString, cx: &mut Context<Self>) -> AnyElement {
        let name = hit.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let md = is_markdown_path(&hit.path);
        let chosen = hit.clone();
        div()
            .id(id)
            .mx(px(4.))
            .px(px(8.))
            .py(px(6.))
            .rounded(px(6.))
            .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
            .flex()
            .items_center()
            .gap(px(8.))
            .when(live, |d| {
                d.cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(move |this, _ev, window, cx| this.choose_file(chosen.clone(), window, cx)))
            })
            .child(
                div()
                    .w(px(15.))
                    .flex()
                    .justify_center()
                    .child(icon(Icon::FileText, 14.0, if md { colors::ACCENT_AMBER() } else { colors::TEXT_SECONDARY() })),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().truncate().text_size(px(12.5)).text_color(colors::TEXT_PRIMARY()).child(name))
                    .when(!hit.place.is_empty(), |d| {
                        d.child(
                            div()
                                .truncate()
                                .font_family(MONO_FONT)
                                .text_size(px(10.5))
                                .text_color(colors::TEXT_MUTED())
                                .child(hit.place.clone()),
                        )
                    }),
            )
            .when(hit.open, |d| d.child(div().size(px(5.)).rounded_full().bg(colors::ACCENT_LEAF())))
            .into_any_element()
    }
}

/// `:12` for one line, `:12-40` for several.
pub(super) fn line_suffix((a, b): (u32, u32)) -> String {
    if a == b { format!(":{a}") } else { format!(":{a}-{b}") }
}

#[cfg(test)]
mod tests {
    use super::file_score;

    #[test]
    fn names_beat_paths() {
        assert!(file_score("plan", "docs/plan.md") > file_score("plan", "planning/x.md"));
        assert!(file_score("plan", "planning/x.md") > 0);
        assert_eq!(file_score("zzz", "docs/plan.md"), 0);
        assert!(file_score("pmd", "plan.md") > 0);
    }
}
