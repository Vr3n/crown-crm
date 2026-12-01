//! Span capture for debug builds.
//!
//! Spans nest through a thread-local stack. `begin` pushes a frame, `finish`
//! pops it and writes the record. The SQLite trace callback reads the top of
//! the stack, so every statement is parented to the command that ran it without
//! any repository knowing tracing exists.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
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

/// Bumped when the on-disk record shape changes in a way a reader must notice.
const TRACE_FORMAT: u32 = 1;

/// Cache events go to disk at most once per key per second, and never more than
/// this many times per run. Both bounds are what keep the file useful instead of
/// growing with every cache tick.
const CACHE_BUCKET_MS: i64 = 1_000;
const MAX_CACHE_LINES: usize = 2_000;
const MAX_CACHE_KEYS: usize = 2_000;
const MAX_CACHE_KEY_CHARS: usize = 200;

/// A shapes-mode array keeps its length and a sample of its items, so a ten
/// thousand row result does not become ten thousand placeholders on disk.
const MAX_SHAPE_ITEMS: usize = 8;
const MAX_SHAPE_KEYS: usize = 200;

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

/// How much of a span's payload reaches the file.
///
/// `Full` writes what the window shows. `Shapes` keeps the structure a reader
/// needs to follow a call, and drops every value, so the file can sit on a
/// machine that holds real books. The window always receives `Full`; redaction
/// happens on the way to disk and nowhere else.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TraceMode {
    Full,
    Shapes,
}

impl TraceMode {
    /// Chosen once per run. `tauri dev` and an unset variable both mean full.
    fn from_env() -> Self {
        match std::env::var("CROWN_BOOKS_DEBUG_TRACE").as_deref() {
            Ok("shapes") => Self::Shapes,
            _ => Self::Full,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Shapes => "shapes",
        }
    }
}

struct Writer {
    dir: PathBuf,
    file: Option<File>,
    date: String,
    mode: TraceMode,
    /// Query key to the second it was last written in. Cache events are
    /// coalesced through this, so a fetch loop cannot write a line per tick.
    cache_seconds: HashMap<String, i64>,
    cache_lines: usize,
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
    init_writer_with(dir, TraceMode::from_env());
}

fn init_writer_with(dir: &Path, mode: TraceMode) {
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let _ = WRITER.set(Mutex::new(Writer {
        dir: dir.to_path_buf(),
        file: None,
        date: String::new(),
        mode,
        cache_seconds: HashMap::new(),
        cache_lines: 0,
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
/// The window gets every event with its payload. The file gets a trimmed entry
/// (key, action, status, no data) at most once per key per second, capped per
/// run: a cache event has no trace id, so its durable use is placing a
/// staleness story in time, not replaying the payloads.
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
        persist_cache(&record);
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

/// One trace lifted out of the ring, ready to be written as a trace file.
pub struct TraceExport {
    /// The JSONL: the same header and line shape the day file uses, so the CLI,
    /// the MCP server and the window's own reader take it unchanged.
    pub text: String,
    /// The renderer call that names the trace, for the save dialog's title.
    pub channel: String,
    /// Epoch ms of the trace's earliest span, for the default file name.
    pub started_at: i64,
}

/// Builds a trace file for one trace from the ring, not from the day file.
///
/// The ring is what the window is showing, and a trace that started before
/// midnight lives in two day files. The mode follows the durable file's, so a
/// machine keeping shapes on disk cannot leak values through an export.
pub fn export_trace(trace_id: &str) -> Result<TraceExport, String> {
    let mut spans: Vec<Value> = RECENT_SPANS
        .lock()
        .map_err(|_| "The trace buffer is unavailable".to_string())?
        .iter()
        .filter(|record| record.get("traceId").and_then(Value::as_str) == Some(trace_id))
        .cloned()
        .collect();
    if spans.is_empty() {
        return Err(format!("Trace {trace_id} is no longer in the buffer"));
    }
    spans.sort_by_key(|record| started_at(record));

    let text = export_text(trace_id, &spans, current_mode())?;
    let channel = channel_of(&spans);
    let started_at = started_at(&spans[0]);
    Ok(TraceExport { text, channel, started_at })
}

/// The file body: one header naming the mode, then the trace's spans. Split out
/// from the ring lookup so the text can be checked without the global buffer.
fn export_text(trace_id: &str, spans: &[Value], mode: TraceMode) -> Result<String, String> {
    let header = json!({
        "type": "header",
        "format": TRACE_FORMAT,
        "mode": mode.label(),
        "at": now_ms(),
        "traceId": trace_id,
        "channel": channel_of(spans),
    });

    let mut text = String::new();
    for record in std::iter::once(header).chain(spans.iter().map(|span| match mode {
        TraceMode::Full => span.clone(),
        TraceMode::Shapes => redact_record(span),
    })) {
        let line = serde_json::to_string(&record).map_err(|err| err.to_string())?;
        text.push_str(&line);
        text.push('\n');
    }
    Ok(text)
}

fn started_at(record: &Value) -> i64 {
    record.get("startedAt").and_then(Value::as_i64).unwrap_or(0)
}

/// The renderer call the window names the trace after. A work span opens
/// beneath it and carries a query key, which is not what the trace is called.
fn channel_of(spans: &[Value]) -> String {
    let named = spans.iter().find(|record| {
        record.get("side").and_then(Value::as_str) == Some("renderer")
            && record.get("kind").and_then(Value::as_str) != Some("query")
    });
    named
        .or_else(|| spans.first())
        .and_then(|record| record.get("name").and_then(Value::as_str))
        .unwrap_or("trace")
        .to_string()
}

/// The mode the durable file is using. An export follows it, so a machine that
/// keeps shapes on disk cannot hand out values through the export button. A
/// store that was never initialised (a unit test) is a full-payload one.
fn current_mode() -> TraceMode {
    WRITER
        .get()
        .and_then(|writer| writer.lock().ok())
        .map(|writer| writer.mode)
        .unwrap_or(TraceMode::Full)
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

fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    text.chars().take(max).collect()
}

/// The on-disk copy of a span when the mode is `shapes`.
///
/// The structural fields survive, because they are what a reader follows: id,
/// parent link, trace id, channel, timing, status, source stack. Everything
/// else is treated as a value, so a field added to a span later is redacted by
/// default instead of being written by accident. A statement's text is the one
/// that is easy to miss: `sqlite3_expanded_sql` inlines the bound literals, so
/// it carries the same data the input did.
fn redact_record(record: &Value) -> Value {
    const STRUCTURAL: &[&str] = &[
        "id",
        "traceId",
        "parentId",
        "side",
        "kind",
        "name",
        "startedAt",
        "durationMs",
        "status",
        "type",
        "format",
        "mode",
        "at",
        "action",
        "route",
        "stack",
    ];

    let Some(map) = record.as_object() else {
        return redact_value(record);
    };
    let is_sql = record.get("kind").and_then(Value::as_str) == Some("sql");
    let mut out = serde_json::Map::new();

    for (key, value) in map {
        match key.as_str() {
            "name" if is_sql => {
                let summary = record
                    .get("input")
                    .and_then(|input| input.get("sql"))
                    .and_then(Value::as_str)
                    .map(|sql| summarize(&redact_sql(sql)))
                    .unwrap_or_else(|| "[sql]".to_string());
                out.insert(key.clone(), Value::String(summary));
            }
            "input" if is_sql => {
                let sql = value.get("sql").and_then(Value::as_str).map(redact_sql);
                let shaped = match sql {
                    // Kept as a string under `sql`, so the CLI and MCP readers
                    // keep working against a shapes file.
                    Some(sql) => json!({ "sql": sql }),
                    None => redact_value(value),
                };
                out.insert(key.clone(), shaped);
            }
            "input" | "output" => {
                out.insert(key.clone(), redact_value(value));
            }
            "error" => {
                out.insert(key.clone(), redact_error(value));
            }
            structural if STRUCTURAL.contains(&structural) => {
                out.insert(key.clone(), value.clone());
            }
            _ => {
                out.insert(key.clone(), redact_value(value));
            }
        }
    }

    Value::Object(out)
}

fn redact_error(value: &Value) -> Value {
    if value.is_null() {
        return Value::Null;
    }
    if let Some(message) = value.get("message").and_then(Value::as_str) {
        let mut out = value.clone();
        out["message"] = Value::String(format!("[redacted {} chars]", message.chars().count()));
        return out;
    }
    if let Some(message) = value.as_str() {
        return Value::String(format!("[redacted {} chars]", message.chars().count()));
    }
    redact_value(value)
}

/// Structure and type, never a value. Markers use a `$` key so a reader can tell
/// a shaped leaf from real object data at a glance.
fn redact_value(value: &Value) -> Value {
    match value {
        Value::Null => Value::Null,
        Value::Bool(flag) => json!({ "$bool": flag }),
        Value::Number(_) => json!({ "$num": true }),
        Value::String(text) => json!({ "$str": text.chars().count() }),
        Value::Array(items) => {
            let kept: Vec<Value> = items
                .iter()
                .take(MAX_SHAPE_ITEMS)
                .map(redact_value)
                .collect();
            json!({ "$arr": items.len(), "$items": kept })
        }
        Value::Object(map) => {
            let mut shaped = serde_json::Map::new();
            for (key, item) in map.iter().take(MAX_SHAPE_KEYS) {
                shaped.insert(key.clone(), redact_value(item));
            }
            Value::Object(shaped)
        }
    }
}

/// Replaces every literal with `?`, the way SQLite's own normalizer sanitises a
/// query, while keeping identifiers, keywords, spacing and parameter markers.
/// Quoted identifiers are copied through: a table or column name is schema, not
/// a customer value.
fn redact_sql(sql: &str) -> String {
    let chars: Vec<char> = sql.chars().collect();
    let mut out = String::with_capacity(sql.len());
    let mut index = 0;
    let mut previous: Option<char> = None;

    while index < chars.len() {
        let ch = chars[index];

        if ch == '\'' {
            index += 1;
            while index < chars.len() {
                if chars[index] == '\'' {
                    if chars.get(index + 1) == Some(&'\'') {
                        index += 2;
                        continue;
                    }
                    index += 1;
                    break;
                }
                index += 1;
            }
            out.push('?');
            previous = Some('?');
            continue;
        }

        if ch == '-' && chars.get(index + 1) == Some(&'-') {
            index += 2;
            while index < chars.len() && chars[index] != '\n' {
                index += 1;
            }
            out.push(' ');
            previous = Some(' ');
            continue;
        }

        if ch == '/' && chars.get(index + 1) == Some(&'*') {
            index += 2;
            while index < chars.len() {
                if chars[index] == '*' && chars.get(index + 1) == Some(&'/') {
                    index += 2;
                    break;
                }
                index += 1;
            }
            out.push(' ');
            previous = Some(' ');
            continue;
        }

        if ch == '"' || ch == '`' || ch == '[' {
            let close = if ch == '[' { ']' } else { ch };
            out.push(ch);
            index += 1;
            while index < chars.len() {
                let next = chars[index];
                out.push(next);
                index += 1;
                if next == close {
                    if chars.get(index) == Some(&close) {
                        out.push(close);
                        index += 1;
                        continue;
                    }
                    break;
                }
            }
            previous = Some(close);
            continue;
        }

        if is_number_start(&chars, index, previous) {
            index = consume_number(&chars, index);
            out.push('?');
            previous = Some('?');
            continue;
        }

        out.push(ch);
        previous = Some(ch);
        index += 1;
    }

    out
}

/// A digit after `:`, `$`, `?`, `@` or a letter belongs to a name or a numbered
/// parameter, not to a literal, so it must be left alone.
fn continues_identifier(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '?' | ':' | '@' | '$' | '#' | '.')
}

fn is_number_start(chars: &[char], index: usize, previous: Option<char>) -> bool {
    if previous.is_some_and(continues_identifier) {
        return false;
    }
    let ch = chars[index];
    if ch.is_ascii_digit() {
        return true;
    }
    ch == '.'
        && chars
            .get(index + 1)
            .is_some_and(|next| next.is_ascii_digit())
}

fn consume_number(chars: &[char], mut index: usize) -> usize {
    if chars[index] == '0'
        && chars
            .get(index + 1)
            .is_some_and(|next| *next == 'x' || *next == 'X')
    {
        index += 2;
        while index < chars.len() && chars[index].is_ascii_hexdigit() {
            index += 1;
        }
        return index;
    }

    while index < chars.len() && (chars[index].is_ascii_digit() || chars[index] == '.') {
        index += 1;
    }

    if chars
        .get(index)
        .is_some_and(|next| *next == 'e' || *next == 'E')
    {
        let mut lookahead = index + 1;
        if chars
            .get(lookahead)
            .is_some_and(|next| *next == '+' || *next == '-')
        {
            lookahead += 1;
        }
        if chars
            .get(lookahead)
            .is_some_and(|next| next.is_ascii_digit())
        {
            index = lookahead;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
        }
    }

    index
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
    persist(&record);
}

fn persist(record: &Value) {
    let Some(writer) = WRITER.get() else { return };
    if let Ok(mut writer) = writer.lock() {
        writer.persist(record);
    }
}

fn persist_cache(record: &Value) {
    let Some(writer) = WRITER.get() else { return };
    if let Ok(mut writer) = writer.lock() {
        writer.persist_cache(record);
    }
}

impl Writer {
    /// The only writer to disk, so the mode is applied in exactly one place.
    fn persist(&mut self, record: &Value) {
        let stored = match self.mode {
            TraceMode::Full => record.clone(),
            TraceMode::Shapes => redact_record(record),
        };
        if let Ok(line) = serde_json::to_string(&stored) {
            self.write_line(&line);
        }
    }

    /// One line per key per second, and never more than `MAX_CACHE_LINES` per
    /// run. The payload is dropped: it is already on the span that fetched it,
    /// and keeping it would make the file grow with the data it is tracing.
    fn persist_cache(&mut self, record: &Value) {
        let at = record.get("at").and_then(Value::as_i64).unwrap_or_else(now_ms);
        let key = record.get("key").and_then(Value::as_str).unwrap_or("mutation");
        let second = at.div_euclid(CACHE_BUCKET_MS);
        if self.cache_seconds.get(key) == Some(&second) || self.cache_lines >= MAX_CACHE_LINES {
            return;
        }
        if self.cache_seconds.len() >= MAX_CACHE_KEYS {
            self.cache_seconds.clear();
        }
        self.cache_seconds.insert(key.to_string(), second);
        self.cache_lines += 1;

        let mut entry = json!({
            "type": "cache",
            "id": record.get("id").cloned().unwrap_or(Value::Null),
            "at": at,
            "kind": record.get("kind").cloned().unwrap_or(Value::Null),
            "action": record.get("action").cloned().unwrap_or(Value::Null),
            "status": record.get("status").cloned().unwrap_or(Value::Null),
            "key": truncate(key, MAX_CACHE_KEY_CHARS),
        });
        if let Some(error) = record.get("error").filter(|value| !value.is_null()) {
            entry["error"] = error.clone();
        }
        if let Some(duration) = record.get("durationMs").filter(|value| value.is_number()) {
            entry["durationMs"] = duration.clone();
        }
        self.persist(&entry);
    }

    fn write_line(&mut self, line: &str) {
        let date = Local::now().format("%Y-%m-%d").to_string();
        if self.file.is_none() || self.date != date {
            let path = self.dir.join(format!("debug-{date}.jsonl"));
            match OpenOptions::new().create(true).append(true).open(&path) {
                Ok(mut file) => {
                    // One header per run, so a reader knows whether the lines
                    // after it hold values or shapes.
                    let header = json!({
                        "type": "header",
                        "format": TRACE_FORMAT,
                        "mode": self.mode.label(),
                        "at": now_ms(),
                    });
                    let _ = writeln!(file, "{header}");
                    let _ = file.flush();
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

    fn temp_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("crown-books-debug-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn writer_in(dir: &Path, mode: TraceMode) -> Writer {
        fs::create_dir_all(dir).expect("trace dir");
        Writer {
            dir: dir.to_path_buf(),
            file: None,
            date: String::new(),
            mode,
            cache_seconds: HashMap::new(),
            cache_lines: 0,
        }
    }

    fn text_of(dir: &Path) -> String {
        let path = dir.join(format!("debug-{}.jsonl", Local::now().format("%Y-%m-%d")));
        fs::read_to_string(path).unwrap_or_default()
    }

    /// The whole point of the feature: a statement run inside a command span is
    /// recorded, parented to that span, with its expanded parameters. A
    /// statement run outside one is not recorded, which keeps startup
    /// migrations and other background SQL out of the trace file.
    #[test]
    fn statements_nest_under_the_span_that_ran_them() {
        let dir = temp_dir("sql");
        init_writer_with(&dir, TraceMode::Full);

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

    /// The acceptance gate for issue 48: an account name, a GSTIN, an address
    /// and an amount must not survive shapes mode, and the structure a reader
    /// needs must.
    #[test]
    fn shapes_mode_keeps_structure_and_drops_values() {
        let record = json!({
            "id": "s1",
            "traceId": "t1",
            "parentId": null,
            "side": "backend",
            "kind": "rpc",
            "name": "accounts:list",
            "startedAt": 1,
            "durationMs": 2.5,
            "status": "ok",
            "input": { "args": [{ "companyId": 7 }] },
            "output": [
                { "name": "Acme Traders", "gstin": "27ABCDE1234F1Z5", "address": "12 MG Road", "balance": 1200.5 },
                { "name": "Beta Stores", "gstin": "29AAAAA0000A1Z5", "address": "5 Church St", "balance": -4.0 }
            ],
            "error": null
        });

        let shapes = redact_record(&record);
        let text = serde_json::to_string(&shapes).expect("json");

        for needle in ["Acme", "27ABCDE1234F1Z5", "MG Road", "1200.5", "Beta"] {
            assert!(!text.contains(needle), "{needle} must not reach the file");
        }
        assert_eq!(shapes["id"], "s1", "identity is structure");
        assert_eq!(shapes["name"], "accounts:list", "the channel is structure");
        assert_eq!(shapes["durationMs"], 2.5, "timing is structure");
        assert_eq!(shapes["output"]["$arr"], 2, "array length is kept");
        assert_eq!(shapes["output"]["$items"][0]["name"]["$str"], 12);
        assert_eq!(shapes["output"]["$items"][0]["balance"]["$num"], true);
        assert_eq!(shapes["input"]["args"]["$arr"], 1);
    }

    /// `sqlite3_expanded_sql` inlines the bound literals, so the statement is a
    /// payload. A quoted identifier is schema and stays readable.
    #[test]
    fn shapes_mode_redacts_expanded_sql_literals() {
        let sql = "SELECT id, name FROM parties WHERE gstin = '27ABCDE1234F1Z5' \
                   AND balance > 1200.5 AND city = 'Mumbai' AND id = ?1";
        assert_eq!(
            redact_sql(sql),
            "SELECT id, name FROM parties WHERE gstin = ? \
             AND balance > ? AND city = ? AND id = ?1"
        );

        assert_eq!(
            redact_sql(r#"SELECT "party name" FROM t WHERE x = 'a''b' AND y = :y1"#),
            r#"SELECT "party name" FROM t WHERE x = ? AND y = :y1"#
        );

        let commented = redact_sql("SELECT 1 -- 27ABCDE1234F1Z5\n/* Mumbai */");
        assert!(!commented.contains("27ABCDE1234F1Z5"));
        assert!(!commented.contains("Mumbai"));
    }

    #[test]
    fn shapes_mode_redacts_a_statement_span() {
        let record = json!({
            "id": "s2",
            "traceId": "t1",
            "parentId": "s1",
            "side": "backend",
            "kind": "sql",
            "name": "SELECT name FROM parties WHERE gstin = '27ABCDE1234F1Z5'",
            "startedAt": 1,
            "durationMs": 0.2,
            "status": "ok",
            "input": { "sql": "SELECT name FROM parties WHERE gstin = '27ABCDE1234F1Z5' AND balance = 1200.5" },
            "output": null,
            "error": null
        });

        let shapes = redact_record(&record);
        let text = serde_json::to_string(&shapes).expect("json");
        assert!(!text.contains("27ABCDE1234F1Z5"));
        assert!(!text.contains("1200.5"));
        assert_eq!(
            shapes["input"]["sql"],
            "SELECT name FROM parties WHERE gstin = ? AND balance = ?",
            "the reader still gets a statement, with placeholders"
        );
        assert_eq!(
            shapes["name"],
            "SELECT name FROM parties WHERE gstin = ? AND balance = ?"
        );

        let error = redact_record(&json!({
            "error": { "code": "PARTY_MISSING", "message": "Party Acme Traders not found" }
        }));
        assert_eq!(error["error"]["code"], "PARTY_MISSING");
        assert_eq!(error["error"]["message"], "[redacted 28 chars]");
    }

    #[test]
    fn shapes_mode_redacts_a_field_it_has_never_seen() {
        let shapes = redact_record(&json!({
            "id": "s1",
            "traceId": "t1",
            "parentId": null,
            "side": "backend",
            "kind": "rpc",
            "name": "accounts:list",
            "startedAt": 1,
            "durationMs": 2,
            "status": "ok",
            "headers": { "x-party": "Acme Traders" }
        }));
        let text = serde_json::to_string(&shapes).expect("json");
        assert!(!text.contains("Acme"), "an unknown field is a value by default");
        assert_eq!(shapes["headers"]["x-party"]["$str"], 12);
        assert_eq!(shapes["name"], "accounts:list");
    }

    #[test]
    fn the_file_starts_with_a_header_that_names_the_mode() {
        let dir = temp_dir("header");
        let mut writer = writer_in(&dir, TraceMode::Shapes);
        let record = json!({
            "id": "s1",
            "traceId": "t1",
            "kind": "rpc",
            "name": "accounts:list",
            "input": { "note": "Acme Traders" },
            "output": null
        });
        writer.persist(&record);
        writer.persist(&record);

        let records = trace_file(&dir);
        assert_eq!(records[0]["type"], "header");
        assert_eq!(records[0]["format"], TRACE_FORMAT);
        assert_eq!(records[0]["mode"], "shapes");
        assert_eq!(
            records.iter().filter(|record| record["type"] == "header").count(),
            1,
            "one header per run, not per line"
        );
        assert!(!text_of(&dir).contains("Acme"), "the file holds shapes only");
    }

    /// Issue 51: a trace lifted out of the ring is a file a reader takes away.
    /// It holds exactly one trace, and the header says what the payloads are.
    #[test]
    fn exports_one_trace_as_a_file_a_reader_can_load() {
        let spans = vec![
            json!({
                "id": "r1", "traceId": "trace-a", "parentId": null, "side": "renderer",
                "kind": "rpc", "name": "accounts:groups", "startedAt": 1_000,
                "durationMs": 12, "status": "ok", "input": { "args": [{}] },
                "output": [{ "id": 1, "name": "Assets" }], "error": null
            }),
            json!({
                "id": "s1", "traceId": "trace-a", "parentId": "r1", "side": "backend",
                "kind": "sql", "name": "SELECT id FROM account_groups", "startedAt": 1_001,
                "durationMs": 0.4, "status": "ok",
                "input": { "sql": "SELECT id FROM account_groups" }, "output": null, "error": null
            }),
            json!({
                "id": "r2", "traceId": "trace-b", "parentId": null, "side": "renderer",
                "kind": "rpc", "name": "units:list", "startedAt": 1_100,
                "durationMs": 3, "status": "ok", "input": null, "output": null, "error": null
            })
        ];

        let text = export_text("trace-a", &spans[..2], TraceMode::Full).expect("export");
        let records: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).expect("one json record per line"))
            .collect();

        assert_eq!(records.len(), 3, "the header and the trace's two spans");
        assert_eq!(records[0]["type"], "header");
        assert_eq!(records[0]["format"], TRACE_FORMAT);
        assert_eq!(records[0]["mode"], "full");
        assert_eq!(records[0]["traceId"], "trace-a");
        assert_eq!(records[0]["channel"], "accounts:groups");
        assert_eq!(records[1]["id"], "r1");
        assert_eq!(records[1]["output"][0]["name"], "Assets", "an export keeps values");
        assert_eq!(records[2]["parentId"], "r1", "the tree still nests");
        assert!(!text.contains("units:list"), "a second trace stays out");
    }

    /// The mode belongs to the durable file, so an export cannot hand out what a
    /// shapes machine deliberately withheld.
    #[test]
    fn an_export_follows_the_shapes_mode() {
        let spans = vec![json!({
            "id": "r1", "traceId": "trace-a", "parentId": null, "side": "renderer",
            "kind": "rpc", "name": "parties:list", "startedAt": 1_000,
            "durationMs": 12, "status": "ok",
            "input": { "args": [{ "gstin": "27ABCDE1234F1Z5" }] },
            "output": [{ "name": "Acme Traders" }], "error": null
        })];

        let text = export_text("trace-a", &spans, TraceMode::Shapes).expect("export");
        assert!(!text.contains("Acme"), "a shapes machine exports shapes");
        assert!(!text.contains("27ABCDE1234F1Z5"));
        assert!(text.contains("\"mode\":\"shapes\""), "the header says so");
        assert!(text.contains("\"name\":\"parties:list\""), "structure survives");
    }

    /// The command exports from the ring, because the ring is what the window is
    /// showing and a trace can straddle a midnight rotation.
    #[test]
    fn exports_the_trace_the_ring_is_holding_by_id() {
        for record in [
            json!({ "id": "ring1", "traceId": "ring-a", "parentId": null, "side": "renderer",
                    "kind": "rpc", "name": "accounts:groups", "startedAt": 5,
                    "durationMs": 1, "status": "ok", "input": null, "output": null, "error": null }),
            json!({ "id": "ring2", "traceId": "ring-b", "parentId": null, "side": "renderer",
                    "kind": "rpc", "name": "units:list", "startedAt": 9,
                    "durationMs": 1, "status": "ok", "input": null, "output": null, "error": null }),
        ] {
            publish(record);
        }

        let exported = export_trace("ring-a").expect("trace is in the ring");
        assert!(exported.text.contains("ring-a"));
        assert!(!exported.text.contains("ring-b"));
        assert_eq!(exported.channel, "accounts:groups");
        assert_eq!(exported.started_at, 5);

        assert!(export_trace("ring-gone").is_err(), "a trace that aged out is an error");
    }

    #[test]
    fn cache_events_are_written_once_per_key_per_second() {
        let dir = temp_dir("cache");
        let mut writer = writer_in(&dir, TraceMode::Full);

        for tick in 0..5 {
            writer.persist_cache(&json!({
                "id": format!("c{tick}"),
                "at": 10_000 + tick,
                "kind": "query",
                "action": "success",
                "key": "[\"accounts\"]",
                "status": "success",
                "durationMs": 3.5,
                "data": { "name": "Acme Traders" }
            }));
        }
        writer.persist_cache(&json!({
            "id": "c9", "at": 11_000, "kind": "query", "action": "invalidate",
            "key": "[\"accounts\"]", "status": "success"
        }));
        writer.persist_cache(&json!({
            "id": "c10", "at": 10_500, "kind": "mutation", "action": "success",
            "key": "[\"voucher\"]", "status": "success"
        }));

        let records = trace_file(&dir);
        let cache: Vec<&Value> = records.iter().filter(|record| record["type"] == "cache").collect();
        assert_eq!(cache.len(), 3, "one per key per second, plus the next second");
        assert_eq!(cache[0]["id"], "c0");
        assert_eq!(cache[0]["durationMs"], 3.5, "timing is structure and survives");
        assert_eq!(cache[1]["id"], "c9");
        assert_eq!(cache[2]["id"], "c10");
        assert!(
            cache[0].get("data").is_none() && !text_of(&dir).contains("Acme"),
            "payloads stay in the window ring, not the file"
        );
    }

    #[test]
    fn cache_writes_stop_at_the_session_cap() {
        let dir = temp_dir("cache-cap");
        let mut writer = writer_in(&dir, TraceMode::Full);

        for tick in 0..(MAX_CACHE_LINES + 25) {
            writer.persist_cache(&json!({
                "id": tick,
                "at": tick as i64 * 2_000,
                "kind": "query",
                "action": "fetch",
                "key": "[\"accounts\"]",
                "status": "pending"
            }));
        }

        let records = trace_file(&dir);
        let cache = records.iter().filter(|record| record["type"] == "cache").count();
        assert_eq!(cache, MAX_CACHE_LINES, "the file growth bound is the cap");
    }

    #[test]
    fn shapes_mode_redacts_a_cache_key() {
        let dir = temp_dir("cache-shapes");
        let mut writer = writer_in(&dir, TraceMode::Shapes);
        writer.persist_cache(&json!({
            "id": "c1",
            "at": 5,
            "kind": "query",
            "action": "success",
            "key": "[\"party\",\"Acme Traders\"]",
            "status": "success",
            "error": "Party Acme Traders not found"
        }));

        let records = trace_file(&dir);
        let entry = records
            .iter()
            .find(|record| record["type"] == "cache")
            .expect("cache line");
        assert_eq!(entry["action"], "success");
        assert_eq!(entry["status"], "success");
        assert!(entry["key"]["$str"].is_number(), "the key keeps its length only");
        assert_eq!(entry["error"], "[redacted 28 chars]");
        assert!(!text_of(&dir).contains("Acme"));
    }
}
