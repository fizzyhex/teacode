use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc as tokio_mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::protocol::{parse_daemon_event, AuthHelloResult, DaemonEvent, RPC_ERR_UNAUTHENTICATED};

#[derive(Debug)]
pub enum RpcInbox {
    Authenticated(AuthHelloResult),
    AuthFailed(String),
    Connected,
    Disconnected(String),
    Event(DaemonEvent),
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
                loop {
                    let Some(token) = resolve_token(&url) else {
                        let _ = in_tx.send(RpcInbox::AuthFailed("No token found".into()));
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        continue;
                    };

                    match tokio_tungstenite::connect_async(&url).await {
                        Ok((ws_stream, _)) => {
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
                                                if let Ok(val) = serde_json::from_str::<Value>(&text) {
                                                    if val.get("method").and_then(|m| m.as_str()) == Some("event") {
                                                        if let Some(params) = val.get("params") {
                                                            if let Some(ev) = parse_daemon_event(params.clone()) {
                                                                let _ = in_tx.send(RpcInbox::Event(ev));
                                                            }
                                                        }
                                                    } else if let Some(id) = val.get("id").and_then(|v| v.as_u64()) {
                                                        if let Some(tag) = pending_tags.remove(&id) {
                                                            if let Some(err) = val.get("error") {
                                                                let msg = err
                                                                    .get("message")
                                                                    .and_then(|m| m.as_str())
                                                                    .unwrap_or("RPC error")
                                                                    .to_string();
                                                                let _ = in_tx.send(RpcInbox::Response { tag, result: Err(msg) });
                                                            } else {
                                                                let res = val.get("result").cloned().unwrap_or(Value::Null);
                                                                let _ = in_tx.send(RpcInbox::Response { tag, result: Ok(res) });
                                                            }
                                                        }
                                                    }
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
                        }
                        Err(e) => {
                            let _ = in_tx.send(RpcInbox::Disconnected(e.to_string()));
                        }
                    }

                    tokio::time::sleep(Duration::from_secs(2)).await;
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
