use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc as tokio_mpsc;
use tokio_tungstenite::tungstenite::Message;

use crate::protocol::DaemonEvent;

#[derive(Debug)]
pub enum RpcInbox {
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

impl DaemonClient {
    pub fn spawn(url: String) -> (Self, mpsc::Receiver<RpcInbox>) {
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
                    match tokio_tungstenite::connect_async(&url).await {
                        Ok((ws_stream, _)) => {
                            let _ = in_tx.send(RpcInbox::Connected);
                            let (mut write, mut read) = ws_stream.split();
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
                                                            if let Ok(ev) = serde_json::from_value::<DaemonEvent>(params.clone()) {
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
