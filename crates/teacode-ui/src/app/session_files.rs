//! Files a session on another machine names: a linked device's session
//! (`@<device>/<id>`), or any session when this window talks to a daemon on
//! another computer. This disk doesn't have them (a reply's `./fish.svg` sits
//! in the session's folder over there), so they come from the daemon's
//! `/files/<session>/<ref>` (packages/daemon/src/server/web.ts
//! `serveSessionFile`), which asks the device that holds them. Each file is
//! fetched once, in the background, into a scratch folder, and from then on
//! shows like a local one. The PWA does the same (packages/pwa/src/lib/files.ts).
//! Pictures, video and sound sent with a message come from `/media/<session>/…`
//! instead (packages/pwa/src/lib/media.ts): no transcript text links them.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::file_chips::{display_path, file_base_name, lexical_slash, sniff_image, FileLook};
use super::is_image_extension;

/// The daemon's own limit (SESSION_FILE_MAX_BYTES), plus room for headers.
const MAX_RESPONSE_BYTES: u64 = 50 * 1024 * 1024 + 64 * 1024;
/// A file that couldn't be had is asked for again after this long.
const RETRY_AFTER: Duration = Duration::from_secs(30);

#[derive(Clone)]
enum Fetched {
    Loading,
    Ready(PathBuf),
    Unavailable(Instant),
}

fn daemon_url_slot() -> &'static Mutex<Option<String>> {
    static SLOT: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn fetched() -> &'static Mutex<HashMap<(String, String), Fetched>> {
    static FETCHED: OnceLock<Mutex<HashMap<(String, String), Fetched>>> = OnceLock::new();
    FETCHED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Set when a fetch finishes, so the window redraws with it.
static CHANGED: AtomicBool = AtomicBool::new(false);

/// The daemon this window talks to (its WebSocket URL).
pub(super) fn set_daemon_url(url: &str) {
    *daemon_url_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(url.to_string());
}

fn daemon_url() -> Option<String> {
    daemon_url_slot().lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Whether a fetch finished since the last call.
pub(super) fn take_changed() -> bool {
    CHANGED.swap(false, Ordering::AcqRel)
}

/// Whether `session_id`'s files live on another machine: a linked device's
/// session, or any session of a daemon that isn't on this computer.
pub(super) fn is_remote_session(session_id: &str) -> bool {
    let peer = crate::protocol::parse_session_ref(session_id).is_some_and(|r| r.device_id.is_some());
    peer || daemon_url().is_some_and(|u| !crate::rpc::is_loopback_url(&u))
}

/// The opaque name a file goes by in `/files/<session>/<ref>`: the first 32 hex
/// digits of SHA-256 of its normalised path (packages/protocol file-links `fileRefId`).
pub(super) fn file_ref_id(normalised: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(normalised.as_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect()
}

/// How the transcript (and so the daemon) spells a linked path: forward slashes.
fn normalise(raw: &str) -> String {
    raw.trim().replace('\\', "/")
}

/// Where the file is on the machine that has it, for the tooltip and "Copy
/// path": as written when absolute, else in the session's folder there.
fn path_there(norm: &str, cwd: Option<&str>) -> String {
    let b = norm.as_bytes();
    let absolute = norm.starts_with('/') || norm.starts_with('~') || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':');
    let slash = match cwd.map(str::trim).filter(|c| !c.is_empty()) {
        Some(cwd) if !absolute => lexical_slash(&format!("{}/{norm}", cwd.replace('\\', "/"))),
        _ => lexical_slash(norm),
    };
    // A Windows machine's path reads in its own separators.
    let windows = slash.as_bytes().get(1) == Some(&b':');
    if windows { slash.replace('/', "\\") } else { slash }
}

/// What's known about a file a remote session names; starts fetching it the
/// first time it's asked about (and again a while after it couldn't be had).
pub(super) fn look_up(session_id: &str, raw: &str, cwd: Option<&str>) -> FileLook {
    let norm = normalise(raw);
    let request = format!("/files/{}/{}", encode_component(session_id), file_ref_id(&norm));
    look_up_at(session_id, norm, cwd, request)
}

/// `look_up` for a file sent with a message of a remote session, or `None`
/// when `raw` isn't in the session's own media folder: a first prompt on its
/// way out still names the file on this computer.
pub(super) fn look_up_upload(session_id: &str, raw: &str) -> Option<FileLook> {
    let norm = normalise(raw);
    let rel: Vec<String> = upload_path(session_id, &norm)?.split('/').map(encode_component).collect();
    let request = format!("/media/{}/{}", encode_component(session_id), rel.join("/"));
    Some(look_up_at(session_id, norm, None, request))
}

/// Whether `raw` is a file sent with a message of this session, on the session's own device.
pub(super) fn is_upload(session_id: &str, raw: &str) -> bool {
    upload_path(session_id, &normalise(raw)).is_some()
}

/// `[sub-<id>/]media/<file>` of an upload's path, in the session's folder on its own device.
fn upload_path<'a>(session_id: &str, norm: &'a str) -> Option<&'a str> {
    let folder = format!("/{}/", crate::protocol::parse_session_ref(session_id)?.session_id);
    let rel = &norm[norm.rfind(&folder)? + folder.len()..];
    let file = match rel.split_once('/') {
        Some((sub, rest)) if sub.starts_with("sub-") => rest,
        _ => rel,
    };
    let name = file.strip_prefix("media/")?;
    (!name.is_empty() && !name.contains('/')).then_some(rel)
}

fn look_up_at(session_id: &str, norm: String, cwd: Option<&str>, request: String) -> FileLook {
    let full = path_there(&norm, cwd);
    let display = display_path(&full, cwd, None, None);
    let key = (session_id.to_string(), norm.clone());
    let state = {
        let mut map = fetched().lock().unwrap_or_else(|e| e.into_inner());
        let state = map.get(&key).cloned();
        let start = match &state {
            None => true,
            Some(Fetched::Unavailable(at)) => at.elapsed() >= RETRY_AFTER,
            Some(Fetched::Ready(p)) => !p.is_file(),
            Some(Fetched::Loading) => false,
        };
        if start {
            if map.len() > 2048 {
                map.retain(|_, v| matches!(v, Fetched::Ready(_)));
            }
            map.insert(key.clone(), Fetched::Loading);
            let (session, path) = key;
            std::thread::spawn(move || {
                let got = fetch(&session, &path, &request);
                let mut map = fetched().lock().unwrap_or_else(|e| e.into_inner());
                map.insert((session, path), got.map(Fetched::Ready).unwrap_or_else(|| Fetched::Unavailable(Instant::now())));
                CHANGED.store(true, Ordering::Release);
            });
            Fetched::Loading
        } else {
            state.unwrap_or(Fetched::Loading)
        }
    };
    let pending = matches!(state, Fetched::Loading);
    match state {
        Fetched::Ready(path) => {
            let real_image = is_image_extension(&path) && sniff_image(&path);
            FileLook { path, exists: true, dir: false, real_image, full, display, remote: true, pending: false }
        }
        _ => FileLook { path: PathBuf::from(&full), exists: false, dir: false, real_image: false, full, display, remote: true, pending },
    }
}

/// Asks again next time (a click on a file that wasn't there).
pub(super) fn forget(session_id: &str, raw: &str) {
    let key = (session_id.to_string(), normalise(raw));
    let mut map = fetched().lock().unwrap_or_else(|e| e.into_inner());
    if matches!(map.get(&key), Some(Fetched::Unavailable(_))) {
        map.remove(&key);
    }
}

/// `encodeURIComponent` for a session id (`@dev-x/abc` → `%40dev-x%2Fabc`).
fn encode_component(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// A name a file can be saved under here, from the last segment of its path.
fn safe_file_name(norm: &str) -> String {
    let name: String = file_base_name(norm)
        .chars()
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\') { '_' } else { c })
        .collect();
    let name = name.trim_matches([' ', '.']).to_string();
    if name.is_empty() { "file".into() } else { name }
}

/// The file's bytes from the daemon (`GET request`), saved in a scratch folder, or `None`
/// when it won't hand them out (or can't be reached).
fn fetch(session_id: &str, norm: &str, request: &str) -> Option<PathBuf> {
    let url = daemon_url()?;
    let scheme = url.trim().split_once("://").map(|(s, _)| s.to_ascii_lowercase()).unwrap_or_else(|| "ws".into());
    // Plain HTTP only: the daemon's own listener, here or on the tailnet.
    if scheme != "ws" && scheme != "http" {
        return None;
    }
    let (host, port) = crate::daemon_supervisor::host_port(&url)?;
    let token = crate::rpc::resolve_token(&url)?;
    let body = http_get(&host, port, request, &token).ok()?;
    use sha2::{Digest, Sha256};
    let tag: String = Sha256::digest(format!("{session_id}\0{norm}").as_bytes()).iter().take(8).map(|b| format!("{b:02x}")).collect();
    let dir = std::env::temp_dir().join("teacode-ui-files").join(tag);
    std::fs::create_dir_all(&dir).ok()?;
    let file = dir.join(safe_file_name(norm));
    std::fs::write(&file, body).ok()?;
    Some(file)
}

/// `GET <path>` from the daemon this window talks to (plain HTTP, its token): the body of a 200
/// and the response's headers (name lower-cased, value trimmed).
pub(super) fn daemon_get_with_headers(path: &str) -> Option<(Vec<u8>, Vec<(String, String)>)> {
    let url = daemon_url()?;
    let scheme = url.trim().split_once("://").map(|(s, _)| s.to_ascii_lowercase()).unwrap_or_else(|| "ws".into());
    if scheme != "ws" && scheme != "http" {
        return None;
    }
    let (host, port) = crate::daemon_supervisor::host_port(&url)?;
    let token = crate::rpc::resolve_token(&url)?;
    http_get_full(&host, port, path, &token).ok()
}

/// One `GET` over plain HTTP/1.1: the body of a 200, else an error.
fn http_get(host: &str, port: u16, path: &str, token: &str) -> Result<Vec<u8>, String> {
    http_get_full(host, port, path, token).map(|(body, _)| body)
}

fn http_get_full(host: &str, port: u16, path: &str, token: &str) -> Result<(Vec<u8>, Vec<(String, String)>), String> {
    let addr = (host, port).to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("no address")?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(120))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(10))).ok();
    let host_header = if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") };
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host_header}\r\nAuthorization: Bearer {token}\r\nAccept: */*\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.take(MAX_RESPONSE_BYTES).read_to_end(&mut raw).map_err(|e| e.to_string())?;
    let body = parse_response(&raw)?;
    Ok((body, response_headers(&raw)))
}

/// A response's headers: (lower-case name, trimmed value).
fn response_headers(raw: &[u8]) -> Vec<(String, String)> {
    let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Vec::new();
    };
    String::from_utf8_lossy(&raw[..split])
        .split("\r\n")
        .skip(1)
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect()
}

/// A whole HTTP/1.1 response → the body of a 200 (sized or chunked), else an error.
fn parse_response(raw: &[u8]) -> Result<Vec<u8>, String> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("no headers")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let body = &raw[split + 4..];
    let mut lines = head.split("\r\n");
    let status: u16 = lines.next().and_then(|l| l.split_whitespace().nth(1)).and_then(|s| s.parse().ok()).ok_or("no status")?;
    if status != 200 {
        return Err(format!("status {status}"));
    }
    let header = |name: &str| {
        head.split("\r\n")
            .skip(1)
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.trim().eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim().to_string())
    };
    if header("transfer-encoding").is_some_and(|v| v.to_ascii_lowercase().contains("chunked")) {
        return dechunk(body);
    }
    match header("content-length").and_then(|v| v.parse::<usize>().ok()) {
        Some(len) if body.len() >= len => Ok(body[..len].to_vec()),
        Some(_) => Err("cut short".into()),
        None => Ok(body.to_vec()),
    }
}

fn dechunk(mut body: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let eol = body.windows(2).position(|w| w == b"\r\n").ok_or("bad chunk")?;
        let size_text = String::from_utf8_lossy(&body[..eol]);
        let size = usize::from_str_radix(size_text.split(';').next().unwrap_or("").trim(), 16).map_err(|e| e.to_string())?;
        body = &body[eol + 2..];
        if size == 0 {
            return Ok(out);
        }
        if body.len() < size + 2 {
            return Err("cut short".into());
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size + 2..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same ref the daemon and the PWA compute (`fileRefId("./fish.svg")`).
    #[test]
    fn file_refs_match_the_protocol() {
        assert_eq!(file_ref_id("./fish.svg"), "e1cf596adae92de436787f0fbba925e5");
        assert_eq!(file_ref_id("./vocaloid.mp3"), "edcf84d82ed7643df6079b94fa95dadf");
        assert_eq!(normalise(".\\fish.svg"), "./fish.svg");
    }

    #[test]
    fn linked_device_sessions_are_remote() {
        assert!(is_remote_session("@dev-29d9d2d9b3ae/90f067f4"));
        assert_eq!(encode_component("@dev-29d9d2d9b3ae/90f067f4"), "%40dev-29d9d2d9b3ae%2F90f067f4");
    }

    #[test]
    fn uploads_are_found_in_their_sessions_media_folder() {
        let there = "C:/Users/me/.chat/15fd27a6/media/image-1.png";
        assert_eq!(upload_path("@dev-a/15fd27a6", there), Some("media/image-1.png"));
        assert_eq!(upload_path("15fd27a6", there), Some("media/image-1.png"));
        assert_eq!(upload_path("@dev-a/15fd27a6", "/home/me/.chat/15fd27a6/sub-1/media/a b.png"), Some("sub-1/media/a b.png"));
        // Another session's, the session's records, and a prompt's own file still on its way.
        assert_eq!(upload_path("@dev-a/other", there), None);
        assert_eq!(upload_path("@dev-a/15fd27a6", "C:/Users/me/.chat/15fd27a6/meta.json"), None);
        assert_eq!(upload_path("@dev-a/15fd27a6", "C:/Users/me/Pictures/cat.png"), None);
        assert!(look_up_upload("@dev-a/15fd27a6", "C:\\Users\\me\\Pictures\\cat.png").is_none());
    }

    #[test]
    fn paths_read_as_on_the_machine_that_has_them() {
        let cwd = Some("C:\\ProgramData\\teacode\\sandbox\\work\\90f067f4");
        assert_eq!(path_there("./fish.svg", cwd), "C:\\ProgramData\\teacode\\sandbox\\work\\90f067f4\\fish.svg");
        assert_eq!(path_there("/srv/a.png", cwd), "/srv/a.png");
        assert_eq!(path_there("pic.png", Some("/home/me/proj")), "/home/me/proj/pic.png");
        assert_eq!(safe_file_name("./out/a:b.png"), "a_b.png");
        assert_eq!(safe_file_name("./"), "file");
    }

    #[test]
    fn responses_parse_sized_and_chunked() {
        let sized = b"HTTP/1.1 200 OK\r\nContent-Type: image/svg+xml\r\nContent-Length: 5\r\n\r\n<svg>";
        assert_eq!(parse_response(sized).unwrap(), b"<svg>");
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n<sv\r\n2\r\ng>\r\n0\r\n\r\n";
        assert_eq!(parse_response(chunked).unwrap(), b"<svg>");
        let refused = b"HTTP/1.1 404 Not Found\r\nContent-Length: 20\r\n\r\n{\"reason\":\"missing\"}";
        assert!(parse_response(refused).is_err());
        assert!(parse_response(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nshort").is_err());
    }

    /// End to end against a stand-in daemon: the request it gets, and the file saved from its answer.
    #[test]
    fn fetches_through_the_daemon() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = s.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n<svg>").unwrap();
            req
        });
        let body = http_get("127.0.0.1", port, "/files/%40dev-a%2Fs1/e1cf596adae92de436787f0fbba925e5", "tok").unwrap();
        assert_eq!(body, b"<svg>");
        let req = server.join().unwrap();
        assert!(req.starts_with("GET /files/%40dev-a%2Fs1/e1cf596adae92de436787f0fbba925e5 HTTP/1.1\r\n"), "{req}");
        assert!(req.contains("\r\nAuthorization: Bearer tok\r\n"));
        assert!(req.contains(&format!("\r\nHost: 127.0.0.1:{port}\r\n")));
    }
}
