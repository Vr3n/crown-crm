//! Dev-only CPU profiler for the app window.
//!
//! The data-flow debugger answers "what crossed a boundary, with what payload,
//! and how long did the backend take". It cannot answer "what was the main
//! thread doing for 405ms", because nothing crossed a boundary: that time is
//! React rendering, layout, paint and plain JavaScript.
//!
//! This module samples the app webview's JavaScript stack. WebView2 exposes the
//! Chrome DevTools Protocol in-process through
//! `ICoreWebView2::CallDevToolsProtocolMethod`, so no remote debugging port is
//! needed and it works in an ordinary `tauri dev` session. The only domain it
//! uses is `Profiler`: `enable`, `setSamplingInterval`, `start`, `stop`.
//!
//! Recording is deliberately manual. `Profiler.start` samples from the moment
//! it is called until `Profiler.stop`, so the debugger window offers Start and
//! Stop and the person reproduces the slow screen in between. Sampling the app
//! continuously would record mostly idle time and change the thing it measures.
//!
//! The module is compiled out of release builds by its declaration in
//! `debug/mod.rs`, so the commands never exist in a release binary.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

/// A 1ms sample gives a 400ms block about 400 samples: enough to see the shape
/// without the profiler becoming part of the cost it measures.
pub const DEFAULT_INTERVAL_US: u32 = 1_000;
pub const MIN_INTERVAL_US: u32 = 100;
pub const MAX_INTERVAL_US: u32 = 10_000;

/// The CDP call that starts a profile must answer quickly; stopping serialises
/// the whole profile, which is larger but still local work.
const START_TIMEOUT: Duration = Duration::from_secs(10);
const STOP_TIMEOUT: Duration = Duration::from_secs(30);

/// Profiles are large, and a person records deliberately. Keeping the newest
/// dozen is enough to compare this run with the one before it.
pub const KEEP_PROFILES: usize = 12;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuStatus {
    pub recording: bool,
    pub started_at: Option<i64>,
    pub sampling_interval_us: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuRecording {
    /// The raw `Profiler.Profile` object, untouched. The window analyses it and
    /// the export writes it out unchanged, so a profile can be opened in
    /// Chrome DevTools or fed to another tool later.
    pub profile: Value,
    pub started_at: i64,
    pub duration_ms: f64,
    pub sampling_interval_us: u32,
    /// Set once the profile has been written to `<logs>/cpu`, which is what the
    /// MCP server reads.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_to: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct Session {
    started_at: i64,
    sampling_interval_us: u32,
}

#[derive(Default)]
struct RecorderState {
    running: Option<Session>,
    last: Option<CpuRecording>,
}

/// The recording state shared by the commands.
///
/// `running` is the one profile that may be in flight; `last` is the most
/// recent finished profile, kept so Export does not have to send a megabyte of
/// JSON back across the IPC boundary. `profile_dir` is where a stopped profile
/// is written for the CLI and the MCP server.
#[derive(Clone, Default)]
pub struct CpuRecorder {
    inner: Arc<Mutex<RecorderState>>,
    profile_dir: Option<PathBuf>,
}

impl CpuRecorder {
    pub fn new(profile_dir: PathBuf) -> Self {
        Self {
            inner: Arc::new(Mutex::new(RecorderState::default())),
            profile_dir: Some(profile_dir),
        }
    }

    pub fn status(&self) -> CpuStatus {
        let state = self.lock();
        let started_at = state.running.map(|session| session.started_at);
        CpuStatus {
            recording: state.running.is_some(),
            started_at,
            sampling_interval_us: state
                .running
                .map(|session| session.sampling_interval_us)
                .unwrap_or(DEFAULT_INTERVAL_US),
        }
    }

    pub fn last(&self) -> Option<CpuRecording> {
        self.lock().last.clone()
    }

    fn begin(&self, interval_us: u32) -> Result<CpuStatus, String> {
        let mut state = self.lock();
        if state.running.is_some() {
            return Err("A CPU profile is already running. Stop it before starting another.".into());
        }
        let session = Session {
            started_at: now_ms(),
            sampling_interval_us: interval_us,
        };
        state.running = Some(session);
        Ok(CpuStatus {
            recording: true,
            started_at: Some(session.started_at),
            sampling_interval_us: session.sampling_interval_us,
        })
    }

    fn take(&self) -> Result<Session, String> {
        self.lock()
            .running
            .take()
            .ok_or_else(|| "No CPU profile is running.".to_string())
    }

    fn restore(&self, session: Session) {
        self.lock().running = Some(session);
    }

    fn reset(&self) {
        self.lock().running = None;
    }

    fn finish(&self, recording: CpuRecording) {
        self.lock().last = Some(recording);
    }

    /// Writes the profile to `<logs>/cpu` for the CLI and the MCP server.
    ///
    /// This is a convenience, not part of the recording: a disk failure is
    /// reported to the caller, which logs it and still shows the profile.
    pub fn persist(&self, recording: &CpuRecording) -> Result<PathBuf, String> {
        let Some(dir) = self.profile_dir.as_ref() else {
            return Err("The CPU profile directory is not configured.".into());
        };
        std::fs::create_dir_all(dir)
            .map_err(|err| format!("Could not create {}: {err}", dir.display()))?;

        let name = profile_file_name(recording.started_at);
        let path = dir.join(name);
        let body = serde_json::json!({
            "kind": "cpu-profile",
            "capturedAt": recording.started_at,
            "durationMs": recording.duration_ms,
            "samplingIntervalUs": recording.sampling_interval_us,
            "profile": recording.profile,
        });
        let text = serde_json::to_string(&body)
            .map_err(|err| format!("Could not encode the CPU profile: {err}"))?;
        std::fs::write(&path, text)
            .map_err(|err| format!("Could not write {}: {err}", path.display()))?;
        prune(dir, KEEP_PROFILES);
        Ok(path)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, RecorderState> {
        // The lock only guards two Options. A poisoned mutex means another
        // command panicked; recovering is better than making the debugger
        // permanently unusable for the rest of the session.
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// One DevTools protocol call. A trait rather than a free function so the
/// protocol sequence and state transitions can be tested without a webview.
pub trait Cdp {
    fn call(&self, method: &str, params: &str, timeout: Duration) -> Result<String, String>;
}

/// The real transport: the app window's WebView2 controller.
pub struct WebViewCdp<'a> {
    app: &'a tauri::AppHandle,
}

impl<'a> WebViewCdp<'a> {
    pub fn new(app: &'a tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl Cdp for WebViewCdp<'_> {
    fn call(&self, method: &str, params: &str, timeout: Duration) -> Result<String, String> {
        #[cfg(target_os = "windows")]
        {
            windows_call(self.app, method, params, timeout)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (method, params, timeout);
            Err("CPU profiling is only implemented for the Windows WebView2 backend.".into())
        }
    }
}

/// Starts a profile. The state is claimed first so two clicks cannot interleave
/// three protocol calls each; a failure gives the claim back.
pub fn start_with<C: Cdp>(
    recorder: &CpuRecorder,
    cdp: &C,
    interval_us: u32,
) -> Result<CpuStatus, String> {
    let interval_us = clamp_interval(interval_us);
    let status = recorder.begin(interval_us)?;

    let result = (|| {
        cdp.call("Profiler.enable", "{}", START_TIMEOUT)?;
        cdp.call(
            "Profiler.setSamplingInterval",
            &format!("{{\"interval\":{interval_us}}}"),
            START_TIMEOUT,
        )?;
        cdp.call("Profiler.start", "{}", START_TIMEOUT)?;
        Ok(())
    })();

    if let Err(err) = result {
        recorder.reset();
        return Err(err);
    }
    Ok(status)
}

/// Stops the profile and returns it. If stopping fails the claim is restored,
/// because the profile is probably still recording and the person can retry
/// rather than lose the run.
pub fn stop_with<C: Cdp>(recorder: &CpuRecorder, cdp: &C) -> Result<CpuRecording, String> {
    let session = recorder.take()?;
    let raw = match cdp.call("Profiler.stop", "{}", STOP_TIMEOUT) {
        Ok(raw) => raw,
        Err(err) => {
            recorder.restore(session);
            return Err(err);
        }
    };

    let value: Value = serde_json::from_str(&raw)
        .map_err(|err| format!("The profiler returned invalid JSON: {err}"))?;
    let profile = value
        .get("profile")
        .cloned()
        .ok_or_else(|| "The profiler returned no profile.".to_string())?;

    let duration_ms = profile_duration_ms(&profile).unwrap_or_else(|| {
        (now_ms() - session.started_at).max(0) as f64
    });

    let recording = CpuRecording {
        profile,
        started_at: session.started_at,
        duration_ms,
        sampling_interval_us: session.sampling_interval_us,
        saved_to: None,
    };
    recorder.finish(recording.clone());
    Ok(recording)
}

pub fn clamp_interval(interval_us: u32) -> u32 {
    interval_us.clamp(MIN_INTERVAL_US, MAX_INTERVAL_US)
}

/// The profile's own clock is the honest duration. The wall clock includes the
/// round trip that stopped it.
fn profile_duration_ms(profile: &Value) -> Option<f64> {
    let start = profile.get("startTime")?.as_f64()?;
    let end = profile.get("endTime")?.as_f64()?;
    let ms = (end - start) / 1_000.0;
    (ms >= 0.0).then_some(ms)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// `cpu-2026-12-02T10-30-00-123.json`. The clock sorts lexicographically, so
/// pruning does not need to stat every file.
fn profile_file_name(started_at: i64) -> String {
    use chrono::TimeZone;
    let captured = chrono::Local
        .timestamp_millis_opt(started_at)
        .single()
        .unwrap_or_else(chrono::Local::now);
    format!(
        "cpu-{}-{:03}.json",
        captured.format("%Y-%m-%dT%H-%M-%S"),
        captured.timestamp_subsec_millis()
    )
}

/// Keeps the newest `keep` profiles. A failure to delete an old file is not
/// worth failing the recording that just succeeded.
fn prune(dir: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.starts_with("cpu-") && name.ends_with(".json"))
        .collect();
    names.sort();
    names.reverse();
    for name in names.into_iter().skip(keep) {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

#[cfg(target_os = "windows")]
fn windows_call(
    app: &tauri::AppHandle,
    method: &str,
    params: &str,
    timeout: Duration,
) -> Result<String, String> {
    use std::sync::mpsc;
    use tauri::Manager;
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows_core::PCWSTR;

    type Reply = Result<String, String>;
    type Slot = Arc<Mutex<Option<mpsc::Sender<Reply>>>>;

    fn deliver(slot: &Slot, reply: Reply) {
        if let Ok(mut guard) = slot.lock() {
            if let Some(sender) = guard.take() {
                let _ = sender.send(reply);
            }
        }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "The app window is not open.".to_string())?;

    let method_wide = wide(method);
    let params_wide = wide(params);
    let label = method.to_string();
    let (tx, rx) = mpsc::channel::<Reply>();
    let slot: Slot = Arc::new(Mutex::new(Some(tx)));

    let dispatch_slot = Arc::clone(&slot);
    let dispatch_label = label.clone();
    let dispatch = move |webview: tauri::webview::PlatformWebview| {
        let handler_slot = Arc::clone(&dispatch_slot);
        let handler_label = dispatch_label.clone();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
            move |error, json| {
                let reply = match error {
                    Ok(()) => Ok(json),
                    Err(err) => Err(format!("{handler_label} failed: {err}")),
                };
                deliver(&handler_slot, reply);
                Ok(())
            },
        ));

        // The wide strings live until this closure returns, which is when
        // WebView2 has copied the parameters. The interface is in-process.
        let result = unsafe {
            webview.controller().CoreWebView2().and_then(|core| {
                core.CallDevToolsProtocolMethod(
                    PCWSTR(method_wide.as_ptr()),
                    PCWSTR(params_wide.as_ptr()),
                    &handler,
                )
            })
        };
        if let Err(err) = result {
            deliver(&dispatch_slot, Err(format!("{dispatch_label} failed: {err}")));
        }
    };

    window
        .with_webview(dispatch)
        .map_err(|err| format!("Could not reach the app webview: {err}"))?;

    match rx.recv_timeout(timeout) {
        Ok(reply) => reply,
        Err(_) => Err(format!(
            "{} did not answer within {}s.",
            method,
            timeout.as_secs()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Default)]
    struct FakeCdp {
        calls: Mutex<Vec<String>>,
        replies: Mutex<VecDeque<Result<String, String>>>,
    }

    impl FakeCdp {
        fn new(replies: Vec<Result<String, String>>) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                replies: Mutex::new(replies.into()),
            }
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl Cdp for FakeCdp {
        fn call(&self, method: &str, params: &str, _timeout: Duration) -> Result<String, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{method} {params}"));
            self.replies
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Ok("{}".to_string()))
        }
    }

    fn profile_json() -> String {
        serde_json::json!({
            "profile": {
                "nodes": [{ "id": 1, "callFrame": { "functionName": "(root)", "url": "", "lineNumber": -1, "columnNumber": -1 }, "children": [2] }],
                "startTime": 1_000_000.0,
                "endTime": 1_405_000.0,
                "samples": [1, 1],
                "timeDeltas": [1000, 1000]
            }
        })
        .to_string()
    }

    #[test]
    fn start_walks_the_protocol_in_order() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::default();

        let status = start_with(&recorder, &cdp, 1000).unwrap();

        assert!(status.recording);
        assert_eq!(status.sampling_interval_us, 1000);
        assert_eq!(
            cdp.calls(),
            vec![
                "Profiler.enable {}".to_string(),
                "Profiler.setSamplingInterval {\"interval\":1000}".to_string(),
                "Profiler.start {}".to_string(),
            ]
        );
        assert!(recorder.status().recording);
    }

    #[test]
    fn a_second_start_is_refused_while_a_profile_is_running() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::default();
        start_with(&recorder, &cdp, 1000).unwrap();

        let err = start_with(&recorder, &cdp, 1000).unwrap_err();

        assert!(err.contains("already running"), "{err}");
    }

    #[test]
    fn stop_without_a_start_is_an_error() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::default();

        let err = stop_with(&recorder, &cdp).unwrap_err();

        assert!(err.contains("No CPU profile"), "{err}");
        assert!(cdp.calls().is_empty());
    }

    #[test]
    fn a_failed_start_leaves_no_recording() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::new(vec![Ok("{}".into()), Err("no such method".into())]);

        let err = start_with(&recorder, &cdp, 1000).unwrap_err();

        assert_eq!(err, "no such method");
        assert!(!recorder.status().recording);
        // The claim is released, so a retry is allowed.
        start_with(&recorder, &FakeCdp::default(), 1000).unwrap();
    }

    #[test]
    fn stop_returns_the_profile_and_records_the_real_duration() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::new(vec![
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("{}".into()),
            Ok(profile_json()),
        ]);
        start_with(&recorder, &cdp, 1000).unwrap();

        let recording = stop_with(&recorder, &cdp).unwrap();

        assert_eq!(recording.duration_ms, 405.0);
        assert_eq!(recording.sampling_interval_us, 1000);
        assert!(recording.profile.get("nodes").is_some());
        assert!(!recorder.status().recording);
        assert_eq!(recorder.last().unwrap().duration_ms, 405.0);
    }

    #[test]
    fn a_failed_stop_keeps_the_recording_for_a_retry() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::new(vec![
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("{}".into()),
            Err("profiler is busy".into()),
        ]);
        start_with(&recorder, &cdp, 1000).unwrap();

        let err = stop_with(&recorder, &cdp).unwrap_err();

        assert_eq!(err, "profiler is busy");
        assert!(recorder.status().recording);
    }

    #[test]
    fn a_reply_without_a_profile_is_rejected() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::new(vec![
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("{\"unexpected\":true}".into()),
        ]);
        start_with(&recorder, &cdp, 1000).unwrap();

        let err = stop_with(&recorder, &cdp).unwrap_err();

        assert!(err.contains("no profile"), "{err}");
        // A reply that parsed but was wrong is not a transport failure; the
        // session has already ended inside V8.
        assert!(!recorder.status().recording);
    }

    #[test]
    fn invalid_json_is_reported_rather_than_panicking() {
        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::new(vec![
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("not json".into()),
        ]);
        start_with(&recorder, &cdp, 1000).unwrap();

        let err = stop_with(&recorder, &cdp).unwrap_err();

        assert!(err.contains("invalid JSON"), "{err}");
    }

    #[test]
    fn the_sampling_interval_is_clamped_to_a_sane_range() {
        assert_eq!(clamp_interval(0), MIN_INTERVAL_US);
        assert_eq!(clamp_interval(50), MIN_INTERVAL_US);
        assert_eq!(clamp_interval(999_999), MAX_INTERVAL_US);

        let recorder = CpuRecorder::default();
        let cdp = FakeCdp::default();
        start_with(&recorder, &cdp, 50).unwrap();
        assert_eq!(cdp.calls()[1], "Profiler.setSamplingInterval {\"interval\":100}");
    }

    #[test]
    fn the_wall_clock_is_only_a_fallback_for_duration() {
        let recorder = CpuRecorder::default();
        let profile = serde_json::json!({ "profile": { "nodes": [] } }).to_string();
        let cdp = FakeCdp::new(vec![
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("{}".into()),
            Ok(profile),
        ]);
        start_with(&recorder, &cdp, 1000).unwrap();

        let recording = stop_with(&recorder, &cdp).unwrap();

        assert!(recording.duration_ms >= 0.0);
        assert!(recording.duration_ms < 5_000.0);
    }

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("crown-cpu-{}-{label}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn a_recording(recorder: &CpuRecorder) -> CpuRecording {
        let cdp = FakeCdp::new(vec![
            Ok("{}".into()),
            Ok("{}".into()),
            Ok("{}".into()),
            Ok(profile_json()),
        ]);
        start_with(recorder, &cdp, 1000).unwrap();
        stop_with(recorder, &cdp).unwrap()
    }

    #[test]
    fn a_stopped_profile_is_saved_for_the_agent_tools() {
        let dir = temp_dir("persist");
        let recorder = CpuRecorder::new(dir.clone());
        let recording = a_recording(&recorder);

        let path = recorder.persist(&recording).expect("writes the profile");
        let body: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("read back")).unwrap();

        assert_eq!(body["kind"], "cpu-profile");
        assert_eq!(body["capturedAt"], recording.started_at);
        assert_eq!(body["durationMs"], 405.0);
        assert!(body["profile"]["nodes"].is_array());
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("cpu-"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_profile_store_keeps_the_newest_twelve() {
        let dir = temp_dir("prune");
        for index in 0..20 {
            let name = format!("cpu-2020-01-01T00-00-{index:02}-000.json");
            std::fs::write(dir.join(name), "{}").unwrap();
        }
        let recorder = CpuRecorder::new(dir.clone());
        let recording = a_recording(&recorder);

        recorder.persist(&recording).expect("writes the profile");

        let kept = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("cpu-"))
            .count();
        assert_eq!(kept, KEEP_PROFILES);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persisting_without_a_directory_says_so() {
        let recorder = CpuRecorder::default();
        let recording = CpuRecording {
            profile: serde_json::json!({ "nodes": [] }),
            started_at: 0,
            duration_ms: 1.0,
            sampling_interval_us: 1000,
            saved_to: None,
        };

        let err = recorder.persist(&recording).unwrap_err();

        assert!(err.contains("not configured"), "{err}");
    }
}
