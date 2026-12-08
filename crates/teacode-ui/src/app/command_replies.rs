//! Answers to the daemon's `browser.command` / `tab.command` events.

use serde_json::{json, Value};

/// Params for `browser.commandResult` / `tab.commandResult`.
///
/// Absent values are left out rather than sent as `null`: the daemon validates
/// `error` as an optional string, and an answer it rejects never reaches the
/// waiting agent, which then sits out the daemon's timeout. A failure always
/// carries a message.
pub(crate) fn command_result_params(request_id: &str, ok: bool, result: Option<Value>, error: Option<String>) -> Value {
    let mut params = json!({ "requestId": request_id, "ok": ok });
    if let Some(result) = result.filter(|r| !r.is_null()) {
        params["result"] = result;
    }
    let error = error.filter(|e| !e.trim().is_empty());
    match (ok, error) {
        (_, Some(e)) => params["error"] = json!(e),
        (false, None) => params["error"] = json!("The desktop app couldn't do that."),
        (true, None) => {}
    }
    params
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn success_has_no_null_error() {
        let p = command_result_params("br-1", true, Some(json!({ "output": "=> 2" })), None);
        assert_eq!(p, json!({ "requestId": "br-1", "ok": true, "result": { "output": "=> 2" } }));
        assert!(p.get("error").is_none());
    }

    #[test]
    fn failure_has_no_null_result_and_keeps_its_message() {
        let p = command_result_params("br-2", false, None, Some("Capture failed: x".into()));
        assert_eq!(p, json!({ "requestId": "br-2", "ok": false, "error": "Capture failed: x" }));
    }

    #[test]
    fn failure_without_a_message_still_says_something() {
        let p = command_result_params("br-3", false, Some(Value::Null), None);
        assert_eq!(p["error"], json!("The desktop app couldn't do that."));
        assert!(p.get("result").is_none());
    }
}
