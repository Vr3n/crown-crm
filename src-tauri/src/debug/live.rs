//! Span capture for debug builds.
//!
//! Spans nest through a thread-local stack. `begin` pushes a frame, `finish`
//! pops it and writes the record. The SQLite trace callback reads the top of
//! the stack, so every statement is parented to the command that ran it without
//! any repository knowing tracing exists.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use chrono::Local;
use serde_json::{json, Value};
use tauri::Emitter;

use crate::error::AppResult;

/// A single span larger than this is stored as a marker instead. The payload is
/// still on screen in the app; only the on-disk copy is clamped.
const MAX_RECORD_CHARS: usize = 200_000;
const RETENTION_DAYS: usize = 3;

/// What the debugger window can show. The file is the durable record; these
/// rings are what a window opened mid-session needs to catch up.
const MAX_RECENT_SPANS: usize = 4000;
const MAX_RECENT_CACHE: usize = 600;

static ENABLED: AtomicBool = AtomicBool::new(false);
static SEQ: AtomicU64 = AtomicU64::new(0);
static WRITER: OnceLock<Mutex<Writer>> = OnceLock::new();
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static RECENT_SPANS: Mutex<VecDeque<Value>> = Mutex::new(VecDeque::new());
static RECENT_CACHE: Mutex<VecDeque<Value>> = Mutex::new(VecDeque::new());

struct Writer {
    dir: PathBuf,
    file: Option<File>,
    date: String,
}

struct Frame {
    id: String,
    parent_id: Option<String>,
    trace_id: String,
    kind: &'static str,
    name: String,
    input: Value,
    started: Instant,
    started_at: i64,
}

thread_local! {
    static STACK: RefCell<Vec<Frame>> = RefCell::new(Vec::new());
}

/// A span that has been opened and not yet finished.
///
/// Dropping an unfinished span removes its frame without writing a record, so a
/// panic unwind cannot leave a stale frame parented to the next command.
pub struct Span {
    id: String,
    open: bool,
}

impl Drop for Span {
    fn drop(&mut self) {
        if self.open {
            let id = std::mem::take(&mut self.id);
            let _ = take_frame(&id);
        }
    }
}

/// Prepares the trace file and remembers the window handle used to stream spans
/// to the renderer.
pub fn init(dir: &Path, app: tauri::AppHandle) {
    init_writer(dir);
    let _ = APP.set(app);
}

/// Prepares the trace file without a window handle. Split out so a unit test can
/// exercise capture without a running app.
pub fn init_writer(dir: &Path) {
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let _ = WRITER.set(Mutex::new(Writer {
        dir: dir.to_path_buf(),
        file: None,
        date: String::new(),
    }));
    ENABLED.store(true, Ordering::Relaxed);
    prune(dir);
}

/// Opens a span as a child of the current one.
///
/// `input` is a closure so the payload is only built in debug builds.
pub fn begin(trace_id: &str, kind: &'static str, name: &str, input: impl FnOnce() -> Value) -> Span {
    begin_with_parent(trace_id, None, kind, name, input)
}

/// Opens a span under an explicit parent, falling back to the current frame.
///
/// The renderer passes its own call span id so the backend command shows up as a
/// child of the call that caused it rather than as a second root.
pub fn begin_with_parent(
    trace_id: &str,
    parent: Option<&str>,
    kind: &'static str,
    name: &str,
    input: impl FnOnce() -> Value,
) -> Span {
    if !ENABLED.load(Ordering::Relaxed) {
        return Span { id: String::new(), open: false };
    }
    let id = next_id();
    let parent_id = parent
        .map(str::to_string)
        .or_else(|| STACK.with(|stack| stack.borrow().last().map(|frame| frame.id.clone())));
    let frame = Frame {
        id: id.clone(),
        parent_id,
        trace_id: trace_id.to_string(),
        kind,
        name: name.to_string(),
        input: input(),
        started: Instant::now(),
        started_at: now_ms(),
    };
    STACK.with(|stack| stack.borrow_mut().push(frame));
    Span { id, open: true }
}

/// Closes a span with the outcome of the work it wrapped.
pub fn finish(mut span: Span, outcome: &AppResult<Value>) {
    span.open = false;
    let Some(frame) = take_frame(&span.id) else { return };
    let (status, output, error) = match outcome {
        Ok(value) => ("ok", value.clone(), Value::Null),
        Err(err) => (
            "error",
            Value::Null,
            json!({ "code": err.code, "message": err.message }),
        ),
    };
    emit(json!({
        "id": frame.id,
        "traceId": frame.trace_id,
        "parentId": frame.parent_id,
        "side": "backend",
        "kind": frame.kind,
        "name": frame.name,
        "startedAt": frame.started_at,
        "durationMs": frame.started.elapsed().as_secs_f64() * 1000.0,
        "status": status,
        "input": frame.input,
        "output": output,
        "error": error,
    }));
}

/// Records one statement against the span that is currently open.
///
/// Registered as the connection's profile callback, so it sees every statement
/// the repositories prepare, including the expanded parameter values.
pub fn on_sql(sql: &str, duration: Duration) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let Some((parent_id, trace_id)) = STACK.with(|stack| {
        stack
            .borrow()
            .last()
            .map(|frame| (frame.id.clone(), frame.trace_id.clone()))
    }) else {
        return;
    };
    let micros = duration.as_micros() as i64;
    emit(json!({
        "id": next_id(),
        "traceId": trace_id,
        "parentId": parent_id,
        "side": "backend",
        "kind": "sql",
        "name": summarize(sql),
        "startedAt": now_ms() - micros / 1000,
        "durationMs": duration.as_secs_f64() * 1000.0,
        "status": "ok",
        "input": { "sql": sql },
        "output": Value::Null,
        "error": Value::Null,
    }));
}

/// Writes spans produced by the renderer, so one trace is one ordered stream
/// regardless of which side produced a node.
///
/// They are also re-emitted as `debug:span`, which is how the debugger window
/// sees renderer spans: that window is a separate webview and shares no memory
/// with the one that made the call.
pub fn record_renderer(records: Vec<Value>) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    for record in records {
        publish(record);
    }
}

/// Renderer data-layer events (TanStack cache changes).
///
/// Kept off disk — they are high volume and derivable — but held in a ring and
/// re-emitted so the debugger window can show them live.
pub fn record_cache(records: Vec<Value>) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    for record in records {
        if let Ok(mut ring) = RECENT_CACHE.lock() {
            if ring.len() >= MAX_RECENT_CACHE {
                ring.pop_front();
            }
            ring.push_back(record.clone());
        }
        if let Some(app) = APP.get() {
            let _ = app.emit("debug:cache", &record);
        }
    }
}

/// Everything a freshly opened debugger window needs to catch up.
pub fn recent() -> Value {
    let spans: Vec<Value> = RECENT_SPANS
        .lock()
        .map(|ring| ring.iter().cloned().collect())
        .unwrap_or_default();
    let cache: Vec<Value> = RECENT_CACHE
        .lock()
        .map(|ring| ring.iter().cloned().collect())
        .unwrap_or_default();
    json!({ "spans": spans, "cache": cache })
}

/// Points the connection's profile callback at `on_sql`.
pub fn trace_connection(conn: &mut rusqlite::Connection) {
    use rusqlite::trace::{TraceEvent, TraceEventCodes};
    let _ = conn.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(|event: TraceEvent<'_>| {
        if let TraceEvent::Profile(stmt, duration) = event {
            let sql = stmt.expanded_sql().unwrap_or_else(|| stmt.sql().to_string());
            on_sql(&sql, duration);
        }
    }));
}

fn take_frame(id: &str) -> Option<Frame> {
    if id.is_empty() {
        return None;
    }
    STACK.with(|stack| {
        let mut stack = stack.borrow_mut();
        let index = stack.iter().position(|frame| frame.id == id)?;
        Some(stack.remove(index))
    })
}

fn next_id() -> String {
    format!("s{}", SEQ.fetch_add(1, Ordering::Relaxed))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// The first line of a statement, squeezed to one line for the tree row.
fn summarize(sql: &str) -> String {
    let flat = sql.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= 96 {
        return flat;
    }
    let mut short: String = flat.chars().take(95).collect();
    short.push('…');
    short
}

fn emit(record: Value) {
    publish(record);
}

/// The one path every span takes: clamp, remember, announce, persist.
fn publish(mut record: Value) {
    if let Ok(line) = serde_json::to_string(&record) {
        if line.len() > MAX_RECORD_CHARS {
            record["input"] = json!({ "$truncated": true, "$chars": line.len() });
            record["output"] = json!({ "$truncated": true, "$chars": line.len() });
        }
    }
    if let Ok(mut ring) = RECENT_SPANS.lock() {
        if ring.len() >= MAX_RECENT_SPANS {
            ring.pop_front();
        }
        ring.push_back(record.clone());
    }
    if let Some(app) = APP.get() {
        let _ = app.emit("debug:span", &record);
    }
    if let Ok(line) = serde_json::to_string(&record) {
        append(&line);
    }
}

fn append(line: &str) {
    let Some(writer) = WRITER.get() else { return };
    if let Ok(mut writer) = writer.lock() {
        writer.write_line(line);
    }
}

impl Writer {
    fn write_line(&mut self, line: &str) {
        let date = Local::now().format("%Y-%m-%d").to_string();
        if self.file.is_none() || self.date != date {
            let path = self.dir.join(format!("debug-{date}.jsonl"));
            match OpenOptions::new().create(true).append(true).open(&path) {
                Ok(file) => {
                    self.file = Some(file);
                    self.date = date;
                }
                Err(_) => return,
            }
        }
        if let Some(file) = self.file.as_mut() {
            let _ = writeln!(file, "{line}");
            let _ = file.flush();
        }
    }
}

/// Keeps the newest few days. Trace files are much larger than log files, so the
/// window is deliberately short.
fn prune(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if name.starts_with("debug-") && name.ends_with(".jsonl") {
                Some(path)
            } else {
                None
            }
        })
        .collect();
    files.sort();
    while files.len() > RETENTION_DAYS {
        let old = files.remove(0);
        let _ = fs::remove_file(old);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trace_file(dir: &Path) -> Vec<Value> {
        let path = dir.join(format!("debug-{}.jsonl", Local::now().format("%Y-%m-%d")));
        let Ok(text) = fs::read_to_string(path) else { return Vec::new() };
        text.lines()
            .map(|line| serde_json::from_str(line).expect("valid json line"))
            .collect()
    }

    /// The whole point of the feature: a statement run inside a command span is
    /// recorded, parented to that span, with its expanded parameters. A
    /// statement run outside one is not recorded, which keeps startup
    /// migrations and other background SQL out of the trace file.
    #[test]
    fn statements_nest_under_the_span_that_ran_them() {
        let dir = std::env::temp_dir().join(format!("crown-books-debug-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        init_writer(&dir);

        let mut conn = rusqlite::Connection::open_in_memory().expect("open memory db");
        trace_connection(&mut conn);
        conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);")
            .expect("schema");

        let span = begin("trace-1", "rpc", "masters:units:list", || json!({ "args": [] }));
        conn.query_row("SELECT name FROM t WHERE id = ?1", [7], |_| Ok(())).ok();
        finish(span, &Ok(json!({ "rows": 0 })));

        let records = trace_file(&dir);
        let rpc = records
            .iter()
            .find(|record| record["kind"] == "rpc")
            .expect("the command span");
        assert_eq!(rpc["traceId"], "trace-1");
        assert_eq!(rpc["name"], "masters:units:list");
        assert_eq!(rpc["status"], "ok");
        assert_eq!(rpc["output"]["rows"], 0);

        let sql = records
            .iter()
            .find(|record| record["kind"] == "sql")
            .expect("the statement span");
        assert_eq!(sql["traceId"], "trace-1");
        assert_eq!(sql["parentId"], rpc["id"], "statement nests under the command");
        assert!(
            sql["input"]["sql"].as_str().unwrap_or_default().contains("WHERE id = 7"),
            "parameters are expanded so the view shows real values"
        );

        let before = records.len();
        conn.execute_batch("CREATE TABLE u (id INTEGER PRIMARY KEY);").expect("schema");
        assert_eq!(trace_file(&dir).len(), before, "no span, no record");
    }
}
