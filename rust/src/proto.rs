//! Wire protocol: newline-delimited JSON over stdin/stdout.
//!
//! Request:  {"id": 1, "method": "spawn", "params": {...}}
//! Response: {"id": 1, "ok": true, "result": {...}}  |  {"id": 1, "ok": false, "error": {"message": "..."}}
//! Event:    {"event": "job.stdout", "data": {...}}   (unsolicited, no id)

use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::mpsc::Sender;

#[derive(Debug, Deserialize)]
pub struct Request {
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

pub fn parse_request(line: &str) -> Result<Request, String> {
    serde_json::from_str::<Request>(line).map_err(|e| format!("invalid request: {e}"))
}

pub fn ok(id: &Value, result: Value) -> Value {
    json!({ "id": id, "ok": true, "result": result })
}

pub fn err(id: &Value, message: impl Into<String>) -> Value {
    json!({ "id": id, "ok": false, "error": { "message": message.into() } })
}

pub fn event(name: &str, data: Value) -> Value {
    json!({ "event": name, "data": data })
}

/// Outbound channel shared by every thread. A single writer thread owns stdout,
/// so lines are never interleaved.
#[derive(Clone)]
pub struct Outbox(pub Sender<Value>);

impl Outbox {
    pub fn send(&self, v: Value) {
        // If the writer is gone the parent has disconnected; nothing useful to do.
        let _ = self.0.send(v);
    }
    pub fn emit(&self, name: &str, data: Value) {
        self.send(event(name, data));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_request() {
        let r = parse_request(r#"{"id":7,"method":"ping","params":{}}"#).unwrap();
        assert_eq!(r.method, "ping");
        assert_eq!(r.id, json!(7));
    }

    #[test]
    fn params_default_to_null() {
        let r = parse_request(r#"{"id":"a","method":"stats"}"#).unwrap();
        assert!(r.params.is_null());
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_request("not json").is_err());
        assert!(parse_request(r#"{"method":"x"}"#).is_err());
    }

    #[test]
    fn response_shapes() {
        let id = json!(1);
        assert_eq!(ok(&id, json!({"a":1}))["ok"], json!(true));
        assert_eq!(err(&id, "boom")["error"]["message"], json!("boom"));
        assert_eq!(event("x", json!(null))["event"], json!("x"));
    }
}
