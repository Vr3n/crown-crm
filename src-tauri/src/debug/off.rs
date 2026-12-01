//! Release-build stand-in for [`super::live`].
//!
//! Every entry point is a no-op with the same signature, so `lib.rs`, `db` and
//! the command table compile unchanged while the tracing code, the file writer
//! and the `debug:span` event are all absent from the binary.

use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use crate::error::AppResult;

pub struct Span;

pub fn init(_dir: &Path, _app: tauri::AppHandle) {}

pub fn init_writer(_dir: &Path) {}

pub fn begin<F: FnOnce() -> Value>(
    _trace_id: &str,
    _kind: &'static str,
    _name: &str,
    _input: F,
) -> Span {
    Span
}

pub fn begin_with_parent<F: FnOnce() -> Value>(
    _trace_id: &str,
    _parent: Option<&str>,
    _kind: &'static str,
    _name: &str,
    _input: F,
) -> Span {
    Span
}

pub fn finish(_span: Span, _outcome: &AppResult<Value>) {}

pub fn on_sql(_sql: &str, _duration: Duration) {}

pub fn record_renderer(_records: Vec<Value>) {}

pub fn record_cache(_records: Vec<Value>) {}

pub fn recent() -> Value {
    serde_json::json!({ "spans": [], "cache": [] })
}

pub fn trace_connection(_conn: &mut rusqlite::Connection) {}
