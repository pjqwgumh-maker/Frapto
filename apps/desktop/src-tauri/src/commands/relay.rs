// SPDX-License-Identifier: Apache-2.0
//! The `relay_*` commands: how the WebView learns where the relay is and, when the person asks, how it
//! gets one started (Phase 4a, D5, D6). Modelled on Relay Desktop's shell (`relay-desktop/src-tauri/src/lib.rs`)
//! and built on its `relay-link` crate, cut down to what Desktop needs: no tray, no quit handshake.
//!
//! The commands and what they may do:
//! - `relay_connection`: discovery only. The environment (`FRAPTO_RELAY_URL` + `FRAPTO_RELAY_TOKEN`), then
//!   `relay.json` plus an unauthenticated health probe. It never starts a process (D6: nothing is started
//!   without the person pressing the button).
//! - `relay_start`: attach to a relay that answers, otherwise start the bundled sidecar once, wait for its
//!   `relay.json` and return it as `owned`. Only the page's button calls it.
//! - `relay_quit`: stop the relay this app started (never an attached one) and exit. The same stop runs when
//!   the app exits any other way (`stop_owned` from the `Exit` run event in lib.rs).
//!
//! The decisions are plain functions over the [`Host`] trait, so that `cargo test` covers them without a
//! window or a process. What is left in the Tauri glue at the bottom (spawning and signalling the sidecar) is
//! UNVERIFIED: this environment has no display and the shell is never run here.
//!
//! Secret hygiene:
//! - The token goes to the page only as the return value of `relay_connection` / `relay_start`
//!   ([`Connection::to_json`], the only `reveal()`), in memory, never in a URL, an argument, an environment
//!   variable, a log line or an error. [`Connection`] holds it in `relay_link::Token`, which prints
//!   `[redacted]`.
//! - A failure crosses IPC as one of four fixed code strings ([`CODES`]) and nothing else: no path, address or
//!   file content. `not_found` also covers a discovery file that is malformed or points off this machine.
//! - An address that is not `http://127.0.0.1` or `http://localhost` is never returned, never probed and the
//!   token is never sent to it. `http://[::1]` is refused too: the page's policy cannot connect to it (csp.ts).
//! - The sidecar's output is drained and dropped, never printed. It is started from Rust only, without
//!   `FRAPTO_RELAY_URL` / `FRAPTO_RELAY_TOKEN`, and with no secret in its arguments.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use relay_link::{
    check_health, connect_step, connection_from_env, decide_attach, discovery_path, inherit_env,
    is_owned, poll_until, read_discovery, validate_loopback, wait_for_relay, Attach, ConnectKind,
    ConnectStep, Discovery, EnvLookup, Os, ProcessEnv, Token,
};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

/// The only error text that crosses IPC, in this order.
pub const CODES: [&str; 4] = ["not_found", "auth", "start_failed", "timeout"];

/// Why a relay command failed. `Auth` is part of the contract with the page (`tauriSource.ts` accepts it)
/// but nothing here makes a credentialed call (no HTTP client with a token in this crate: the page checks the
/// token with its own first request and shows `auth_failed` itself), so Rust does not produce it today.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fail {
    NotFound,
    #[allow(dead_code)] // part of the contract with the page, see above
    Auth,
    StartFailed,
    Timeout,
}

impl Fail {
    pub fn code(self) -> &'static str {
        match self {
            Fail::NotFound => CODES[0],
            Fail::Auth => CODES[1],
            Fail::StartFailed => CODES[2],
            Fail::Timeout => CODES[3],
        }
    }
}

/// Whether this app started the relay the page is connected to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Attached,
    Owned,
}

/// What the page receives. The token stays in `Token` (prints `[redacted]`) until [`Connection::to_json`].
#[derive(Debug)]
pub struct Connection {
    pub base_url: String,
    pub token: Token,
    pub mode: Mode,
}

impl Connection {
    /// `{ base_url, token, mode }`: the one place the token leaves its wrapper.
    pub fn to_json(&self) -> Value {
        json!({
            "base_url": self.base_url,
            "token": self.token.reveal(),
            "mode": match self.mode { Mode::Attached => "attached", Mode::Owned => "owned" },
        })
    }
}

/// Everything the decisions need from the outside world. The real one is [`RealHost`]; tests use a fake with
/// no process, no network and no clock.
pub trait Host {
    fn env(&self) -> &dyn EnvLookup;
    fn os(&self) -> Os;
    /// `GET <base>/admin/v1/health`, no credentials. Only an address is passed: the token cannot go with it.
    fn healthy(&self, base_url: &str) -> bool;
    /// The pid of the relay this app started, while it has not exited.
    fn child_pid(&self) -> Option<u32>;
    /// A relay was started by this app at least once in this run.
    fn spawned_before(&self) -> bool;
    /// Starts the bundled relay (never replaces a live one).
    fn spawn(&self) -> Result<(), Fail>;
    fn sleep(&self, d: Duration);
}

/// The page can connect to `http://127.0.0.1` and `http://localhost` only (csp.ts `connect-src`).
fn page_can_reach(base_url: &str) -> bool {
    validate_loopback(base_url).is_ok() && !base_url.starts_with("http://[")
}

/// The environment, then `relay.json` plus a health probe. `Ok(None)` = no relay answers. An address that is
/// off this machine (or that the page cannot reach) is never probed and never returned.
fn find_relay(host: &dyn Host) -> Result<Option<Discovery>, Fail> {
    match connection_from_env(host.env()) {
        // Pointed somewhere by the person: attach or fail, never start a second relay.
        Ok(Some(d)) => {
            return if page_can_reach(&d.base_url) && host.healthy(&d.base_url) {
                Ok(Some(d))
            } else {
                Err(Fail::NotFound)
            };
        }
        Ok(None) => {}
        Err(_) => return Err(Fail::NotFound),
    }
    let Ok(path) = discovery_path(host.env(), host.os()) else {
        return Ok(None);
    };
    let found = read_discovery(&path)
        .ok()
        .filter(|d| page_can_reach(&d.base_url));
    let healthy = found.as_ref().is_some_and(|d| host.healthy(&d.base_url));
    Ok(match decide_attach(found, healthy) {
        Attach::Attached(d) => Some(d),
        Attach::NoRelay => None,
    })
}

fn connection_of(d: &Discovery, child_pid: Option<u32>) -> Connection {
    Connection {
        base_url: d.base_url.clone(),
        token: d.token.clone(),
        mode: if is_owned(d, child_pid) {
            Mode::Owned
        } else {
            Mode::Attached
        },
    }
}

/// `relay_connection`: find a relay that answers. Takes no way to start one.
pub fn connection(host: &dyn Host) -> Result<Connection, Fail> {
    match find_relay(host)? {
        Some(d) => Ok(connection_of(&d, host.child_pid())),
        None => Err(Fail::NotFound),
    }
}

/// `relay_start`: attach to a relay that answers, else start one (once) and wait for it.
pub fn start(host: &dyn Host, attempts: u32, interval: Duration) -> Result<Connection, Fail> {
    let found = find_relay(host)?;
    let step = connect_step(
        ConnectKind::Connection,
        host.spawned_before(),
        found.is_some(),
        host.child_pid().is_some(),
    );
    match (step, found) {
        (ConnectStep::Attach, Some(d)) => return Ok(connection_of(&d, host.child_pid())),
        (ConnectStep::Spawn, _) => host.spawn()?,
        // A child of ours is still alive: do not start another, keep waiting for it.
        (ConnectStep::WaitForChild, _) => {}
        _ => return Err(Fail::NotFound),
    }
    wait_for_relay(
        attempts,
        interval,
        || find_relay(host).ok().flatten(),
        |d| host.sleep(d),
    )
    .map(|d| connection_of(&d, host.child_pid()))
    .ok_or(Fail::Timeout)
}

/// A relay process this app started. `H` is the handle that can kill it (`CommandChild` in the app).
pub struct Child<H> {
    pub handle: H,
    pub pid: u32,
    pub exited: Arc<AtomicBool>,
}

/// The relay this app started, if any. An attached relay never appears here, so it is never stopped.
pub struct Supervisor<H> {
    child: Mutex<Option<Child<H>>>,
    spawned: AtomicBool,
}

impl<H> Default for Supervisor<H> {
    fn default() -> Self {
        Self::new()
    }
}

impl<H> Supervisor<H> {
    pub fn new() -> Supervisor<H> {
        Supervisor {
            child: Mutex::new(None),
            spawned: AtomicBool::new(false),
        }
    }

    /// The pid of our relay while it has not exited.
    pub fn alive_pid(&self) -> Option<u32> {
        self.child
            .lock()
            .ok()?
            .as_ref()
            .filter(|c| !c.exited.load(Ordering::SeqCst))
            .map(|c| c.pid)
    }

    pub fn spawned_before(&self) -> bool {
        self.spawned.load(Ordering::SeqCst)
    }

    /// Records a relay this app just started.
    pub fn adopt(&self, child: Child<H>) {
        if let Ok(mut g) = self.child.lock() {
            *g = Some(child);
            self.spawned.store(true, Ordering::SeqCst);
        }
    }

    /// Hands the relay we started to `stop`, once. Nothing to stop (attached only, already stopped, or
    /// already exited: its pid may be reused) calls nothing and returns false.
    pub fn stop_owned(&self, stop: impl FnOnce(Child<H>)) -> bool {
        let Some(child) = self.child.lock().ok().and_then(|mut g| g.take()) else {
            return false;
        };
        if child.exited.load(Ordering::SeqCst) {
            return false;
        }
        stop(child);
        true
    }

    #[cfg(test)]
    pub fn mark_exited_for_test(&self) {
        if let Some(c) = self.child.lock().expect("lock").as_ref() {
            c.exited.store(true, Ordering::SeqCst);
        }
    }
}

// ---- Tauri glue. UNVERIFIED: needs a window and a real process; not run in this environment. ----

const HEALTH_TIMEOUT: Duration = Duration::from_secs(2);
/// 40 x 250 ms = 10 s for `relay.json` to appear and the relay to answer.
const START_ATTEMPTS: u32 = 40;
const START_INTERVAL: Duration = Duration::from_millis(250);
/// 100 x 100 ms = 10 s, the relay's own graceful-shutdown limit (Unix).
#[cfg(unix)]
const STOP_ATTEMPTS: u32 = 100;
/// After a hard kill (Windows) wait up to 3 s for the process to be gone.
#[cfg(not(unix))]
const STOP_ATTEMPTS: u32 = 30;
const STOP_INTERVAL: Duration = Duration::from_millis(100);

/// In Tauri's managed state.
#[derive(Default)]
pub struct RelayState {
    supervisor: Supervisor<CommandChild>,
    /// One `relay_start` at a time: a second press waits, then finds the relay the first one started.
    start_gate: Mutex<()>,
}

struct RealHost<'a> {
    app: &'a AppHandle,
    state: &'a RelayState,
}

impl Host for RealHost<'_> {
    fn env(&self) -> &dyn EnvLookup {
        &ProcessEnv
    }
    fn os(&self) -> Os {
        Os::current()
    }
    fn healthy(&self, base_url: &str) -> bool {
        check_health(base_url, HEALTH_TIMEOUT)
    }
    fn child_pid(&self) -> Option<u32> {
        self.state.supervisor.alive_pid()
    }
    fn spawned_before(&self) -> bool {
        self.state.supervisor.spawned_before()
    }
    fn spawn(&self) -> Result<(), Fail> {
        // Single flight: never replace (and so orphan) a relay of ours that is still alive.
        if self.state.supervisor.alive_pid().is_some() {
            return Ok(());
        }
        // No argument carries a secret: the relay makes its own token. The client-side address and token
        // variables are not passed on.
        let (mut rx, handle) = self
            .app
            .shell()
            .sidecar("frapto-relay")
            .map(|c| {
                c.env_clear()
                    .envs(std::env::vars().filter(|(k, _)| inherit_env(k)))
            })
            .and_then(|c| c.args(["serve"]).spawn())
            .map_err(|_| Fail::StartFailed)?;
        let exited = Arc::new(AtomicBool::new(false));
        let flag = exited.clone();
        // Drain and drop the output so the pipes never fill. Nothing is logged: the relay's lines are not
        // ours to print and could name a token file.
        tauri::async_runtime::spawn(async move {
            while let Some(ev) = rx.recv().await {
                if matches!(ev, CommandEvent::Terminated(_)) {
                    break;
                }
            }
            flag.store(true, Ordering::SeqCst);
        });
        let pid = handle.pid();
        self.state.supervisor.adopt(Child {
            handle,
            pid,
            exited,
        });
        Ok(())
    }
    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }
}

/// SIGTERM so the relay can close its sockets, then a hard kill after 10 s.
#[cfg(unix)]
fn terminate(child: Child<CommandChild>) {
    let _ = std::process::Command::new("kill")
        .args(["-TERM", &child.pid.to_string()])
        .status();
    let done = poll_until(
        STOP_ATTEMPTS,
        STOP_INTERVAL,
        || child.exited.load(Ordering::SeqCst),
        std::thread::sleep,
    );
    if !done {
        let _ = child.handle.kill();
    }
}

/// NOT graceful: a console-less Windows child has no SIGTERM and the relay has no shutdown request on the
/// Admin API (Go is frozen), so this ends the process at once. The relay's last buffered request logs may be
/// lost and `relay.json` is left stale (the next start treats it as stale).
#[cfg(not(unix))]
fn terminate(child: Child<CommandChild>) {
    let exited = child.exited.clone();
    let _ = child.handle.kill();
    poll_until(
        STOP_ATTEMPTS,
        STOP_INTERVAL,
        || exited.load(Ordering::SeqCst),
        std::thread::sleep,
    );
}

/// Stops the relay this app started, if any. An attached relay is not touched. Blocks for up to 10 s.
pub fn stop_owned(app: &AppHandle) {
    if let Some(state) = app.try_state::<RelayState>() {
        state.supervisor.stop_owned(terminate);
    }
}

fn answer(r: Result<Connection, Fail>) -> Result<Value, String> {
    r.map(|c| c.to_json()).map_err(|f| f.code().to_string())
}

/// Finds a relay that answers. Never starts one.
#[tauri::command]
pub async fn relay_connection(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<RelayState>();
        answer(connection(&RealHost {
            app: &app,
            state: &state,
        }))
    })
    .await
    .map_err(|_| Fail::StartFailed.code().to_string())?
}

/// Attaches to a relay that answers, or starts the bundled one and waits for it (up to 10 s).
#[tauri::command]
pub async fn relay_start(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<RelayState>();
        let _gate = state
            .start_gate
            .lock()
            .map_err(|_| Fail::StartFailed.code().to_string())?;
        answer(start(
            &RealHost {
                app: &app,
                state: &state,
            },
            START_ATTEMPTS,
            START_INTERVAL,
        ))
    })
    .await
    .map_err(|_| Fail::StartFailed.code().to_string())?
}

/// Stops the relay this app started (never an attached one), then exits.
#[tauri::command]
pub fn relay_quit(app: AppHandle) {
    // Off the calling thread: stopping waits.
    tauri::async_runtime::spawn_blocking(move || {
        stop_owned(&app);
        app.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use relay_link::{EnvLookup, Os};
    use serde_json::{json, Value};

    use super::{connection, start, Child, Connection, Fail, Host, Mode, Supervisor, CODES};

    const TOKEN: &str = "frl_SECRET_TOKEN_4711";

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> TempDir {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            loop {
                let n = NEXT.fetch_add(1, Ordering::SeqCst);
                let p = std::env::temp_dir()
                    .join(format!("frapto-desktop-relay-{}-{n}", std::process::id()));
                if fs::create_dir(&p).is_ok() {
                    return TempDir(p);
                }
            }
        }
        fn path(&self) -> &Path {
            &self.0
        }
        fn write_relay_json(&self, base_url: &str, pid: u32) {
            let run = self.0.join("run");
            fs::create_dir_all(&run).expect("run dir");
            let body = format!(
                r#"{{"version":1,"pid":{pid},"base_url":"{base_url}","token":"{TOKEN}","relay_version":"0.1.0","mode":"daemon","started_at":"2026-12-18T09:00:00Z"}}"#
            );
            fs::write(run.join("relay.json"), body).expect("relay.json");
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct Env(HashMap<String, String>);
    impl EnvLookup for Env {
        fn get(&self, k: &str) -> Option<String> {
            self.0.get(k).cloned()
        }
    }

    /// A host with no process, no network and no clock: every effect is a counter or a recorded call.
    struct FakeHost<'a> {
        dir: &'a TempDir,
        env: Env,
        healthy: Cell<bool>,
        health_calls: RefCell<Vec<String>>,
        spawn_calls: Cell<u32>,
        spawn_result: Cell<Result<(), Fail>>,
        /// What a started relay does: write this relay.json right away (the pid is the child's).
        spawn_writes: Cell<Option<&'static str>>,
        sleeps: Cell<u32>,
        /// `relay.json` appears when this many sleeps have happened (after a spawn).
        appear_after_sleeps: Cell<Option<u32>>,
        supervisor: Supervisor<u8>,
    }

    const CHILD_PID: u32 = 41234;

    impl<'a> FakeHost<'a> {
        fn new(dir: &'a TempDir) -> FakeHost<'a> {
            let mut env = HashMap::new();
            env.insert(
                "FRAPTO_HOME".to_string(),
                dir.path().to_string_lossy().into_owned(),
            );
            FakeHost {
                dir,
                env: Env(env),
                healthy: Cell::new(true),
                health_calls: RefCell::new(Vec::new()),
                spawn_calls: Cell::new(0),
                spawn_result: Cell::new(Ok(())),
                spawn_writes: Cell::new(None),
                sleeps: Cell::new(0),
                appear_after_sleeps: Cell::new(None),
                supervisor: Supervisor::new(),
            }
        }
        fn with_env(mut self, k: &str, v: &str) -> Self {
            self.env.0.insert(k.to_string(), v.to_string());
            self
        }
    }

    impl Host for FakeHost<'_> {
        fn env(&self) -> &dyn EnvLookup {
            &self.env
        }
        fn os(&self) -> Os {
            Os::current()
        }
        fn healthy(&self, base_url: &str) -> bool {
            self.health_calls.borrow_mut().push(base_url.to_string());
            self.healthy.get()
        }
        fn child_pid(&self) -> Option<u32> {
            self.supervisor.alive_pid()
        }
        fn spawned_before(&self) -> bool {
            self.supervisor.spawned_before()
        }
        fn spawn(&self) -> Result<(), Fail> {
            self.spawn_calls.set(self.spawn_calls.get() + 1);
            self.spawn_result.get()?;
            self.supervisor.adopt(Child {
                handle: 7u8,
                pid: CHILD_PID,
                exited: Arc::new(AtomicBool::new(false)),
            });
            if let Some(url) = self.spawn_writes.get() {
                self.dir.write_relay_json(url, CHILD_PID);
            }
            Ok(())
        }
        fn sleep(&self, _d: Duration) {
            self.sleeps.set(self.sleeps.get() + 1);
            if self.appear_after_sleeps.get() == Some(self.sleeps.get()) {
                self.dir
                    .write_relay_json("http://127.0.0.1:4141", CHILD_PID);
            }
        }
    }

    fn go(h: &FakeHost<'_>) -> Result<Connection, Fail> {
        start(h, 5, Duration::from_millis(250))
    }

    // ---- relay_connection: discovery only, never a process ----

    #[test]
    fn relay_connection_never_spawns_a_process() {
        // Every way a relay can be absent or odd. `connection` has no way to start one; the fake host
        // counts `spawn` so that a call anywhere in the path would be seen.
        let dir = TempDir::new();

        // 1. nothing on disk
        let h = FakeHost::new(&dir);
        assert_eq!(connection(&h).map(|_| ()), Err(Fail::NotFound));
        assert_eq!(h.spawn_calls.get(), 0);

        // 2. a stale relay.json (nothing answers)
        dir.write_relay_json("http://127.0.0.1:4141", 1);
        let h = FakeHost::new(&dir);
        h.healthy.set(false);
        assert_eq!(connection(&h).map(|_| ()), Err(Fail::NotFound));
        assert_eq!(h.spawn_calls.get(), 0);

        // 3. a relay the user pointed at through the environment that does not answer
        let h = FakeHost::new(&dir)
            .with_env("FRAPTO_RELAY_URL", "http://127.0.0.1:9")
            .with_env("FRAPTO_RELAY_TOKEN", "t");
        h.healthy.set(false);
        assert_eq!(connection(&h).map(|_| ()), Err(Fail::NotFound));
        assert_eq!(h.spawn_calls.get(), 0);

        // 4. a healthy relay: attached, still no process
        let h = FakeHost::new(&dir);
        let c = connection(&h).expect("attached");
        assert_eq!(c.mode, Mode::Attached);
        assert_eq!(h.spawn_calls.get(), 0);
        assert_eq!(h.sleeps.get(), 0, "no waiting either");
    }

    #[test]
    fn relay_connection_attaches_to_a_healthy_relay_and_asks_health_without_the_token() {
        let dir = TempDir::new();
        dir.write_relay_json("http://127.0.0.1:4141", 77);
        let h = FakeHost::new(&dir);
        let c = connection(&h).expect("attached");
        assert_eq!(c.base_url, "http://127.0.0.1:4141");
        assert_eq!(c.token.reveal(), TOKEN);
        // `Host::healthy` only gets an address: the token cannot travel with the probe.
        assert_eq!(*h.health_calls.borrow(), vec!["http://127.0.0.1:4141"]);
    }

    #[test]
    fn a_relay_json_left_by_a_crashed_relay_is_not_attached_to() {
        let dir = TempDir::new();
        dir.write_relay_json("http://127.0.0.1:4141", 77);
        let h = FakeHost::new(&dir);
        h.healthy.set(false);
        assert_eq!(connection(&h).map(|_| ()), Err(Fail::NotFound));
    }

    // ---- relay_start: refuses what is not loopback ----

    #[test]
    fn relay_start_refuses_a_non_loopback_base_url_from_discovery() {
        for url in [
            "http://192.168.1.5:4141",
            "http://evil.example:4141",
            "http://127.0.0.1.evil.example:4141",
            "http://0.0.0.0:4141",
            "https://127.0.0.1:4141",
            // loopback, but the page's policy cannot connect to it (csp.ts: 127.0.0.1 and localhost only)
            "http://[::1]:4141",
        ] {
            let dir = TempDir::new();
            dir.write_relay_json(url, 77);
            let h = FakeHost::new(&dir);
            // The foreign address is not a relay: it is never probed, never returned with the token.
            assert_eq!(connection(&h).map(|_| ()), Err(Fail::NotFound), "{url}");
            assert!(h.health_calls.borrow().is_empty(), "{url} was probed");
            // Starting ignores it the same way and returns only what the started relay wrote.
            let h = FakeHost::new(&dir);
            h.spawn_writes.set(Some("http://127.0.0.1:4141"));
            let c = go(&h).expect("started");
            assert_eq!(c.base_url, "http://127.0.0.1:4141", "{url}");
            assert_eq!(h.spawn_calls.get(), 1, "{url}");
            assert!(
                h.health_calls
                    .borrow()
                    .iter()
                    .all(|u| u == "http://127.0.0.1:4141"),
                "only the loopback address was probed: {url}"
            );
        }
    }

    #[test]
    fn a_non_loopback_address_from_the_environment_is_refused_and_no_relay_is_started() {
        for url in [
            "http://evil.example:4141",
            "https://127.0.0.1:1",
            "http://[::1]:4141",
        ] {
            let dir = TempDir::new();
            let h = FakeHost::new(&dir)
                .with_env("FRAPTO_RELAY_URL", url)
                .with_env("FRAPTO_RELAY_TOKEN", TOKEN);
            assert_eq!(connection(&h).map(|_| ()), Err(Fail::NotFound), "{url}");
            assert_eq!(go(&h).map(|_| ()), Err(Fail::NotFound), "{url}");
            assert_eq!(h.spawn_calls.get(), 0, "{url}: the user pointed elsewhere");
            assert!(h.health_calls.borrow().is_empty(), "{url} was probed");
        }
    }

    #[test]
    fn a_lone_environment_variable_is_ignored_as_in_relay_link() {
        let dir = TempDir::new();
        dir.write_relay_json("http://127.0.0.1:4141", 77);
        let h = FakeHost::new(&dir).with_env("FRAPTO_RELAY_URL", "http://evil.example");
        assert!(connection(&h).is_ok(), "falls through to relay.json");
    }

    // ---- relay_start: attach, spawn once, wait, fail with a fixed code ----

    #[test]
    fn relay_start_attaches_without_a_second_relay_when_one_answers() {
        let dir = TempDir::new();
        dir.write_relay_json("http://127.0.0.1:4141", 77);
        let h = FakeHost::new(&dir);
        let c = go(&h).expect("attached");
        assert_eq!(c.mode, Mode::Attached);
        assert_eq!(h.spawn_calls.get(), 0);
    }

    #[test]
    fn relay_start_spawns_once_waits_for_relay_json_and_reports_owned() {
        let dir = TempDir::new();
        let h = FakeHost::new(&dir);
        h.appear_after_sleeps.set(Some(3));
        let c = go(&h).expect("started");
        assert_eq!(h.spawn_calls.get(), 1);
        assert_eq!(
            h.sleeps.get(),
            3,
            "waited through three probes that found nothing"
        );
        assert_eq!(c.mode, Mode::Owned, "the child's pid wrote relay.json");
        assert_eq!(c.base_url, "http://127.0.0.1:4141");
    }

    #[test]
    fn relay_start_times_out_with_a_fixed_code_and_does_not_spawn_again() {
        let dir = TempDir::new();
        let h = FakeHost::new(&dir); // the relay never writes relay.json
        assert_eq!(go(&h).map(|_| ()), Err(Fail::Timeout));
        assert_eq!(h.spawn_calls.get(), 1);
        assert_eq!(
            h.sleeps.get(),
            4,
            "attempts - 1 sleeps, none after the last probe"
        );
        // A second press while the child is still alive keeps waiting for it: no second relay.
        assert_eq!(go(&h).map(|_| ()), Err(Fail::Timeout));
        assert_eq!(h.spawn_calls.get(), 1);
    }

    #[test]
    fn relay_start_reports_a_failed_spawn_without_waiting() {
        let dir = TempDir::new();
        let h = FakeHost::new(&dir);
        h.spawn_result.set(Err(Fail::StartFailed));
        assert_eq!(go(&h).map(|_| ()), Err(Fail::StartFailed));
        assert_eq!(h.sleeps.get(), 0);
    }

    #[test]
    fn a_dead_child_is_replaced_when_the_user_asks_again() {
        let dir = TempDir::new();
        let h = FakeHost::new(&dir);
        h.appear_after_sleeps.set(Some(1));
        go(&h).expect("first start");
        // The relay process ended; its relay.json is stale now.
        h.healthy.set(false);
        h.supervisor.mark_exited_for_test();
        assert_eq!(h.supervisor.alive_pid(), None);
        assert!(h.supervisor.spawned_before());
        h.healthy.set(true);
        fs::remove_file(dir.path().join("run").join("relay.json")).expect("remove");
        h.appear_after_sleeps.set(Some(h.sleeps.get() + 1));
        go(&h).expect("second start");
        assert_eq!(h.spawn_calls.get(), 2);
    }

    // ---- ownership and quit ----

    #[test]
    fn the_connection_is_owned_only_when_our_child_wrote_relay_json() {
        let dir = TempDir::new();
        // Our child is alive but another relay (another pid) is the one serving: attached.
        dir.write_relay_json("http://127.0.0.1:4141", 999);
        let h = FakeHost::new(&dir);
        h.supervisor.adopt(Child {
            handle: 1u8,
            pid: CHILD_PID,
            exited: Arc::new(AtomicBool::new(false)),
        });
        assert_eq!(connection(&h).expect("c").mode, Mode::Attached);
        // Same pid: owned.
        dir.write_relay_json("http://127.0.0.1:4141", CHILD_PID);
        assert_eq!(connection(&h).expect("c").mode, Mode::Owned);
        // A pid of 0 (the environment case) is never ours.
        let h = FakeHost::new(&dir)
            .with_env("FRAPTO_RELAY_URL", "http://127.0.0.1:4141")
            .with_env("FRAPTO_RELAY_TOKEN", TOKEN);
        h.supervisor.adopt(Child {
            handle: 1u8,
            pid: CHILD_PID,
            exited: Arc::new(AtomicBool::new(false)),
        });
        assert_eq!(connection(&h).expect("c").mode, Mode::Attached);
    }

    #[test]
    fn owned_relay_is_stopped_on_quit_and_an_attached_one_is_left_running() {
        // Attached: connection() found a relay, nothing of ours exists, so quit has nothing to stop.
        let dir = TempDir::new();
        dir.write_relay_json("http://127.0.0.1:4141", 77);
        let h = FakeHost::new(&dir);
        assert_eq!(connection(&h).expect("attached").mode, Mode::Attached);
        let stopped = RefCell::new(Vec::new());
        assert!(!h
            .supervisor
            .stop_owned(|c| stopped.borrow_mut().push(c.pid)));
        assert!(
            stopped.borrow().is_empty(),
            "an attached relay is never stopped"
        );

        // Owned: start() spawned one, quit stops exactly that child, once.
        let dir = TempDir::new();
        let h = FakeHost::new(&dir);
        h.spawn_writes.set(Some("http://127.0.0.1:4141"));
        assert_eq!(go(&h).expect("owned").mode, Mode::Owned);
        assert!(h
            .supervisor
            .stop_owned(|c| stopped.borrow_mut().push(c.pid)));
        assert_eq!(*stopped.borrow(), vec![CHILD_PID]);
        assert!(
            !h.supervisor
                .stop_owned(|c| stopped.borrow_mut().push(c.pid)),
            "a second quit has nothing left to stop"
        );
        assert_eq!(stopped.borrow().len(), 1);
    }

    #[test]
    fn a_relay_that_already_exited_is_not_signalled_on_quit() {
        let sup: Supervisor<u8> = Supervisor::new();
        let exited = Arc::new(AtomicBool::new(false));
        sup.adopt(Child {
            handle: 1,
            pid: 5,
            exited: exited.clone(),
        });
        assert_eq!(sup.alive_pid(), Some(5));
        exited.store(true, Ordering::SeqCst);
        assert_eq!(sup.alive_pid(), None);
        let mut called = false;
        assert!(!sup.stop_owned(|_| called = true));
        assert!(!called, "a pid that may have been reused is not signalled");
    }

    // ---- what crosses IPC ----

    #[test]
    fn the_error_codes_are_exactly_the_four_fixed_strings() {
        assert_eq!(CODES, ["not_found", "auth", "start_failed", "timeout"]);
        let all = [Fail::NotFound, Fail::Auth, Fail::StartFailed, Fail::Timeout];
        let codes: Vec<&str> = all.iter().map(|f| f.code()).collect();
        assert_eq!(codes, CODES);
    }

    #[test]
    fn the_answer_has_three_fields_and_the_debug_text_does_not_show_the_token() {
        let dir = TempDir::new();
        dir.write_relay_json("http://127.0.0.1:4141", 77);
        let h = FakeHost::new(&dir);
        let c = connection(&h).expect("c");
        let v: Value = c.to_json();
        assert_eq!(
            v,
            json!({ "base_url": "http://127.0.0.1:4141", "token": TOKEN, "mode": "attached" })
        );
        assert!(!format!("{c:?}").contains(TOKEN));
        assert!(!format!("{:?}", Fail::NotFound).contains(TOKEN));
    }

    #[test]
    fn no_failure_carries_the_token_a_path_or_the_address() {
        // Every failure of the paths above is one of the four codes; none is built from a file's content.
        let dir = TempDir::new();
        fs::create_dir_all(dir.path().join("run")).expect("run");
        fs::write(
            dir.path().join("run").join("relay.json"),
            format!(r#"{{"version":1,"token":"{TOKEN}","base_url":"#),
        )
        .expect("write");
        let h = FakeHost::new(&dir);
        let e = connection(&h).map(|_| ()).expect_err("malformed");
        assert_eq!(e, Fail::NotFound);
        let text = format!("{e:?} {}", e.code());
        assert!(!text.contains(TOKEN));
        assert!(!text.contains(dir.path().to_string_lossy().as_ref()));
    }

    #[test]
    fn the_source_of_this_file_prints_nothing_and_reveals_the_token_once() {
        let src = include_str!("relay.rs");
        let code = src
            .split("#[cfg(test)]\nmod tests")
            .next()
            .expect("code part");
        for banned in [
            "println!",
            "eprintln!",
            "print!(",
            "dbg!",
            "log::",
            "tracing::",
        ] {
            assert!(!code.contains(banned), "{banned}");
        }
        assert_eq!(
            code.matches(".reveal()").count(),
            1,
            "one place reveals the token"
        );
    }
}
