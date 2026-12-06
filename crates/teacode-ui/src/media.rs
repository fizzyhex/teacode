//! Clipboard and drag-and-drop file intake, temporary preview storage, and inline token helpers.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use gpui::{App, ClipboardEntry, ImageFormat};

use crate::protocol::MediaKind;

static NEXT_PASTE_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone)]
pub struct PastedMedia {
    pub kind: MediaKind,
    pub mime_type: String,
    pub preview_path: PathBuf,
    pub source_path: Option<PathBuf>,
    pub size_bytes: u64,
    pub original_filename: Option<String>,
}

/// Files brought in by paste or drag-and-drop: media becomes attachments, and
/// every other file or folder is referenced by its path.
#[derive(Debug, Clone, Default)]
pub struct IncomingFiles {
    pub media: Vec<PastedMedia>,
    pub paths: Vec<PathBuf>,
}

impl IncomingFiles {
    pub fn is_empty(&self) -> bool {
        self.media.is_empty() && self.paths.is_empty()
    }

    /// Sorts existing paths into media attachments and plain path references.
    pub fn from_paths(paths: &[PathBuf]) -> Self {
        let mut out = Self::default();
        for p in paths {
            if p.is_file() && detect_media_from_path(p).is_some() {
                out.media.extend(media_from_file_paths(std::slice::from_ref(p)));
            } else if p.exists() {
                out.paths.push(p.clone());
            }
        }
        out
    }
}

/// A path as it should read in a prompt: quoted when it contains whitespace.
pub fn prompt_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    if s.chars().any(char::is_whitespace) {
        format!("\"{s}\"")
    } else {
        s.into_owned()
    }
}

#[derive(Debug, Clone)]
pub struct PendingAttachment {
    pub id: String,
    /// Incrementing display name such as `image #1`, `image #2`, `video #1`, `audio #1`.
    pub name: String,
    pub kind: MediaKind,
    pub mime_type: String,
    pub preview_path: PathBuf,
    pub source_path: Option<PathBuf>,
    pub size_bytes: u64,
    pub original_filename: Option<String>,
}

impl PendingAttachment {
    /// Inline token inserted into the composer textbox, e.g. `[image #1]`.
    pub fn token(&self) -> String {
        format!("[{}]", self.name)
    }
}

pub fn detect_media_from_path(path: &Path) -> Option<(MediaKind, &'static str)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some((MediaKind::Image, "image/png")),
        "jpg" | "jpeg" => Some((MediaKind::Image, "image/jpeg")),
        "gif" => Some((MediaKind::Image, "image/gif")),
        "webp" => Some((MediaKind::Image, "image/webp")),
        "bmp" => Some((MediaKind::Image, "image/bmp")),
        "ico" => Some((MediaKind::Image, "image/x-icon")),
        "tiff" | "tif" => Some((MediaKind::Image, "image/tiff")),
        "svg" => Some((MediaKind::Image, "image/svg+xml")),
        "mp4" => Some((MediaKind::Video, "video/mp4")),
        "mov" => Some((MediaKind::Video, "video/quicktime")),
        "webm" => Some((MediaKind::Video, "video/webm")),
        "mkv" => Some((MediaKind::Video, "video/x-matroska")),
        "avi" => Some((MediaKind::Video, "video/x-msvideo")),
        "m4v" => Some((MediaKind::Video, "video/x-m4v")),
        "wmv" => Some((MediaKind::Video, "video/x-ms-wmv")),
        "flv" => Some((MediaKind::Video, "video/x-flv")),
        "3gp" => Some((MediaKind::Video, "video/3gpp")),
        "mp3" => Some((MediaKind::Audio, "audio/mpeg")),
        "wav" => Some((MediaKind::Audio, "audio/wav")),
        "ogg" => Some((MediaKind::Audio, "audio/ogg")),
        "m4a" => Some((MediaKind::Audio, "audio/mp4")),
        "flac" => Some((MediaKind::Audio, "audio/flac")),
        "aac" => Some((MediaKind::Audio, "audio/aac")),
        "opus" => Some((MediaKind::Audio, "audio/opus")),
        "wma" => Some((MediaKind::Audio, "audio/x-ms-wma")),
        "weba" => Some((MediaKind::Audio, "audio/webm")),
        _ => None,
    }
}

fn format_to_mime_and_ext(fmt: ImageFormat) -> (&'static str, &'static str) {
    match fmt {
        ImageFormat::Png => ("image/png", "png"),
        ImageFormat::Jpeg => ("image/jpeg", "jpg"),
        ImageFormat::Webp => ("image/webp", "webp"),
        ImageFormat::Gif => ("image/gif", "gif"),
        ImageFormat::Svg => ("image/svg+xml", "svg"),
        ImageFormat::Bmp => ("image/bmp", "bmp"),
        ImageFormat::Tiff => ("image/tiff", "tiff"),
        ImageFormat::Ico => ("image/x-icon", "ico"),
        ImageFormat::Pnm => ("image/x-portable-anymap", "pnm"),
    }
}

fn next_temp_media_path(ext: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("teacode-paste");
    let _ = std::fs::create_dir_all(&dir);
    let seq = NEXT_PASTE_ID.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    dir.join(format!("paste-{pid}-{seq}.{ext}"))
}

fn normalize_candidate_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'').trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let decoded = percent_decode(rest);
        #[cfg(target_os = "windows")]
        let cleaned = {
            let s = decoded.strip_prefix('/').unwrap_or(&decoded);
            s.replace('/', "\\")
        };
        #[cfg(not(target_os = "windows"))]
        let cleaned = decoded;
        return Some(PathBuf::from(cleaned));
    }
    Some(PathBuf::from(trimmed))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn media_from_file_paths(paths: &[PathBuf]) -> Vec<PastedMedia> {
    let mut out = Vec::new();
    for p in paths {
        if !p.is_file() {
            continue;
        }
        let Some((kind, mime)) = detect_media_from_path(p) else {
            continue;
        };
        let size_bytes = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        let original_filename = p.file_name().and_then(|n| n.to_str()).map(str::to_string);
        out.push(PastedMedia {
            kind,
            mime_type: mime.to_string(),
            preview_path: p.clone(),
            source_path: Some(p.clone()),
            size_bytes,
            original_filename,
        });
    }
    out
}

/// Checks if a clipboard text string consists solely of one or more existing local media file paths.
pub fn parse_media_paths_from_text(text: &str) -> Vec<PathBuf> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return Vec::new();
    }
    let mut paths = Vec::with_capacity(lines.len());
    for line in lines {
        let Some(p) = normalize_candidate_path(line) else {
            return Vec::new();
        };
        if !p.is_file() || detect_media_from_path(&p).is_none() {
            return Vec::new();
        }
        paths.push(p);
    }
    paths
}

#[cfg(target_os = "windows")]
fn read_os_clipboard_file_drop_list() -> Vec<PathBuf> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let Ok(out) = output else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(PathBuf::from)
        .collect()
}

#[cfg(not(target_os = "windows"))]
fn read_os_clipboard_file_drop_list() -> Vec<PathBuf> {
    Vec::new()
}

/// Reads pasted files: clipboard image bytes, copied files and folders (e.g.
/// Ctrl+C in Explorer), or text that is strictly a list of local media paths.
/// Returns nothing for ordinary text so it pastes as text.
pub fn read_files_from_clipboard(cx: &App) -> IncomingFiles {
    if let Some(item) = cx.read_from_clipboard() {
        // 1. Native clipboard image (screenshots, browser "Copy Image", etc.)
        let mut images = Vec::new();
        for entry in item.entries() {
            if let ClipboardEntry::Image(img) = entry {
                let (mime, ext) = format_to_mime_and_ext(img.format());
                let bytes = img.bytes();
                if bytes.is_empty() {
                    continue;
                }
                let preview_path = next_temp_media_path(ext);
                if std::fs::write(&preview_path, bytes).is_ok() {
                    images.push(PastedMedia {
                        kind: MediaKind::Image,
                        mime_type: mime.to_string(),
                        preview_path,
                        source_path: None,
                        size_bytes: bytes.len() as u64,
                        original_filename: None,
                    });
                }
            }
        }
        if !images.is_empty() {
            return IncomingFiles { media: images, paths: Vec::new() };
        }

        // 2. Copied files and folders
        for entry in item.entries() {
            if let ClipboardEntry::ExternalPaths(paths) = entry {
                let files = IncomingFiles::from_paths(paths.paths());
                if !files.is_empty() {
                    return files;
                }
            }
        }

        // 3. Clipboard text that is strictly one or more local media file paths
        if let Some(text) = item.text() {
            let paths = parse_media_paths_from_text(&text);
            return IncomingFiles { media: media_from_file_paths(&paths), paths: Vec::new() };
        }
    }

    // 4. OS file-drop clipboard the platform layer did not surface
    let dropped = read_os_clipboard_file_drop_list();
    if !dropped.is_empty() {
        return IncomingFiles::from_paths(&dropped);
    }

    IncomingFiles::default()
}

/// Computes the next incrementing attachment name for `kind` (e.g. `image #1`, `image #2`).
pub fn next_attachment_name(existing: &[PendingAttachment], kind: MediaKind) -> String {
    let prefix = format!("{} #", kind.as_str());
    let mut max_n: usize = 0;
    for att in existing {
        if att.kind == kind {
            if let Some(rest) = att.name.strip_prefix(&prefix) {
                if let Ok(n) = rest.parse::<usize>() {
                    max_n = max_n.max(n);
                }
            }
        }
    }
    format!("{prefix}{}", max_n + 1)
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes}B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1}KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

/// Minimal standard base64 encoder (RFC 4648) for sending clipboard image bytes over JSON-RPC.
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incrementing_names_are_scoped_per_kind() {
        let mut list = Vec::new();
        assert_eq!(next_attachment_name(&list, MediaKind::Image), "image #1");
        list.push(PendingAttachment {
            id: "1".into(),
            name: "image #1".into(),
            kind: MediaKind::Image,
            mime_type: "image/png".into(),
            preview_path: PathBuf::from("a.png"),
            source_path: None,
            size_bytes: 10,
            original_filename: None,
        });
        assert_eq!(next_attachment_name(&list, MediaKind::Image), "image #2");
        assert_eq!(next_attachment_name(&list, MediaKind::Video), "video #1");
        assert_eq!(next_attachment_name(&list, MediaKind::Audio), "audio #1");
    }

    #[test]
    fn detects_image_video_audio_extensions() {
        assert_eq!(detect_media_from_path(Path::new("shot.PNG")), Some((MediaKind::Image, "image/png")));
        assert_eq!(detect_media_from_path(Path::new("clip.mp4")), Some((MediaKind::Video, "video/mp4")));
        assert_eq!(detect_media_from_path(Path::new("voice.mp3")), Some((MediaKind::Audio, "audio/mpeg")));
        assert_eq!(detect_media_from_path(Path::new("notes.txt")), None);
    }

    #[test]
    fn incoming_files_split_media_from_other_paths() {
        let dir = std::env::temp_dir().join(format!("teacode-incoming-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let png = dir.join("shot.png");
        let txt = dir.join("notes.txt");
        std::fs::write(&png, b"x").unwrap();
        std::fs::write(&txt, b"x").unwrap();
        let missing = dir.join("gone.rs");
        let files = IncomingFiles::from_paths(&[png.clone(), txt.clone(), dir.clone(), missing]);
        assert_eq!(files.media.len(), 1);
        assert_eq!(files.media[0].source_path.as_deref(), Some(png.as_path()));
        assert_eq!(files.paths, vec![txt, dir.clone()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prompt_paths_are_quoted_only_when_needed() {
        assert_eq!(prompt_path(Path::new("C:/src/main.rs")), "C:/src/main.rs");
        assert_eq!(prompt_path(Path::new("C:/My Docs/a.txt")), "\"C:/My Docs/a.txt\"");
    }

    #[test]
    fn base64_encodes_standard_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }
}
