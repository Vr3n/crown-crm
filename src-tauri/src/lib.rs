#![recursion_limit = "256"]
//! Crown Books desktop shell.
//!
//! Electron's main process is replaced by this crate: the React renderer talks
//! to one Tauri command, `rpc`, which dispatches on the same channel strings the
//! preload bridge already used. SQLite runs in-process through `rusqlite`.

pub mod access;
pub mod audit;
pub mod auth;
pub mod backup;
pub mod dashboard;
pub mod db;
pub mod debug;
pub mod error;
pub mod export;
pub mod filing;
pub mod identity;
pub mod inventory;
pub mod json;
pub mod license;
pub mod logging;
pub mod masters;
pub mod numbering;
pub mod paths;
pub mod reports;
pub mod rpc;
pub mod search;
pub mod state;
pub mod summaries;
pub mod vouchers;

use serde_json::{json, Value};

/// The single entry point for every renderer call.
///
/// Returns the `IpcResult` envelope the preload bridge unwraps: failures are
/// data, not rejected promises, so the renderer keeps branching on
/// `error.code` exactly as it did under Electron.
#[tauri::command(async, rename_all = "camelCase")]
fn rpc(
    app: tauri::AppHandle,
    state: tauri::State<'_, state::AppState>,
    channel: String,
    args: Vec<Value>,
    trace_id: Option<String>,
    parent_span_id: Option<String>,
) -> Value {
    let trace_id = trace_id.unwrap_or_else(logging::new_trace_id);
    let started = std::time::Instant::now();
    // One span per command. Its input is the raw argument list, which is what
    // the debugger shows; the SQL each handler runs nests underneath it.
    let span = debug::begin_with_parent(
        &trace_id,
        parent_span_id.as_deref(),
        "rpc",
        &channel,
        || json!({ "args": args }),
    );
    logging::info(
        "rpc",
        "rpc.start",
        Some(&trace_id),
        json!({ "channel": channel, "argc": args.len() }),
    );

    let mut inner = match state.inner.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let mut ctx = state::Ctx::new(&mut inner, &state.paths, Some(&app));
    ctx.set_trace_id(trace_id.clone());

    // A handler must never leave the shared connection inside a transaction. If
    // one panics, the unwind skips the `ROLLBACK` inside `Ctx::with_tx`, and
    // every later command would fail with "cannot start a transaction within a
    // transaction". Catch it, report INTERNAL_ERROR and unwind the transaction.
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        rpc::dispatch(&mut ctx, &channel, &args)
    }));
    let result = match outcome {
        Ok(result) => result,
        Err(panic) => {
            let detail = panic_message(&panic);
            logging::error(
                "rpc",
                "rpc.panic",
                Some(&trace_id),
                json!({ "channel": channel, "detail": detail }),
                error::codes::INTERNAL_ERROR,
                &detail,
            );
            Err(error::AppError::internal(format!("Command failed: {detail}")))
        }
    };

    if !ctx.db().is_autocommit() {
        let _ = ctx.db().execute_batch("ROLLBACK");
    }

    let duration_ms = started.elapsed().as_millis() as u64;
    debug::finish(span, &result);
    match result {
        Ok(data) => {
            logging::info(
                "rpc",
                "rpc.ok",
                Some(&trace_id),
                json!({ "channel": channel, "durationMs": duration_ms }),
            );
            error::ok(data)
        }
        Err(err) => {
            logging::error(
                "rpc",
                "rpc.fail",
                Some(&trace_id),
                json!({ "channel": channel, "durationMs": duration_ms }),
                err.code,
                &err.message,
            );
            err.envelope()
        }
    }
}

/// Renderer log records. Kept outside `rpc` so logging never waits on the
/// database lock.
#[tauri::command]
fn log_event(records: Vec<Value>) {
    for record in records {
        logging::write_renderer(record);
    }
}

/// Renderer spans for the dev-only data-flow debugger.
///
/// Registered only in debug builds, and a no-op there until `debug::init` has
/// run, so a stray call from a stale webview cannot create a file.
#[cfg(debug_assertions)]
#[tauri::command]
fn debug_record(records: Vec<Value>) {
    debug::record_renderer(records);
}

/// Renderer data-layer events for the debugger window.
#[cfg(debug_assertions)]
#[tauri::command]
fn debug_cache(records: Vec<Value>) {
    debug::record_cache(records);
}

/// What the debugger window shows when it opens, so it is not blank until the
/// next call.
#[cfg(debug_assertions)]
#[tauri::command]
fn debug_recent() -> Value {
    debug::recent()
}

/// Writes the selected trace to a file the person picks, as the same JSONL the
/// day file holds, so `npm run debug -- trace <id> --dir <folder>` and the MCP
/// server read it unchanged.
///
/// The trace comes from the in-memory ring, which is what the window is showing;
/// a trace that started before midnight lives in two day files. A cancelled
/// dialog writes nothing and is not an error, which is why the result is
/// `Option` rather than a failure.
#[cfg(debug_assertions)]
#[tauri::command]
async fn debug_export_trace(
    app: tauri::AppHandle,
    trace_id: String,
) -> Result<Option<String>, String> {
    use chrono::TimeZone;
    use tauri_plugin_dialog::DialogExt;

    let export = debug::export_trace(&trace_id)?;
    let started = chrono::Local
        .timestamp_millis_opt(export.started_at)
        .single()
        .unwrap_or_else(chrono::Local::now);
    // The CLI only reads files named `debug-YYYY-MM-DD.jsonl`, so the default
    // name keeps that shape. The channel and the time, which the issue wanted in
    // the name, go in the dialog title and the file's own header line.
    let title = format!("Export {} · {}", export.channel, started.format("%Y-%m-%d %H:%M:%S"));
    let file_name = format!("debug-{}.jsonl", started.format("%Y-%m-%d"));

    let Some(picked) = app
        .dialog()
        .file()
        .set_title(title)
        .set_file_name(file_name)
        .add_filter("Trace file", &["jsonl"])
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|err| format!("Could not use that file name: {err}"))?;
    std::fs::write(&path, export.text)
        .map_err(|err| format!("Could not write the trace: {err}"))?;
    logging::info(
        "debug",
        "trace.export",
        None,
        json!({
            "traceId": trace_id,
            "channel": export.channel,
            "file": path.display().to_string(),
        }),
    );
    Ok(Some(path.display().to_string()))
}

/// Opens the debugger window, building it on first use.
///
/// Creating it here rather than during setup means a debug run that never opens
/// the debugger owns no webview. Closing it destroys it, so the next open builds
/// a fresh window that backfills from `debug_recent`.
#[cfg(debug_assertions)]
#[tauri::command]
async fn open_debug_window(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;

    if let Some(window) = app.get_webview_window("debug") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let url = debug_window_url(app.config().build.dev_url.as_ref(), tauri::is_dev());
    logging::info("debug", "window.create", None, json!({ "url": url.to_string() }));

    let window = tauri::WebviewWindowBuilder::new(&app, "debug", url)
        .title("Crown Books — Data flow")
        .inner_size(1440.0, 900.0)
        .min_inner_size(1024.0, 640.0)
        .center()
        .visible(false)
        .on_page_load(|_webview, payload| {
            // Fires twice: once when the document starts loading and once when
            // it finishes, which is the pair this log records.
            let phase = match payload.event() {
                tauri::webview::PageLoadEvent::Started => "started",
                tauri::webview::PageLoadEvent::Finished => "finished",
            };
            logging::info(
                "debug",
                "window.load",
                None,
                json!({ "url": payload.url().to_string(), "phase": phase }),
            );
        })
        .build()
        .map_err(|err| {
            logging::error(
                "debug",
                "window.create.fail",
                None,
                json!({}),
                error::codes::INTERNAL_ERROR,
                &err.to_string(),
            );
            err.to_string()
        })?;

    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

/// Starts sampling the app window's main thread.
///
/// The command is async and does the protocol call on a blocking thread on
/// purpose: `with_webview` waits for the main thread, and the DevTools callback
/// is delivered there. Blocking the main thread while waiting for it would
/// deadlock.
#[cfg(debug_assertions)]
#[tauri::command]
async fn debug_cpu_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, debug::cpu::CpuRecorder>,
    sampling_interval_us: Option<u32>,
) -> Result<debug::cpu::CpuStatus, String> {
    let recorder = state.inner().clone();
    let interval = sampling_interval_us.unwrap_or(debug::cpu::DEFAULT_INTERVAL_US);
    tauri::async_runtime::spawn_blocking(move || {
        let cdp = debug::cpu::WebViewCdp::new(&app);
        debug::cpu::start_with(&recorder, &cdp, interval)
    })
    .await
    .map_err(|err| format!("CPU profiler task failed: {err}"))?
}

/// Stops sampling and returns the raw `Profiler.Profile` plus its real length.
#[cfg(debug_assertions)]
#[tauri::command]
async fn debug_cpu_stop(
    app: tauri::AppHandle,
    state: tauri::State<'_, debug::cpu::CpuRecorder>,
) -> Result<debug::cpu::CpuRecording, String> {
    let recorder = state.inner().clone();
    let worker = recorder.clone();
    let mut recording = tauri::async_runtime::spawn_blocking(move || {
        let cdp = debug::cpu::WebViewCdp::new(&app);
        debug::cpu::stop_with(&worker, &cdp)
    })
    .await
    .map_err(|err| format!("CPU profiler task failed: {err}"))??;

    // The profile is still usable when the write fails; the window just cannot
    // tell the agent tools where it is. Log and carry on.
    match recorder.persist(&recording) {
        Ok(path) => {
            recording.saved_to = Some(path.display().to_string());
            logging::info(
                "debug",
                "cpu.saved",
                None,
                json!({ "file": path.display().to_string() }),
            );
        }
        Err(err) => {
            logging::warn("debug", "cpu.save.fail", None, json!({ "message": err }));
        }
    }
    Ok(recording)
}

/// What the CPU pane shows when it opens, so a window opened mid-recording
/// reflects that instead of offering a second Start.
#[cfg(debug_assertions)]
#[tauri::command]
fn debug_cpu_status(state: tauri::State<'_, debug::cpu::CpuRecorder>) -> debug::cpu::CpuStatus {
    state.status()
}

/// Writes the last profile where the person picks, as JSON with a small header.
/// The raw profile is kept so it can also be opened in Chrome DevTools.
#[cfg(debug_assertions)]
#[tauri::command]
async fn debug_export_profile(
    app: tauri::AppHandle,
    state: tauri::State<'_, debug::cpu::CpuRecorder>,
) -> Result<Option<String>, String> {
    use chrono::TimeZone;
    use tauri_plugin_dialog::DialogExt;

    let Some(recording) = state.last() else {
        return Err("No CPU profile has been captured yet.".into());
    };
    let captured = chrono::Local
        .timestamp_millis_opt(recording.started_at)
        .single()
        .unwrap_or_else(chrono::Local::now);
    let file_name = format!("cpu-{}.json", captured.format("%Y-%m-%d"));

    let Some(picked) = app
        .dialog()
        .file()
        .set_title(format!(
            "Export CPU profile · {}",
            captured.format("%Y-%m-%d %H:%M:%S")
        ))
        .set_file_name(file_name)
        .add_filter("CPU profile", &["json"])
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|err| format!("Could not use that file name: {err}"))?;
    let body = json!({
        "kind": "cpu-profile",
        "capturedAt": recording.started_at,
        "durationMs": recording.duration_ms,
        "samplingIntervalUs": recording.sampling_interval_us,
        "profile": recording.profile,
    });
    let text = serde_json::to_string(&body)
        .map_err(|err| format!("Could not encode the profile: {err}"))?;
    std::fs::write(&path, text).map_err(|err| format!("Could not write the profile: {err}"))?;
    logging::info(
        "debug",
        "cpu.export",
        None,
        json!({ "file": path.display().to_string() }),
    );
    Ok(Some(path.display().to_string()))
}

/// Which page the debugger window loads.
///
/// `devUrl` stays in the config that a packaged build embeds, so its presence
/// says nothing about where the page lives. Only `tauri dev` serves the page,
/// which is what `is_dev` answers. Trusting `dev_url` alone is why a packaged
/// debug build kept pointing at `http://localhost:5173/debug.html`.
#[cfg(debug_assertions)]
fn debug_window_url(dev_url: Option<&tauri::Url>, served_by_dev_server: bool) -> tauri::WebviewUrl {
    match dev_url {
        Some(base) if served_by_dev_server => {

            tauri::WebviewUrl::External(base.join("debug.html").unwrap_or_else(|_| base.clone()))
        }
        _ => tauri::WebviewUrl::App("debug.html".into()),
    }
}

/// Best-effort text from a panic payload, for the log line.
fn panic_message(panic: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(text) = panic.downcast_ref::<&str>() {
        return (*text).to_string();
    }
    if let Some(text) = panic.downcast_ref::<String>() {
        return text.clone();
    }
    "unknown panic".to_string()
}

pub fn run() {
    // Bind this install to the machine before anything else, exactly like
    // Electron's `ensureInstallLock()`.
    license::ensure_install_lock();

    let paths = paths::Paths::resolve();
    if let Err(err) = paths.ensure() {
        panic!("Cannot create the data directory {}: {err}", paths.user_data.display());
    }
    logging::init(&paths.logs);
    logging::info(
        "app",
        "startup.begin",
        None,
        json!({
            "version": env!("CARGO_PKG_VERSION"),
            "profile": paths::profile(),
            "userData": paths.user_data.display().to_string(),
            "logs": paths.logs.display().to_string(),
        }),
    );

    let conn = match db::open(&paths.database) {
        Ok(conn) => conn,
        Err(err) => {
            logging::error(
                "db",
                "open.fail",
                None,
                json!({ "database": paths.database.display().to_string() }),
                error::codes::INTERNAL_ERROR,
                &err.to_string(),
            );
            panic!("Cannot open {}: {err}", paths.database.display());
        }
    };
    logging::info("db", "open.ok", None, json!({ "database": paths.database.display().to_string() }));
    if let Err(err) = db::migrate(&conn) {
        logging::error(
            "db",
            "migrate.fail",
            None,
            json!({}),
            error::codes::INTERNAL_ERROR,
            &err.to_string(),
        );
        panic!("Database migration failed: {err}");
    }
    logging::info("db", "migrate.ok", None, json!({}));
    if let Err(err) = db::seed::seed_permissions(&conn) {
        logging::error(
            "db",
            "seed.fail",
            None,
            json!({}),
            error::codes::INTERNAL_ERROR,
            &err.to_string(),
        );
        panic!("Seeding the permission catalog failed: {err}");
    }

    // Restore the remembered login before the window loads, so the renderer's
    // first status call does not flash the login screen.
    let session = match identity::app::restore_remembered_login(&conn) {
        Ok(session) => session,
        Err(err) => {
            logging::warn(
                "auth",
                "session.restore.fail",
                None,
                json!({ "message": err.to_string() }),
            );
            None
        }
    };
    logging::info(
        "app",
        "startup.ready",
        None,
        json!({ "signedIn": session.is_some() }),
    );

    let logs_dir = paths.logs.clone();
    // Declared for the debug-only recorder below; a release build never reads it.
    #[cfg(debug_assertions)]
    let cpu_dir = paths.logs.join("cpu");
    let app_state = state::AppState::new(conn, session, paths);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(app_state)
        .setup(move |app| {
            debug::init(&logs_dir, app.handle().clone());
            Ok(())
        });

    // Only a debug build has the commands that use the recorder, so only a
    // debug build manages it.
    #[cfg(debug_assertions)]
    let builder = builder.manage(debug::cpu::CpuRecorder::new(cpu_dir));

    builder
        .invoke_handler(invoke_handler())
        .run(tauri::generate_context!())
        .expect("error while running Crown Books");
}

/// The command table. `debug_record` exists only in debug builds, so the
/// release binary has no route to the trace writer at all.
#[cfg(debug_assertions)]
fn invoke_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        rpc,
        log_event,
        debug_record,
        debug_cache,
        debug_recent,
        debug_export_trace,
        debug_cpu_start,
        debug_cpu_stop,
        debug_cpu_status,
        debug_export_profile,
        open_debug_window
    ]
}

#[cfg(not(debug_assertions))]
fn invoke_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![rpc, log_event]
}

#[cfg(all(test, debug_assertions))]
mod debug_window {
    use super::*;

    fn url_text(text: &str) -> tauri::Url {
        text.parse().expect("valid test url")
    }

    #[test]
    fn tauri_dev_loads_the_page_from_the_vite_server() {
        let dev = url_text("http://localhost:5173");
        assert_eq!(
            debug_window_url(Some(&dev), true),
            tauri::WebviewUrl::External(url_text("http://localhost:5173/debug.html"))
        );
    }

    #[test]
    fn packaged_debug_build_loads_the_bundled_page_even_with_a_dev_url() {
        let dev = url_text("http://localhost:5173");
        assert_eq!(
            debug_window_url(Some(&dev), false),
            tauri::WebviewUrl::App("debug.html".into())
        );
    }

    #[test]
    fn no_dev_url_loads_the_bundled_page() {
        assert_eq!(
            debug_window_url(None, false),
            tauri::WebviewUrl::App("debug.html".into())
        );
    }
}
