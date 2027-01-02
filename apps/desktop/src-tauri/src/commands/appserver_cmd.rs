// SPDX-License-Identifier: Apache-2.0
//! The `appserver_*` commands (phase 4b, plan D2, D4, D6, D7): the Tauri side of the app-server child.
//!
//! What is here and what is not:
//! - `appserver_start(on_event)` checks Node (`node_check`), builds the one fixed command line
//!   (`ChildSpec::for_app_server`: `<node> <bundled frapto.mjs> app-server --parent-pid <pid>
//!   --max-sessions 4`, environment = the allowlist of `appserver_env` plus the mark) and starts it
//!   through the host. The page passes nothing but the channel: no program, argument, environment or
//!   folder. Output comes back as [`AppServerEvent`]s on the channel.
//! - `appserver_write(line)` runs the write guard (`appserver_guard::check_write`, with the folders a
//!   person picked) **before** anything reaches the child, then writes on a blocking thread (a child
//!   that stops reading must not stall the runtime).
//! - `appserver_stop()` is the stop of plan D4 (shutdown request, close stdin, SIGTERM, SIGKILL, sweep);
//!   the same stop runs, synchronously and within 12 seconds, when the app exits (`stop_for_exit`, called
//!   from the `Exit` run event in lib.rs).
//!
//! Hygiene:
//! - the relay token is nowhere in this file: the child reads its own `relay.json` / environment;
//! - the child's standard error never leaves as text. The page learns *that* it wrote and how many bytes
//!   (coalesced: the first report is immediate, later ones at most once per second, the rest with
//!   `close`), so a chatty child cannot flood the channel;
//! - errors are `{ code }` with the fixed words of `cmd_error`.
//!
//! The decisions are methods of [`AppServerService`] over the [`HostApi`] trait, tested with a fake host
//! and once with the real host and a shell script standing in for Node. The Tauri glue at the bottom is
//! UNVERIFIED (no window here).

use std::ffi::OsString;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use super::appserver::{
    new_mark, AppServerHost, ChildSpec, EventSink, HostEvent, StartError, StopReport, StopTimings,
    WriteError,
};
use super::appserver_guard::{check_write, GuardCtx};
use super::appserver_sweep::SweepReport;
use super::cmd_error::{blocking, fail, CmdResult, Code};
use super::node_check::{check_node, NodeProbe, SystemNodeProbe};
use super::workspace::AllowedCwds;

/// Between two `stderr` reports (the first one is immediate).
pub const STDERR_WINDOW_MS: u64 = 1_000;

/// What the page receives on the channel. `kind` is the tag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppServerEvent {
    /// One line of the child's stdout.
    Line { text: String },
    /// A line that was skipped: `utf8` (not valid text) or `too_large` (longer than the limit).
    Invalid { reason: &'static str },
    /// The child wrote this many bytes to its standard error since the last report. Never any text.
    Stderr { bytes: u64 },
    /// The child is gone: `exited` (with its code), `signal` (ended by a signal, no code) or `stopped`
    /// (this app asked it to end).
    Close {
        reason: &'static str,
        code: Option<i32>,
    },
}

impl AppServerEvent {
    pub fn to_json(&self) -> Value {
        match self {
            AppServerEvent::Line { text } => json!({ "kind": "line", "text": text }),
            AppServerEvent::Invalid { reason } => json!({ "kind": "invalid", "reason": reason }),
            AppServerEvent::Stderr { bytes } => json!({ "kind": "stderr", "bytes": bytes }),
            AppServerEvent::Close {
                reason,
                code: Some(c),
            } => json!({ "kind": "close", "reason": reason, "code": c }),
            AppServerEvent::Close { reason, code: None } => {
                json!({ "kind": "close", "reason": reason })
            }
        }
    }
}

/// Where events go (the channel, or a collector in tests).
pub type Emit = Arc<dyn Fn(AppServerEvent) + Send + Sync>;

/// Turns the host's events into the page's, coalescing the standard-error counts.
pub struct EventMapper {
    emit: Emit,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    stopping: Arc<AtomicBool>,
    stderr: Mutex<StderrState>,
}

#[derive(Default)]
struct StderrState {
    pending: u64,
    last_report: Option<u64>,
}

impl EventMapper {
    pub fn new(
        emit: Emit,
        now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
        stopping: Arc<AtomicBool>,
    ) -> Self {
        EventMapper {
            emit,
            now_ms,
            stopping,
            stderr: Mutex::new(StderrState::default()),
        }
    }

    pub fn handle(&self, ev: HostEvent) {
        match ev {
            HostEvent::Line(text) => (self.emit)(AppServerEvent::Line { text }),
            HostEvent::Invalid => (self.emit)(AppServerEvent::Invalid { reason: "utf8" }),
            HostEvent::Overflow => (self.emit)(AppServerEvent::Invalid {
                reason: "too_large",
            }),
            HostEvent::Stderr { bytes } => {
                let mut st = self.stderr.lock().unwrap_or_else(|e| e.into_inner());
                st.pending = st.pending.saturating_add(bytes as u64);
                let now = (self.now_ms)();
                let due = st
                    .last_report
                    .is_none_or(|last| now.saturating_sub(last) >= STDERR_WINDOW_MS);
                if due && st.pending > 0 {
                    (self.emit)(AppServerEvent::Stderr { bytes: st.pending });
                    st.pending = 0;
                    st.last_report = Some(now);
                }
            }
            HostEvent::Close { code } => {
                {
                    // what was held back goes out first, so the count the page ends with is complete
                    let mut st = self.stderr.lock().unwrap_or_else(|e| e.into_inner());
                    if st.pending > 0 {
                        (self.emit)(AppServerEvent::Stderr { bytes: st.pending });
                        st.pending = 0;
                    }
                }
                let reason = if self.stopping.load(Ordering::SeqCst) {
                    "stopped"
                } else if code.is_some() {
                    "exited"
                } else {
                    "signal"
                };
                (self.emit)(AppServerEvent::Close { reason, code });
            }
        }
    }
}

/// What the service needs of the host (the real one is `Arc<AppServerHost>`).
pub trait HostApi: Send + Sync {
    fn is_running(&self) -> bool;
    fn start(&self, spec: ChildSpec, sink: EventSink) -> Result<(), StartError>;
    fn write_line(&self, line: &str) -> Result<(), WriteError>;
    /// The stop of plan D4 with its default waits.
    fn stop(&self) -> StopReport;
    /// The same order within `EXIT_STOP_BUDGET`.
    fn stop_for_exit(&self) -> StopReport;
}

impl HostApi for Arc<AppServerHost> {
    fn is_running(&self) -> bool {
        AppServerHost::is_running(self)
    }
    fn start(&self, spec: ChildSpec, sink: EventSink) -> Result<(), StartError> {
        AppServerHost::start(self, spec, sink)
    }
    fn write_line(&self, line: &str) -> Result<(), WriteError> {
        AppServerHost::write_line(self, line)
    }
    fn stop(&self) -> StopReport {
        AppServerHost::stop(self, StopTimings::default(), None)
    }
    fn stop_for_exit(&self) -> StopReport {
        AppServerHost::stop_for_exit(self)
    }
}

/// The variables of this process that are valid text; the others cannot be in the allowlist's answer
/// anyway (`build_env` takes strings) and are dropped here.
pub fn unicode_vars(vars: impl Iterator<Item = (OsString, OsString)>) -> Vec<(String, String)> {
    vars.filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

pub struct AppServerService {
    host: Arc<dyn HostApi>,
    allowed: Arc<AllowedCwds>,
    probe: Arc<dyn NodeProbe>,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    stopping: Arc<AtomicBool>,
}

impl AppServerService {
    pub fn new(
        host: Arc<dyn HostApi>,
        allowed: Arc<AllowedCwds>,
        probe: Arc<dyn NodeProbe>,
        now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        AppServerService {
            host,
            allowed,
            probe,
            now_ms,
            stopping: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Starts the child. `cli` is the bundled `frapto.mjs`; `vars` the environment of this process (only
    /// the allowlisted part reaches the child).
    pub fn start(
        &self,
        cli: &Path,
        parent_pid: u32,
        vars: Vec<(String, String)>,
        emit: Emit,
    ) -> Result<(), Code> {
        // a second start is answered before anything is run (the Node question can take seconds)
        if self.host.is_running() {
            return Err(Code::AlreadyRunning);
        }
        let (_, node) = check_node(&*self.probe);
        let node = node.ok_or(Code::NotFound)?;
        if !cli.is_file() {
            return Err(Code::NotFound);
        }
        let mark = new_mark();
        let spec = ChildSpec::for_app_server(&node, cli, parent_pid, vars.into_iter(), &mark)
            .map_err(|_| Code::Invalid)?;
        // an earlier stop says nothing about this child
        self.stopping.store(false, Ordering::SeqCst);
        let mapper = EventMapper::new(emit, self.now_ms.clone(), self.stopping.clone());
        let sink: EventSink = Arc::new(move |ev| mapper.handle(ev));
        self.host.start(spec, sink).map_err(Code::from)
    }

    /// The guard, then the child's stdin. Nothing is written when the guard says no.
    pub fn write(&self, line: &str) -> Result<(), Code> {
        let ctx = GuardCtx {
            allowed_cwds: self.allowed.snapshot(),
            revalidate_cwd: true,
        };
        check_write(line, &ctx)?;
        self.host.write_line(line)?;
        Ok(())
    }

    /// `{ exited, orphans }`: whether the child is gone and what became of leftovers
    /// (`not_needed`: no child; `none_found`; `swept`: signalled and gone when looked at again; `incomplete`: something
    /// is left, could not be signalled or read, or there was no time; `unsupported`: this system cannot look for them).
    pub fn stop(&self) -> Value {
        self.stopping_with(|h| h.stop())
    }

    /// The stop for the end of the app (within [`EXIT_STOP_BUDGET`]).
    pub fn stop_for_exit(&self) -> Value {
        self.stopping_with(|h| h.stop_for_exit())
    }

    /// Marks the coming `close` as this app's doing and runs the stop. With no child there is no `close`
    /// to mark, and the next `start` clears the mark, so a later, unrelated exit is never "stopped".
    fn stopping_with(&self, stop: impl FnOnce(&dyn HostApi) -> StopReport) -> Value {
        self.stopping.store(true, Ordering::SeqCst);
        outcome(&stop(&*self.host))
    }
}

/// `{ exited, orphans }`. Whether leftovers could be looked for is said honestly: `unsupported` is what
/// macOS and Windows get (plan D4), and the page says so.
fn outcome(r: &StopReport) -> Value {
    let orphans = match &r.sweep {
        // no child was there; or one was, and the stop gave up before it could look
        None if r.was_running => "incomplete",
        None => "not_needed",
        Some(SweepReport::Unsupported) => "unsupported",
        Some(SweepReport::NotFinished) => "incomplete",
        // something could not be signalled, could not be read (over the cap), or ignored SIGTERM
        Some(SweepReport::Done {
            failed,
            skipped,
            remaining,
            ..
        }) if !failed.is_empty() || !skipped.is_empty() || !remaining.is_empty() => "incomplete",
        Some(SweepReport::Done { signalled, .. }) if signalled.is_empty() => "none_found",
        // signalled AND gone when the table was read again after the grace
        Some(SweepReport::Done { .. }) => "swept",
    };
    json!({ "exited": r.exited, "orphans": orphans })
}

// ---- the Tauri glue (UNVERIFIED: needs a window)

/// The managed state of the `appserver_*` commands.
#[derive(Clone)]
pub struct AppServerState(pub Arc<AppServerService>);

impl AppServerState {
    /// The real host, the real `PATH` probe and clock; `allowed` is shared with the `workspace_*` commands.
    pub fn new(allowed: Arc<AllowedCwds>) -> Self {
        let host: Arc<dyn HostApi> = Arc::new(Arc::new(AppServerHost::real()));
        AppServerState(Arc::new(AppServerService::new(
            host,
            allowed,
            Arc::new(SystemNodeProbe::new()),
            Arc::new(super::store::now_ms),
        )))
    }
}

/// The bundled CLI: `<resource dir>/frapto.mjs` (tauri.conf.json `bundle.resources`).
fn cli_path(app: &AppHandle) -> CmdResult<std::path::PathBuf> {
    app.path()
        .resource_dir()
        .map(|d| d.join("frapto.mjs"))
        .map_err(|_| fail(Code::NotFound))
}

/// Starts the app-server child; its output goes to `on_event` (`{ kind: 'line' | 'invalid' | 'stderr' |
/// 'close', ... }`). Nothing but the channel comes from the page.
#[tauri::command]
pub async fn appserver_start(
    app: AppHandle,
    state: State<'_, AppServerState>,
    on_event: Channel<Value>,
) -> CmdResult<()> {
    let cli = cli_path(&app)?;
    let svc = state.0.clone();
    let emit: Emit = Arc::new(move |ev: AppServerEvent| {
        // a page that has gone away cannot receive: the host goes on and stops the child with the app
        let _ = on_event.send(ev.to_json());
    });
    blocking(move || {
        svc.start(
            &cli,
            std::process::id(),
            unicode_vars(std::env::vars_os()),
            emit,
        )
    })
    .await
}

/// One line for the child's stdin (no line break). Checked by the write guard first.
#[tauri::command]
pub async fn appserver_write(state: State<'_, AppServerState>, line: String) -> CmdResult<()> {
    let svc = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || svc.write(&line))
        .await
        .map_err(|_| fail(Code::Io))?
        .map_err(fail)
}

/// Stops the child (ordered, at most about 21.5 seconds, see `appserver::ORDINARY_STOP_WORST_CASE`) and says how it ended.
#[tauri::command]
pub async fn appserver_stop(state: State<'_, AppServerState>) -> CmdResult<Value> {
    let svc = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || svc.stop())
        .await
        .map_err(|_| fail(Code::Io))
}

/// The end of the app: the same stop, synchronously. Called from the `Exit` run event (lib.rs).
pub fn stop_for_exit(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppServerState>() {
        state.0.stop_for_exit();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::appserver::EXIT_STOP_BUDGET;
    use crate::commands::node_check::ProbeError;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;

    const PICKED: &str = "/work/proj";

    // ---- fakes

    struct FakeHost {
        running: AtomicBool,
        start_result: Mutex<Result<(), StartError>>,
        write_result: Mutex<Result<(), WriteError>>,
        spec: Mutex<Option<ChildSpec>>,
        sink: Mutex<Option<EventSink>>,
        written: Mutex<Vec<String>>,
        stops: Mutex<Vec<&'static str>>,
        report: Mutex<StopReport>,
    }

    fn report(was_running: bool, sweep: Option<SweepReport>) -> StopReport {
        StopReport {
            was_running,
            phases: vec![],
            exited: true,
            sweep,
        }
    }

    impl FakeHost {
        fn new() -> Arc<FakeHost> {
            Arc::new(FakeHost {
                running: AtomicBool::new(false),
                start_result: Mutex::new(Ok(())),
                write_result: Mutex::new(Ok(())),
                spec: Mutex::new(None),
                sink: Mutex::new(None),
                written: Mutex::new(vec![]),
                stops: Mutex::new(vec![]),
                report: Mutex::new(report(true, None)),
            })
        }
        fn feed(&self, ev: HostEvent) {
            let sink = self.sink.lock().unwrap().clone().expect("started");
            sink(ev);
        }
    }

    impl HostApi for Arc<FakeHost> {
        fn is_running(&self) -> bool {
            self.running.load(Ordering::SeqCst)
        }
        fn start(&self, spec: ChildSpec, sink: EventSink) -> Result<(), StartError> {
            let r = *self.start_result.lock().unwrap();
            if r.is_ok() {
                *self.spec.lock().unwrap() = Some(spec);
                *self.sink.lock().unwrap() = Some(sink);
                self.running.store(true, Ordering::SeqCst);
            }
            r
        }
        fn write_line(&self, line: &str) -> Result<(), WriteError> {
            self.written.lock().unwrap().push(line.to_string());
            *self.write_result.lock().unwrap()
        }
        fn stop(&self) -> StopReport {
            self.stops.lock().unwrap().push("stop");
            self.report.lock().unwrap().clone()
        }
        fn stop_for_exit(&self) -> StopReport {
            self.stops.lock().unwrap().push("exit");
            self.report.lock().unwrap().clone()
        }
    }

    struct FakeNode {
        found: Option<PathBuf>,
        out: Result<Vec<u8>, ProbeError>,
        asked: AtomicU64,
    }

    impl NodeProbe for FakeNode {
        fn find(&self) -> Option<PathBuf> {
            self.found.clone()
        }
        fn version(&self, _: &Path) -> Result<Vec<u8>, ProbeError> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            self.out.clone()
        }
    }

    fn node(found: Option<&str>, out: Result<&[u8], ProbeError>) -> Arc<FakeNode> {
        Arc::new(FakeNode {
            found: found.map(PathBuf::from),
            out: out.map(<[u8]>::to_vec),
            asked: AtomicU64::new(0),
        })
    }

    struct Rig {
        svc: AppServerService,
        host: Arc<FakeHost>,
        probe: Arc<FakeNode>,
        allowed: Arc<AllowedCwds>,
        clock: Arc<AtomicU64>,
        cli: tempfile_free::File,
    }

    /// A file that exists for the length of a test (the bundled CLI stand-in).
    mod tempfile_free {
        use std::path::PathBuf;
        pub struct File(pub PathBuf);
        impl File {
            pub fn new(tag: &str) -> File {
                let p = std::env::temp_dir().join(format!(
                    "frapto-appserver-cmd-{}-{tag}.mjs",
                    std::process::id()
                ));
                std::fs::write(&p, "// stand-in\n").unwrap();
                File(p)
            }
        }
        impl Drop for File {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }
    }

    fn rig_with(probe: Arc<FakeNode>, tag: &str) -> Rig {
        let host = FakeHost::new();
        let allowed = Arc::new(AllowedCwds::default());
        allowed.add(PathBuf::from(PICKED));
        let clock = Arc::new(AtomicU64::new(0));
        let c = clock.clone();
        let svc = AppServerService::new(
            Arc::new(host.clone()),
            allowed.clone(),
            probe.clone(),
            Arc::new(move || c.load(Ordering::SeqCst)),
        );
        Rig {
            svc,
            host,
            probe,
            allowed,
            clock,
            cli: tempfile_free::File::new(tag),
        }
    }

    fn rig(tag: &str) -> Rig {
        rig_with(node(Some("/opt/node/bin/node"), Ok(b"v22.12.0\n")), tag)
    }

    fn collector() -> (Emit, Arc<Mutex<Vec<AppServerEvent>>>) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = got.clone();
        (Arc::new(move |e| g.lock().unwrap().push(e)), got)
    }

    fn vars(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn started(r: &Rig) -> Arc<Mutex<Vec<AppServerEvent>>> {
        let (emit, got) = collector();
        r.svc
            .start(&r.cli.0, 4242, vars(&[("PATH", "/usr/bin")]), emit)
            .unwrap();
        got
    }

    fn line(json: Value) -> String {
        json.to_string()
    }

    fn list_request(cwd: &str) -> String {
        line(json!({"jsonrpc":"2.0","id":1,"method":"session.list","params":{"cwd":cwd}}))
    }

    // ---- start

    #[test]
    fn start_runs_the_fixed_command_line_on_the_node_that_was_found() {
        let r = rig("argv");
        let (emit, _) = collector();
        r.svc
            .start(&r.cli.0, 4242, vars(&[("PATH", "/usr/bin")]), emit)
            .unwrap();
        let spec = r.host.spec.lock().unwrap().clone().unwrap();
        assert_eq!(spec.program, OsString::from("/opt/node/bin/node"));
        let args: Vec<String> = spec
            .args
            .iter()
            .map(|a| a.to_str().unwrap().to_string())
            .collect();
        assert_eq!(
            args,
            vec![
                r.cli.0.to_str().unwrap(),
                "app-server",
                "--parent-pid",
                "4242",
                "--max-sessions",
                "4"
            ]
        );
        // the folder of the CLI, not the one Desktop was started in
        assert_eq!(spec.cwd.as_deref(), r.cli.0.parent());
        assert_eq!(r.probe.asked.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn start_gives_the_child_the_allowlist_and_a_mark_and_never_a_secret() {
        let r = rig("env");
        let (emit, _) = collector();
        r.svc
            .start(
                &r.cli.0,
                1,
                vars(&[
                    ("PATH", "/usr/bin"),
                    ("HOME", "/home/me"),
                    ("LANG", "ja_JP.UTF-8"),
                    ("HTTPS_PROXY", "http://proxy:3128"),
                    ("NODE_OPTIONS", "--require /tmp/evil.js SECRET"),
                    ("NODE_PATH", "/tmp/evil SECRET"),
                    ("LD_PRELOAD", "/tmp/evil.so SECRET"),
                    ("DYLD_INSERT_LIBRARIES", "/tmp/evil SECRET"),
                    ("FRAPTO_RELAY_TOKEN", "SECRET-TOKEN"),
                    ("FRAPTO_RELAY_URL", "http://127.0.0.1:9 SECRET"),
                    ("FRAPTO_CHILD_MARK", "0000000000000000SECRET"),
                    ("ANTHROPIC_API_KEY", "SECRET"),
                    ("GITHUB_TOKEN", "SECRET"),
                ]),
                emit,
            )
            .unwrap();
        let spec = r.host.spec.lock().unwrap().clone().unwrap();
        let mut names: Vec<String> = spec
            .env
            .iter()
            .map(|(k, _)| k.to_str().unwrap().to_string())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec!["FRAPTO_CHILD_MARK", "HOME", "HTTPS_PROXY", "LANG", "PATH"]
        );
        let mark = spec
            .env
            .iter()
            .find(|(k, _)| k == "FRAPTO_CHILD_MARK")
            .unwrap()
            .1
            .to_str()
            .unwrap()
            .to_string();
        assert_eq!(mark.len(), 32);
        assert!(mark
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        let everything = format!("{spec:?}");
        assert!(!everything.contains("SECRET"), "{everything}");
        // and a fresh mark for every start
        let r2 = rig("env2");
        let (emit, _) = collector();
        r2.svc.start(&r2.cli.0, 1, vars(&[]), emit).unwrap();
        let mark2 = r2.host.spec.lock().unwrap().clone().unwrap().env[0]
            .1
            .clone();
        assert_ne!(mark2.to_str().unwrap(), mark);
    }

    #[test]
    fn start_without_a_usable_node_or_cli_starts_nothing() {
        for (found, out) in [
            (None, Ok(&b"v22.12.0\n"[..])),
            (Some("/usr/bin/node"), Ok(&b"v22.11.9\n"[..])),
            (Some("/usr/bin/node"), Ok(&b"v20.18.0\n"[..])),
            (Some("/usr/bin/node"), Ok(&b""[..])),
            (Some("/usr/bin/node"), Ok(&b"v22.12.0-rc.1\n"[..])),
            (Some("/usr/bin/node"), Err(ProbeError::TimedOut)),
            (Some("/usr/bin/node"), Err(ProbeError::Failed)),
        ] {
            let r = rig_with(node(found, out), "nonode");
            let (emit, got) = collector();
            assert_eq!(
                r.svc.start(&r.cli.0, 1, vars(&[]), emit),
                Err(Code::NotFound),
                "{found:?}"
            );
            assert!(r.host.spec.lock().unwrap().is_none(), "nothing was started");
            assert!(got.lock().unwrap().is_empty());
        }
        let r = rig("nocli");
        let (emit, _) = collector();
        let missing = r.cli.0.with_extension("gone");
        assert_eq!(
            r.svc.start(&missing, 1, vars(&[]), emit.clone()),
            Err(Code::NotFound)
        );
        // a folder is not the CLI
        assert_eq!(
            r.svc.start(&std::env::temp_dir(), 1, vars(&[]), emit),
            Err(Code::NotFound)
        );
        assert!(r.host.spec.lock().unwrap().is_none());
    }

    #[test]
    fn a_second_start_is_refused_before_node_is_asked_anything() {
        let r = rig("twice");
        started(&r);
        let asked = r.probe.asked.load(Ordering::SeqCst);
        let (emit, _) = collector();
        assert_eq!(
            r.svc.start(&r.cli.0, 1, vars(&[]), emit),
            Err(Code::AlreadyRunning)
        );
        assert_eq!(r.probe.asked.load(Ordering::SeqCst), asked);
    }

    #[test]
    fn a_host_that_cannot_start_is_io_and_a_bad_mark_cannot_happen() {
        let r = rig("spawnfail");
        *r.host.start_result.lock().unwrap() = Err(StartError::SpawnFailed);
        let (emit, _) = collector();
        assert_eq!(
            r.svc.start(&r.cli.0, 1, vars(&[]), emit.clone()),
            Err(Code::Io)
        );
        *r.host.start_result.lock().unwrap() = Err(StartError::AlreadyRunning);
        assert_eq!(
            r.svc.start(&r.cli.0, 1, vars(&[]), emit),
            Err(Code::AlreadyRunning)
        );
    }

    // ---- write

    #[test]
    fn write_sends_a_line_the_guard_accepts_exactly_as_it_is() {
        let r = rig("write");
        started(&r);
        let l = list_request(PICKED);
        assert_eq!(r.svc.write(&l), Ok(()));
        assert_eq!(*r.host.written.lock().unwrap(), vec![l]);
    }

    #[test]
    fn write_never_reaches_the_child_with_what_the_guard_refuses() {
        let r = rig("refuse");
        started(&r);
        let big = "x".repeat(1_048_577);
        let cases: Vec<(String, Code)> = vec![
            (
                line(
                    json!({"jsonrpc":"2.0","id":1,"method":"trust.grant","params":{"cwd":PICKED}}),
                ),
                Code::Refused,
            ),
            (
                line(
                    json!({"jsonrpc":"2.0","id":1,"method":"session.compact","params":{"sessionId":"s"}}),
                ),
                Code::Refused,
            ),
            (
                line(
                    json!({"jsonrpc":"2.0","id":1,"method":"session.setApproval","params":{"sessionId":"s","mode":"full-auto"}}),
                ),
                Code::Refused,
            ),
            (list_request("/etc"), Code::Refused),
            (list_request("/work/proj/"), Code::Refused),
            (list_request("/work/other"), Code::Refused),
            (
                line(json!({"jsonrpc":"2.0","id":1,"method":"shell.exec","params":{}})),
                Code::Refused,
            ),
            (
                format!("{}\n{}", list_request(PICKED), list_request(PICKED)),
                Code::Invalid,
            ),
            (format!("{}\n", list_request(PICKED)), Code::Invalid),
            ("not json".to_string(), Code::Invalid),
            (String::new(), Code::Invalid),
            (
                line(json!([{"jsonrpc":"2.0","id":1,"method":"session.list"}])),
                Code::Invalid,
            ),
            (big, Code::TooLarge),
        ];
        for (l, want) in cases {
            assert_eq!(r.svc.write(&l), Err(want), "{:.60}", l);
        }
        assert!(
            r.host.written.lock().unwrap().is_empty(),
            "the child saw nothing"
        );
    }

    #[test]
    fn write_judges_the_line_before_it_asks_whether_a_child_runs() {
        let r = rig("order");
        // not started at all: a refused line is still `refused`, a good one is `not_running`
        *r.host.write_result.lock().unwrap() = Err(WriteError::NotRunning);
        let bad =
            line(json!({"jsonrpc":"2.0","id":1,"method":"trust.grant","params":{"cwd":PICKED}}));
        assert_eq!(r.svc.write(&bad), Err(Code::Refused));
        assert!(r.host.written.lock().unwrap().is_empty());
        assert_eq!(r.svc.write(&list_request(PICKED)), Err(Code::NotRunning));
    }

    #[test]
    fn write_follows_the_folders_as_they_are_allowed_and_forgotten() {
        let r = rig("follow");
        assert_eq!(
            r.svc.write(&list_request("/work/later")),
            Err(Code::Refused)
        );
        r.allowed.add(PathBuf::from("/work/later"));
        assert_eq!(r.svc.write(&list_request("/work/later")), Ok(()));
        r.allowed.remove("/work/later");
        assert_eq!(
            r.svc.write(&list_request("/work/later")),
            Err(Code::Refused)
        );
    }

    #[test]
    fn write_maps_the_hosts_failures() {
        let r = rig("hostfail");
        for (e, want) in [
            (WriteError::NotRunning, Code::NotRunning),
            (WriteError::Io, Code::NotRunning),
            (WriteError::Invalid, Code::Invalid),
            (WriteError::TooLarge, Code::TooLarge),
        ] {
            *r.host.write_result.lock().unwrap() = Err(e);
            assert_eq!(r.svc.write(&list_request(PICKED)), Err(want));
        }
    }

    // ---- events

    #[test]
    fn events_have_the_shapes_the_page_reads() {
        assert_eq!(
            AppServerEvent::Line {
                text: "{\"a\":1}".into()
            }
            .to_json(),
            json!({ "kind": "line", "text": "{\"a\":1}" })
        );
        assert_eq!(
            AppServerEvent::Invalid { reason: "utf8" }.to_json(),
            json!({ "kind": "invalid", "reason": "utf8" })
        );
        assert_eq!(
            AppServerEvent::Stderr { bytes: 7 }.to_json(),
            json!({ "kind": "stderr", "bytes": 7 })
        );
        assert_eq!(
            AppServerEvent::Close {
                reason: "exited",
                code: Some(3)
            }
            .to_json(),
            json!({ "kind": "close", "reason": "exited", "code": 3 })
        );
        assert_eq!(
            AppServerEvent::Close {
                reason: "signal",
                code: None
            }
            .to_json(),
            json!({ "kind": "close", "reason": "signal" })
        );
    }

    #[test]
    fn lines_and_skipped_lines_pass_through_in_order() {
        let r = rig("lines");
        let got = started(&r);
        r.host.feed(HostEvent::Line("a".into()));
        r.host.feed(HostEvent::Invalid);
        r.host.feed(HostEvent::Line("b".into()));
        r.host.feed(HostEvent::Overflow);
        assert_eq!(
            *got.lock().unwrap(),
            vec![
                AppServerEvent::Line { text: "a".into() },
                AppServerEvent::Invalid { reason: "utf8" },
                AppServerEvent::Line { text: "b".into() },
                AppServerEvent::Invalid {
                    reason: "too_large"
                },
            ]
        );
    }

    #[test]
    fn standard_error_is_reported_at_once_then_at_most_once_per_window() {
        let r = rig("stderr");
        let got = started(&r);
        r.host.feed(HostEvent::Stderr { bytes: 10 }); // first: immediate
        r.clock.store(400, Ordering::SeqCst);
        r.host.feed(HostEvent::Stderr { bytes: 20 }); // inside the window: held
        r.clock.store(999, Ordering::SeqCst);
        r.host.feed(HostEvent::Stderr { bytes: 30 }); // still inside
        assert_eq!(
            *got.lock().unwrap(),
            vec![AppServerEvent::Stderr { bytes: 10 }]
        );
        r.clock.store(1_000, Ordering::SeqCst);
        r.host.feed(HostEvent::Stderr { bytes: 5 }); // the window is over: 20 + 30 + 5 in one report
        assert_eq!(
            got.lock().unwrap().last().unwrap(),
            &AppServerEvent::Stderr { bytes: 55 }
        );
        assert_eq!(got.lock().unwrap().len(), 2);
        // a flood of small chunks inside one window makes no events at all
        for i in 0..1_000u64 {
            r.clock.store(1_001 + i % 500, Ordering::SeqCst);
            r.host.feed(HostEvent::Stderr { bytes: 1 });
        }
        assert_eq!(got.lock().unwrap().len(), 2);
    }

    #[test]
    fn what_is_still_held_is_reported_just_before_close_and_never_as_text() {
        let r = rig("flush");
        let got = started(&r);
        r.host.feed(HostEvent::Stderr { bytes: 10 });
        r.host.feed(HostEvent::Stderr { bytes: 20 });
        r.host.feed(HostEvent::Close { code: Some(1) });
        assert_eq!(
            *got.lock().unwrap(),
            vec![
                AppServerEvent::Stderr { bytes: 10 },
                AppServerEvent::Stderr { bytes: 20 },
                AppServerEvent::Close {
                    reason: "exited",
                    code: Some(1)
                },
            ]
        );
        // nothing held: no empty report
        let r = rig("flush2");
        let got = started(&r);
        r.host.feed(HostEvent::Close { code: Some(0) });
        assert_eq!(
            *got.lock().unwrap(),
            vec![AppServerEvent::Close {
                reason: "exited",
                code: Some(0)
            }]
        );
    }

    #[test]
    fn close_says_why_the_child_is_gone() {
        let r = rig("reasons");
        let got = started(&r);
        r.host.feed(HostEvent::Close { code: None });
        assert_eq!(
            *got.lock().unwrap(),
            vec![AppServerEvent::Close {
                reason: "signal",
                code: None
            }]
        );
        // a child that this app asked to end is `stopped`, whatever code it left with
        let r = rig("reasons2");
        let got = started(&r);
        r.svc.stop();
        r.host.feed(HostEvent::Close { code: Some(0) });
        assert_eq!(
            *got.lock().unwrap(),
            vec![AppServerEvent::Close {
                reason: "stopped",
                code: Some(0)
            }]
        );
        // and the end of the app counts the same way
        let r = rig("reasons3");
        let got = started(&r);
        r.svc.stop_for_exit();
        r.host.feed(HostEvent::Close { code: None });
        assert_eq!(
            *got.lock().unwrap(),
            vec![AppServerEvent::Close {
                reason: "stopped",
                code: None
            }]
        );
    }

    #[test]
    fn a_new_start_forgets_an_earlier_stop() {
        let r = rig("restart");
        started(&r);
        r.svc.stop();
        r.host.running.store(false, Ordering::SeqCst);
        let got = started(&r);
        r.host.feed(HostEvent::Close { code: Some(2) });
        assert_eq!(
            *got.lock().unwrap(),
            vec![AppServerEvent::Close {
                reason: "exited",
                code: Some(2)
            }]
        );
    }

    // ---- stop

    #[test]
    fn stop_reports_whether_the_child_is_gone_and_what_became_of_leftovers() {
        let r = rig("stop");
        started(&r);
        let cases = [
            (None, "incomplete"), // report(true, ..): a child was there and nothing is known of leftovers
            (Some(SweepReport::Unsupported), "unsupported"),
            (Some(SweepReport::NotFinished), "incomplete"),
            (
                Some(SweepReport::Done {
                    signalled: vec![5],
                    failed: vec![],
                    skipped: vec![],
                    remaining: vec![],
                }),
                "swept",
            ),
            (
                Some(SweepReport::Done {
                    signalled: vec![],
                    failed: vec![],
                    skipped: vec![],
                    remaining: vec![],
                }),
                "none_found",
            ),
            (
                Some(SweepReport::Done {
                    signalled: vec![5],
                    failed: vec![6],
                    skipped: vec![],
                    remaining: vec![],
                }),
                "incomplete",
            ),
            (
                Some(SweepReport::Done {
                    signalled: vec![5],
                    failed: vec![],
                    skipped: vec![9],
                    remaining: vec![],
                }),
                "incomplete",
            ),
            (
                Some(SweepReport::Done {
                    signalled: vec![5],
                    failed: vec![],
                    skipped: vec![],
                    remaining: vec![5],
                }),
                "incomplete",
            ),
        ];
        for (sweep, word) in cases {
            *r.host.report.lock().unwrap() = report(true, sweep);
            assert_eq!(r.svc.stop(), json!({ "exited": true, "orphans": word }));
        }
        *r.host.report.lock().unwrap() = report(false, None);
        assert_eq!(
            r.svc.stop(),
            json!({ "exited": true, "orphans": "not_needed" }),
            "no child, nothing to look for"
        );
        let mut stuck = report(true, Some(SweepReport::Unsupported));
        stuck.exited = false;
        *r.host.report.lock().unwrap() = stuck;
        assert_eq!(
            r.svc.stop(),
            json!({ "exited": false, "orphans": "unsupported" })
        );
    }

    #[test]
    fn stop_with_no_child_does_nothing_and_does_not_mark_the_next_exit_as_stopped() {
        let r = rig("nochild");
        *r.host.report.lock().unwrap() = report(false, None);
        assert_eq!(
            r.svc.stop(),
            json!({ "exited": true, "orphans": "not_needed" })
        );
        let got = started(&r);
        r.host.feed(HostEvent::Close { code: Some(9) });
        assert_eq!(
            *got.lock().unwrap(),
            vec![AppServerEvent::Close {
                reason: "exited",
                code: Some(9)
            }]
        );
    }

    #[test]
    fn the_stop_at_app_exit_is_the_host_stop_for_exit_and_only_that() {
        let r = rig("exit");
        started(&r);
        r.svc.stop_for_exit();
        assert_eq!(*r.host.stops.lock().unwrap(), vec!["exit"]);
        r.svc.stop();
        assert_eq!(*r.host.stops.lock().unwrap(), vec!["exit", "stop"]);
        assert!(EXIT_STOP_BUDGET.as_secs() <= 12);
    }

    // ---- the environment of this process

    #[cfg(unix)]
    #[test]
    fn variables_that_are_not_valid_text_are_dropped() {
        use std::os::unix::ffi::OsStringExt;
        let vars = vec![
            (OsString::from("PATH"), OsString::from("/usr/bin")),
            (OsString::from("BAD"), OsString::from_vec(vec![0x66, 0xff])),
            (OsString::from_vec(vec![0xff, 0x41]), OsString::from("v")),
            (OsString::from("HOME"), OsString::from("/home/me")),
        ];
        assert_eq!(
            unicode_vars(vars.into_iter()),
            vars_pairs(&[("PATH", "/usr/bin"), ("HOME", "/home/me")])
        );
    }

    #[cfg(unix)]
    fn vars_pairs(p: &[(&str, &str)]) -> Vec<(String, String)> {
        vars(p)
    }

    // ---- the whole way with the real host and a script that stands in for Node

    #[cfg(unix)]
    #[test]
    fn the_real_host_runs_a_stand_in_and_the_guard_stands_in_front_of_it() {
        use crate::commands::node_check::SystemNodeProbe;
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};

        let dir = std::env::temp_dir().join(format!("frapto-appserver-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _cleanup = Cleanup(dir.clone());
        let node_path = dir.join("node");
        std::fs::write(
            &node_path,
            "#!/bin/sh\n\
             if [ \"$1\" = \"--version\" ]; then echo v22.12.0; exit 0; fi\n\
             echo \"ready:$2:$3:$4:$5:$6\"\n\
             echo 'something on stderr' >&2\n\
             while IFS= read -r l; do\n\
               echo \"echo:$l\"\n\
               case \"$l\" in *'\"shutdown\"'*) exit 0;; esac\n\
             done\n",
        )
        .unwrap();
        std::fs::set_permissions(&node_path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cli = dir.join("frapto.mjs");
        std::fs::write(&cli, "//\n").unwrap();

        let allowed = Arc::new(AllowedCwds::default());
        allowed.add(PathBuf::from(PICKED));
        let svc = AppServerService::new(
            Arc::new(Arc::new(AppServerHost::real())),
            allowed,
            Arc::new(SystemNodeProbe::with(
                Some(dir.clone().into_os_string()),
                vec![],
                Duration::from_secs(20),
            )),
            Arc::new(crate::commands::store::now_ms),
        );
        let (emit, got) = collector();
        svc.start(&cli, 77, vars(&[("NODE_OPTIONS", "--evil")]), emit.clone())
            .unwrap();
        assert_eq!(
            svc.start(&cli, 77, vars(&[]), emit),
            Err(Code::AlreadyRunning)
        );
        let wait_for = |want: &dyn Fn(&[AppServerEvent]) -> bool| {
            let t0 = Instant::now();
            loop {
                if want(&got.lock().unwrap()) {
                    return;
                }
                assert!(
                    t0.elapsed() < Duration::from_secs(60),
                    "{:?}",
                    got.lock().unwrap()
                );
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        let has_line = |text: String| {
            move |evs: &[AppServerEvent]| evs.contains(&AppServerEvent::Line { text: text.clone() })
        };
        wait_for(&has_line(
            "ready:app-server:--parent-pid:77:--max-sessions:4".to_string(),
        ));
        wait_for(&|evs| {
            evs.iter()
                .any(|e| matches!(e, AppServerEvent::Stderr { .. }))
        });
        // a line the guard accepts is echoed by the child; one it refuses never arrives
        let good = list_request(PICKED);
        assert_eq!(svc.write(&good), Ok(()));
        wait_for(&has_line(format!("echo:{good}")));
        let evil =
            line(json!({"jsonrpc":"2.0","id":2,"method":"trust.grant","params":{"cwd":PICKED}}));
        assert_eq!(svc.write(&evil), Err(Code::Refused));
        assert_eq!(svc.write(&list_request("/etc")), Err(Code::Refused));
        // the stop asks with a `shutdown` request; the stand-in leaves on it
        let out = svc.stop();
        // the stand-in left nothing behind, and that was looked at (after its own end too)
        assert_eq!(out, json!({ "exited": true, "orphans": "none_found" }));
        wait_for(&|evs| {
            evs.iter().any(|e| {
                matches!(
                    e,
                    AppServerEvent::Close {
                        reason: "stopped",
                        ..
                    }
                )
            })
        });
        let evs = got.lock().unwrap().clone();
        assert!(
            !evs.iter().any(|e| matches!(e, AppServerEvent::Line { text } if text.contains("trust.grant") || text.contains("/etc"))),
            "{evs:?}"
        );
        assert!(
            !format!("{evs:?}").contains("something on stderr"),
            "stderr text must not reach the page"
        );
    }
}
