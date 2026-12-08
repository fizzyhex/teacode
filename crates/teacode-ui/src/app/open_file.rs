//! "Open file": one rule for which tab a file opens in, shared by the tab
//! picker's Ctrl+O dialog and the path chips' "Open in new tab".
//!
//! Markdown keeps its editor tab, other text and code open in the read-only
//! viewer (the same test the viewer uses, see `viewer::opens_in_viewer`), and
//! everything else (pictures, PDF, HTML, SVG, video, unknown binary) opens in a
//! browser tab at the file's `file:///` URL, where the webview shows it.

use std::io::Read;

use gpui::PathPromptOptions;

use super::docs::is_markdown_path;
use super::viewer::{opens_in_viewer, sniff_text_encoding, TextEncoding};
use super::*;

/// Which kind of tab a file opens in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FileRoute {
    /// The markdown document editor.
    Document,
    /// The read-only code and text viewer.
    Viewer,
    /// A browser tab at the file's `file:///` URL.
    Browser,
}

/// Web pages are text, but a webview renders them, so they aren't viewed as source.
fn is_web_page(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "html" | "htm" | "xhtml"))
}

/// The route a file's name alone decides (no disk access).
pub(super) fn route_by_name(path: &Path) -> FileRoute {
    if is_markdown_path(path) {
        FileRoute::Document
    } else if is_web_page(path) || !opens_in_viewer(path) {
        FileRoute::Browser
    } else {
        FileRoute::Viewer
    }
}

/// The route for a file on disk: the name's, except that a file the viewer
/// would take but whose first bytes aren't text (an unknown binary) goes to the browser.
pub(super) fn route_for_file(path: &Path) -> std::io::Result<FileRoute> {
    let route = route_by_name(path);
    if route != FileRoute::Viewer {
        return Ok(route);
    }
    let mut head = Vec::new();
    std::fs::File::open(path)?.take(8 * 1024).read_to_end(&mut head)?;
    Ok(if sniff_text_encoding(&head) == TextEncoding::Binary { FileRoute::Browser } else { FileRoute::Viewer })
}

impl TeaCodeApp {
    /// Opens a file in the tab it belongs in (see [`FileRoute`]); `lines` is
    /// selected in a document or viewer. A browser tab always takes focus.
    pub(super) fn open_file_in_tab(&mut self, path: PathBuf, lines: Option<(u32, u32)>, beside: bool, cx: &mut Context<Self>) {
        if self.active_session_id.is_none() {
            self.toast("Open a session first", false, cx);
            return;
        }
        let route = match route_for_file(&path) {
            Ok(route) => route,
            Err(_) => {
                self.toast(file_chips::FileUnavailable::Missing.detail(), false, cx);
                return;
            }
        };
        match route {
            FileRoute::Document => {
                let Some(id) = self.open_doc_path(path, beside, cx) else { return };
                if let (Some((a, b)), Some(doc)) = (lines, self.doc(&id)) {
                    doc.editor.clone().update(cx, |e, cx| e.select_lines(a, b, cx));
                }
            }
            FileRoute::Viewer => self.open_viewer(path, lines, beside, cx),
            FileRoute::Browser => {
                let title = path.file_name().map(|n| n.to_string_lossy().into_owned());
                self.queue_new_browser_tab(Some(path_to_file_url(&path)), title, None, false, true, cx);
            }
        }
    }

    /// Ctrl+O: pick files to open.
    pub(super) fn open_file_dialog(&mut self, cx: &mut Context<Self>) {
        if self.active_session_id.is_none() {
            self.toast("Open a session first", false, cx);
            return;
        }
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Open".into()),
        });
        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(paths))) = rx.await else { return };
            let _ = this.update(cx, |app, cx| {
                for p in paths {
                    app.open_file_in_tab(p, None, true, cx);
                }
            });
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_route_by_kind() {
        let r = |p: &str| route_by_name(Path::new(p));
        assert_eq!(r("notes/plan.md"), FileRoute::Document);
        assert_eq!(r("README.MARKDOWN"), FileRoute::Document);
        for code in ["src/main.rs", "a.ts", "C:\\work\\x.json", "Makefile", ".bashrc", "log.txt", "data.csv"] {
            assert_eq!(r(code), FileRoute::Viewer, "{code}");
        }
        for other in ["a.png", "b.JPG", "c.pdf", "d.svg", "e.mp4", "f.html", "g.HTM", "h.xhtml", "i.zip", "j.mp3", "k.docx"] {
            assert_eq!(r(other), FileRoute::Browser, "{other}");
        }
    }

    #[test]
    fn unknown_binaries_go_to_the_browser_and_text_to_the_viewer() {
        let dir = std::env::temp_dir().join(format!("teacode-open-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let binary = dir.join("blob.dat");
        let text = dir.join("notes.dat");
        std::fs::write(&binary, [0u8, 1, 2, 3, 0, 255]).unwrap();
        std::fs::write(&text, "just some words\n").unwrap();
        assert_eq!(route_for_file(&binary).unwrap(), FileRoute::Browser);
        assert_eq!(route_for_file(&text).unwrap(), FileRoute::Viewer);
        assert!(route_for_file(&dir.join("missing.dat")).is_err());
        // A name that already decides the route never touches the disk.
        assert_eq!(route_for_file(&dir.join("missing.png")).unwrap(), FileRoute::Browser);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn file_urls_cover_windows_unix_and_network_paths() {
        assert_eq!(file_url_from_native(r"C:\Users\me\My Docs\a#1.pdf"), "file:///C:/Users/me/My%20Docs/a%231.pdf");
        assert_eq!(file_url_from_native(r"\\?\C:\x\y.png"), "file:///C:/x/y.png");
        assert_eq!(file_url_from_native("/home/me/a b.svg"), "file:///home/me/a%20b.svg");
        assert_eq!(file_url_from_native(r"\\server\share\a.png"), "file://server/share/a.png");
    }
}
