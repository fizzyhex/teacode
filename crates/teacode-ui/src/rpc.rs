use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::value::RawValue;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::mpsc as tokio_mpsc;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::protocol::{parse_daemon_event, AuthHelloResult, DaemonEvent, SessionDetail, RPC_ERR_UNAUTHENTICATED};

#[derive(Debug)]
pub enum RpcInbox {
    Authenticated(AuthHelloResult),
    AuthFailed(String),
    Connected,
    Disconnected(String),
    Event(DaemonEvent),
    /// `session.get` or `session.resume`, decoded here: a long session is
    /// megabytes, and decoding it on the UI thread dropped frames.
    Session(Box<SessionDetail>),
    Response {
        tag: String,
        result: Result<Value, String>,
    },
}

struct OutgoingCall {
    id: u64,
    tag: String,
    payload: String,
}

#[derive(Clone)]
pub struct DaemonClient {
    tx: tokio_mpsc::UnboundedSender<OutgoingCall>,
    next_id: Arc<AtomicU64>,
}

/// Resolves `<TEACODE_HOME>` or `~/.teacode`.
pub fn teacode_home() -> Option<PathBuf> {
    std::env::var_os("TEACODE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::util::home_dir().map(|h| h.join(".teacode")))
}

/// Returns true when the WebSocket URL targets a loopback address.
pub fn is_loopback_url(url: &str) -> bool {
    let rest = url
        .trim()
        .strip_prefix("ws://")
        .or_else(|| url.trim().strip_prefix("wss://"))
        .or_else(|| url.trim().strip_prefix("http://"))
        .or_else(|| url.trim().strip_prefix("https://"))
        .unwrap_or(url.trim());
    let authority = rest.split(&['/', '?', '#'][..]).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let host = if let Some(bracketed) = host_port.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1"
}

fn read_trimmed_file(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn token_from_remotes(home: &Path, url: &str) -> Option<String> {
    let raw = std::fs::read_to_string(home.join("remotes.json")).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    val.get(url)?
        .get("token")?
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Pure token lookup helper (testable without mutating process env).
fn resolve_token_with(url: &str, env_token: Option<&str>, home: Option<&Path>) -> Option<String> {
    if let Some(tok) = env_token.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(tok.to_string());
    }
    let home = home?;
    if let Some(tok) = token_from_remotes(home, url) {
        return Some(tok);
    }
    if is_loopback_url(url) {
        if let Some(tok) = read_trimmed_file(&home.join("daemon-token")) {
            return Some(tok);
        }
    }
    None
}

/// Resolves the auth token for `url` per connect attempt:
/// `TEACODE_TOKEN` -> `<TEACODE_HOME>/remotes.json[url]` -> `<TEACODE_HOME>/daemon-token` (loopback only).
pub fn resolve_token(url: &str) -> Option<String> {
    let env_token = std::env::var("TEACODE_TOKEN").ok();
    let home = teacode_home();
    resolve_token_with(url, env_token.as_deref(), home.as_deref())
}

fn client_hostname() -> String {
    let raw = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "desktop".to_string();
    }
    trimmed.chars().take(64).collect()
}

/// Dedicated JSON-RPC request ID for the initial `auth.hello` handshake.
/// App calls start at 1, so 0 never collides.
const HELLO_ID: u64 = 0;

/// How long after starting (or losing the connection) a local daemon is looked for eagerly:
/// it is most likely just starting, and answers within a second.
const EAGER_FOR: Duration = Duration::from_secs(30);
const EAGER_RETRY: Duration = Duration::from_millis(50);
const RETRY: Duration = Duration::from_secs(2);
/// Windows takes ~2 s to report a refused loopback connection (it retries first): give up on it
/// sooner. A listening daemon accepts at once, however busy it is.
const EAGER_CONNECT: Duration = Duration::from_millis(200);

/// The wait before the next attempt, `since` the client started or was last connected.
fn retry_delay(loopback: bool, since: Duration) -> Duration {
    if loopback && since < EAGER_FOR {
        EAGER_RETRY
    } else {
        RETRY
    }
}

/// tungstenite refuses frames over 16 MiB by default and drops the connection: a daemon that
/// doesn't know `previews` sends the longest sessions whole.
fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(512 << 20)).max_frame_size(Some(512 << 20))
}

async fn connect(url: &str, eager: bool) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, tungstenite::Error> {
    if eager {
        if let Some((host, port)) = crate::daemon_supervisor::host_port(url).filter(|_| !url.trim().starts_with("wss")) {
            let timeout = || std::io::Error::new(std::io::ErrorKind::TimedOut, "the daemon isn't listening yet");
            let tcp = tokio::time::timeout(EAGER_CONNECT, TcpStream::connect((host.as_str(), port))).await.map_err(|_| timeout())??;
            tcp.set_nodelay(true)?;
            let (ws, _) = tokio_tungstenite::client_async_with_config(url, MaybeTlsStream::Plain(tcp), Some(ws_config())).await?;
            return Ok(ws);
        }
    }
    let (ws, _) = tokio_tungstenite::connect_async_with_config(url, Some(ws_config()), true).await?;
    Ok(ws)
}

/// What the daemon sends: an answer (`id`) or an event (`method: "event"`). Its payload is
/// left as text until it's known what to decode it into.
#[derive(serde::Deserialize)]
struct Incoming<'a> {
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    method: Option<String>,
    #[serde(borrow, default)]
    params: Option<&'a RawValue>,
    #[serde(borrow, default)]
    result: Option<&'a RawValue>,
    #[serde(default)]
    error: Option<Value>,
}

/// One message from the daemon as the app takes it, or None for what it doesn't know.
fn decode(text: &str, pending_tags: &mut HashMap<u64, String>) -> Option<RpcInbox> {
    let msg = serde_json::from_str::<Incoming>(text).ok()?;
    if msg.method.as_deref() == Some("event") {
        let params = serde_json::from_str::<Value>(msg.params?.get()).ok()?;
        return parse_daemon_event(params).map(RpcInbox::Event);
    }
    let tag = pending_tags.remove(&msg.id?)?;
    if let Some(err) = msg.error {
        let why = err.get("message").and_then(|m| m.as_str()).unwrap_or("RPC error").to_string();
        return Some(RpcInbox::Response { tag, result: Err(why) });
    }
    let raw = msg.result.map_or("null", RawValue::get);
    if matches!(tag.as_str(), "session.get" | "session.resume") {
        return serde_json::from_str::<SessionDetail>(raw).ok().map(|d| RpcInbox::Session(Box::new(d)));
    }
    Some(RpcInbox::Response { tag, result: Ok(serde_json::from_str(raw).unwrap_or(Value::Null)) })
}

impl DaemonClient {
    /// The window's connection: it executes browser and tab commands for agents.
    pub fn spawn(url: String) -> (Self, mpsc::Receiver<RpcInbox>) {
        Self::spawn_with_capabilities(url, &["browser", "tabs"])
    }

    /// A connection that advertises only `capabilities` (the tray passes none, so the
    /// daemon never routes UI commands to it).
    pub fn spawn_with_capabilities(
        url: String,
        capabilities: &'static [&'static str],
    ) -> (Self, mpsc::Receiver<RpcInbox>) {
        let (out_tx, mut out_rx) = tokio_mpsc::unbounded_channel::<OutgoingCall>();
        let (in_tx, in_rx) = mpsc::channel::<RpcInbox>();

        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("failed to build tokio runtime");

            rt.block_on(async move {
                let loopback = is_loopback_url(&url);
                let mut since = Instant::now();
                // One report per outage: eager retries fail many times a second.
                let mut reported: Option<String> = None;
                loop {
                    let retry = retry_delay(loopback, since.elapsed());
                    let Some(token) = resolve_token(&url) else {
                        // A daemon starting for the first time writes it in a moment.
                        let why = "No token found".to_string();
                        if (!loopback || since.elapsed() > RETRY) && reported.as_ref() != Some(&why) {
                            let _ = in_tx.send(RpcInbox::AuthFailed(why.clone()));
                            reported = Some(why);
                        }
                        tokio::time::sleep(retry).await;
                        continue;
                    };

                    match connect(&url, retry == EAGER_RETRY).await {
                        Ok(ws_stream) => {
                            let (mut write, mut read) = ws_stream.split();

                            let hello_payload = json!({
                                "jsonrpc": "2.0",
                                "id": HELLO_ID,
                                "method": "auth.hello",
                                "params": {
                                    "token": token,
                                    "client": {
                                        "name": client_hostname(),
                                        "kind": "desktop",
                                        "capabilities": capabilities,
                                        "protocolVersion": crate::protocol::PROTOCOL_VERSION,
                                    }
                                }
                            })
                            .to_string();

                            if write.send(Message::Text(hello_payload.into())).await.is_err() {
                                let _ = in_tx.send(RpcInbox::Disconnected("Connection closed".into()));
                                tokio::time::sleep(Duration::from_secs(2)).await;
                                continue;
                            }

                            // Hold all other outgoing calls until auth.hello succeeds.
                            let hello_outcome = tokio::time::timeout(Duration::from_secs(10), async {
                                while let Some(incoming) = read.next().await {
                                    match incoming {
                                        Ok(Message::Text(text)) => {
                                            let Ok(val) = serde_json::from_str::<Value>(&text) else {
                                                continue;
                                            };
                                            if val.get("id").and_then(|v| v.as_u64()) == Some(HELLO_ID) {
                                                if let Some(err) = val.get("error") {
                                                    let code = err.get("code").and_then(|c| c.as_i64());
                                                    let msg = err
                                                        .get("message")
                                                        .and_then(|m| m.as_str())
                                                        .unwrap_or("Token rejected");
                                                    let hint = if code == Some(RPC_ERR_UNAUTHENTICATED) {
                                                        "Token rejected".to_string()
                                                    } else {
                                                        msg.to_string()
                                                    };
                                                    return Err(Ok(hint));
                                                }
                                                let res = val.get("result").cloned().unwrap_or(Value::Null);
                                                match serde_json::from_value::<AuthHelloResult>(res) {
                                                    Ok(parsed) => return Ok(parsed),
                                                    Err(_) => {
                                                        return Err(Ok("Unexpected sign-in response".to_string()));
                                                    }
                                                }
                                            }
                                        }
                                        Ok(Message::Close(_)) | Err(_) => return Err(Err("Connection closed".to_string())),
                                        _ => {}
                                    }
                                }
                                Err(Err("Connection closed".to_string()))
                            })
                            .await;

                            let hello_res = match hello_outcome {
                                Ok(Ok(res)) => res,
                                Ok(Err(Ok(auth_hint))) => {
                                    let _ = write.close().await;
                                    let _ = in_tx.send(RpcInbox::AuthFailed(auth_hint));
                                    tokio::time::sleep(Duration::from_secs(2)).await;
                                    continue;
                                }
                                Ok(Err(Err(disc))) => {
                                    let _ = in_tx.send(RpcInbox::Disconnected(disc));
                                    tokio::time::sleep(Duration::from_secs(2)).await;
                                    continue;
                                }
                                Err(_) => {
                                    let _ = write.close().await;
                                    let _ = in_tx.send(RpcInbox::AuthFailed("Sign-in timed out".into()));
                                    tokio::time::sleep(Duration::from_secs(2)).await;
                                    continue;
                                }
                            };

                            let _ = in_tx.send(RpcInbox::Authenticated(hello_res));
                            let _ = in_tx.send(RpcInbox::Connected);
                            reported = None;

                            let mut pending_tags: HashMap<u64, String> = HashMap::new();

                            loop {
                                tokio::select! {
                                    Some(call) = out_rx.recv() => {
                                        pending_tags.insert(call.id, call.tag);
                                        if write.send(Message::Text(call.payload.into())).await.is_err() {
                                            break;
                                        }
                                    }
                                    incoming = read.next() => {
                                        match incoming {
                                            Some(Ok(Message::Text(text))) => {
                                                if let Some(msg) = decode(&text, &mut pending_tags) {
                                                    let _ = in_tx.send(msg);
                                                }
                                            }
                                            Some(Ok(Message::Close(_))) | None => break,
                                            Some(Err(_)) => break,
                                            _ => {}
                                        }
                                    }
                                }
                            }

                            let _ = in_tx.send(RpcInbox::Disconnected("Connection closed".into()));
                            since = Instant::now();
                        }
                        Err(e) => {
                            let why = e.to_string();
                            if reported.as_ref() != Some(&why) {
                                let _ = in_tx.send(RpcInbox::Disconnected(why.clone()));
                                reported = Some(why);
                            }
                        }
                    }

                    tokio::time::sleep(retry_delay(loopback, since.elapsed())).await;
                }
            });
        });

        (
            Self {
                tx: out_tx,
                next_id: Arc::new(AtomicU64::new(1)),
            },
            in_rx,
        )
    }

    pub fn call(&self, tag: impl Into<String>, method: &str, params: Value) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        })
        .to_string();

        let _ = self.tx.send(OutgoingCall {
            id,
            tag: tag.into(),
            payload,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_daemon_is_looked_for_eagerly_at_first() {
        assert_eq!(retry_delay(true, Duration::ZERO), EAGER_RETRY);
        assert_eq!(retry_delay(true, EAGER_FOR), RETRY);
        assert_eq!(retry_delay(false, Duration::ZERO), RETRY);
    }

    #[test]
    fn answers_and_events_decode() {
        let mut tags = HashMap::from([(1, "models.list".to_string()), (2, "session.get".to_string()), (3, "x".to_string())]);
        assert!(matches!(
            decode(r#"{"jsonrpc":"2.0","id":1,"result":[1]}"#, &mut tags),
            Some(RpcInbox::Response { tag, result: Ok(v) }) if tag == "models.list" && v == json!([1])
        ));
        // A session that's gone answers null: nothing to show.
        assert!(decode(r#"{"jsonrpc":"2.0","id":2,"result":null}"#, &mut tags).is_none());
        assert!(matches!(
            decode(r#"{"jsonrpc":"2.0","id":3,"error":{"code":-1,"message":"no"}}"#, &mut tags),
            Some(RpcInbox::Response { result: Err(why), .. }) if why == "no"
        ));
        // Answered already, or never asked.
        assert!(decode(r#"{"jsonrpc":"2.0","id":3,"result":1}"#, &mut tags).is_none());
        assert!(matches!(
            decode(r#"{"jsonrpc":"2.0","method":"event","params":{"type":"session.deleted","sessionId":"s1"}}"#, &mut tags),
            Some(RpcInbox::Event(_))
        ));
    }

    #[test]
    fn detects_loopback_urls() {
        assert!(is_loopback_url("ws://127.0.0.1:4789"));
        assert!(is_loopback_url("ws://localhost:4789/ws"));
        assert!(is_loopback_url("wss://LOCALHOST:4789"));
        assert!(is_loopback_url("ws://[::1]:4789"));
        assert!(!is_loopback_url("ws://100.64.0.1:4789"));
        assert!(!is_loopback_url("wss://box.tailnet.ts.net:4789"));
    }

    #[test]
    fn resolves_token_precedence() {
        let dir = std::env::temp_dir().join(format!("teacode-rpc-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("daemon-token"), "local-owner-tok\n").unwrap();
        std::fs::write(
            dir.join("remotes.json"),
            r#"{"ws://100.64.0.1:4789":{"token":"remote-tok","deviceId":"d1"},"ws://127.0.0.1:4789":{"token":"loopback-remote-tok","deviceId":"d2"}}"#,
        )
        .unwrap();

        // 1. Env wins over everything.
        assert_eq!(
            resolve_token_with("ws://127.0.0.1:4789", Some("env-tok"), Some(&dir)).as_deref(),
            Some("env-tok")
        );
        // 2. remotes.json wins over daemon-token when entry exists.
        assert_eq!(
            resolve_token_with("ws://127.0.0.1:4789", None, Some(&dir)).as_deref(),
            Some("loopback-remote-tok")
        );
        assert_eq!(
            resolve_token_with("ws://100.64.0.1:4789", None, Some(&dir)).as_deref(),
            Some("remote-tok")
        );
        // 3. Loopback falls back to daemon-token when not in remotes.json.
        assert_eq!(
            resolve_token_with("ws://localhost:4797", None, Some(&dir)).as_deref(),
            Some("local-owner-tok")
        );
        // 4. Non-loopback never reads daemon-token.
        assert_eq!(
            resolve_token_with("ws://192.168.1.5:4789", None, Some(&dir)),
            None
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
