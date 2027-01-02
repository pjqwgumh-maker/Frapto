// SPDX-License-Identifier: Apache-2.0
// UNVERIFIED in the real shell (no Tauri here): the Windows `TerminateProcess` path and anything
// that needs a real `frapto.mjs`. The Unix paths are tested with real child processes.
//! The host of the app-server child process (phase 4b, plan D2, D4, D7).
//!
//! What it does: starts `<node> <frapto.mjs> app-server --parent-pid <pid> --max-sessions 4` once,
//! turns the child's stdout into lines (`appserver_frame`), writes lines to its stdin, and stops it
//! in a fixed order. What it does not do: decide what the page may write (that is
//! `appserver_guard::check_write`, called by the command layer before `write_line`), or hold any
//! Tauri type (the commands come in a later task; the host takes an event sink).
//!
//! Hygiene:
//! - the child's environment is exactly `appserver_env::build_env` (an allowlist); no token is in
//!   the argv or the environment, and the host never reads `FRAPTO_RELAY_*`. (The child reads the
//!   relay address and token from `relay.json` itself, so it, and every command it runs, CAN read that
//!   file: "no token reaches the child" is true for the environment, the argv and IPC only.) Its
//!   working directory is the CLI's own folder, never the directory Desktop was started in;
//! - the child's standard error is never passed on as text, only as a byte count, and never logged;
//! - every failure crosses as a fixed code.
//!
//! Stop order (D4): ask for `shutdown` (a request line written by the host) and wait; close stdin and
//! wait; SIGTERM and wait; SIGKILL and wait. Whenever the child is gone, however it went (our stop, its own
//! exit, a crash), the orphans that carry its mark are swept once (Linux), and the sweep reads the process
//! table again after a short grace: what ignored SIGTERM is reported, not called swept. The waits are
//! measured by an injected clock, so the order and the times are tested without real waiting.
//! No process group is signalled. Windows has no SIGTERM: its TERM step is `TerminateProcess`.
//!
//! Time (the numbers the tests pin): the ordinary stop waits at most 5 + 5 + 5 + 3 s for the four steps,
//! then at most 1.5 s of sweep grace and 2 s to read the child's last output: 21.5 s, plus the wait for a
//! stop that is already running (it is the same work, so not more than that again). The stop at app exit
//! has ONE budget of 12 s for everything, the wait for another stop, the sweep and the bookkeeping
//! included (4 + 3 + 2 + 1 + 1 s of waits, the rest is slack); when it runs out, the child is left to its
//! `--parent-pid` watcher and the answer says `exited: false`.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use super::appserver_env::{build_env, EnvError, CHILD_MARK_VAR};
use super::appserver_frame::{FrameEvent, LineFramer, MAX_LINE_BYTES_OUT};
use super::appserver_guard::MAX_LINE_BYTES_IN;
use super::appserver_sweep::{is_mark, SweepReport};

/// The most of the child's standard error that is kept (the end of it). Never shown, never logged.
pub const STDERR_KEEP_BYTES: usize = 64 * 1024;
/// The `shutdown` request the host itself writes when it stops the child. Its id is a valid protocol id.
pub const SHUTDOWN_LINE: &str =
    r#"{"jsonrpc":"2.0","id":"frapto-desktop-shutdown","method":"shutdown"}"#;
/// Total time the synchronous stop at app exit may take (D4).
pub const EXIT_STOP_BUDGET: Duration = Duration::from_secs(12);
/// The longest an ordinary stop takes: 5 + 5 + 5 + 3 s of steps, 1.5 s of sweep grace, 2 s for the last
/// output (`DRAIN`). A stop that waits for one already running does not add to it (it finds no child after).
#[cfg_attr(not(test), allow(dead_code))]
pub const ORDINARY_STOP_WORST_CASE: Duration = Duration::from_millis(21_500);
/// How long the sweep may wait, after its SIGTERMs, for the carriers to be gone.
pub const SWEEP_GRACE: Duration = Duration::from_millis(1500);
/// The polling step of the waits for the child's exit.
const POLL: Duration = Duration::from_millis(25);
/// How long, after the child exited, its last output is still read before `close` is sent.
const DRAIN: Duration = Duration::from_secs(2);
const READ_CHUNK: usize = 16 * 1024;

// ------------------------------------------------------------------------------------------------
// What is run

/// What to run. `env` is the complete environment (nothing is inherited).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChildSpec {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub env: Vec<(OsString, OsString)>,
    pub cwd: Option<PathBuf>,
}

impl ChildSpec {
    /// The one command line Desktop runs (D2). The environment is `build_env`'s answer and nothing
    /// else; the argv holds the parent pid and fixed words only.
    pub fn for_app_server(
        node: &Path,
        cli: &Path,
        parent_pid: u32,
        vars: impl Iterator<Item = (String, String)>,
        mark: &str,
    ) -> Result<ChildSpec, EnvError> {
        let env = build_env(vars, mark)?;
        Ok(ChildSpec {
            program: node.as_os_str().to_owned(),
            args: vec![
                cli.as_os_str().to_owned(),
                "app-server".into(),
                "--parent-pid".into(),
                parent_pid.to_string().into(),
                "--max-sessions".into(),
                "4".into(),
            ],
            env,
            // neither Desktop's directory (an install folder, or `/`) nor a folder of the person's: the CLI's own
            cwd: Some(
                cli.parent()
                    .filter(|p| !p.as_os_str().is_empty())
                    .map_or_else(std::env::temp_dir, Path::to_path_buf),
            ),
        })
    }

    /// The mark in the environment, when there is exactly one valid one.
    fn mark(&self) -> Option<String> {
        let mut found = self
            .env
            .iter()
            .filter(|(k, _)| k.to_str() == Some(CHILD_MARK_VAR));
        let first = found.next()?;
        if found.next().is_some() {
            return None;
        }
        first.1.to_str().filter(|m| is_mark(m)).map(str::to_owned)
    }
}

/// A fresh mark: 32 lower-case hex digits. From the operating system's random source on Unix; the
/// fallback mixes the randomly keyed hasher with the clock and the pid (a mark needs to be unique,
/// it is not a secret: the child's environment is readable by the same user anyway).
pub fn new_mark() -> String {
    let mut bytes = [0u8; 16];
    #[cfg(unix)]
    {
        if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
            if f.read_exact(&mut bytes).is_ok() {
                return hex(&bytes);
            }
        }
    }
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for (i, chunk) in bytes.chunks_mut(8).enumerate() {
        let mut h = RandomState::new().build_hasher();
        h.write_u128(nanos);
        h.write_u32(std::process::id());
        h.write_usize(i);
        chunk.copy_from_slice(&h.finish().to_le_bytes());
    }
    hex(&bytes)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

// ------------------------------------------------------------------------------------------------
// The seams (a real implementation and a fake one for the tests)

/// How a child ended. `code` is the exit code; `signal` the signal that ended it (Unix).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExitInfo {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

/// The controls of a running child.
pub trait ChildCtl: Send + Sync {
    #[allow(dead_code)] // not used today; the host signals through `term`/`kill`
    fn pid(&self) -> Option<u32>;
    /// Not blocking. `Some` once the child is gone (and stays `Some`).
    fn try_wait(&self) -> Option<ExitInfo>;
    /// Blocks until the child is gone.
    fn wait(&self) -> ExitInfo;
    /// Asks the child to end (SIGTERM; `TerminateProcess` on Windows). Never touches another process.
    fn term(&self);
    /// Ends the child at once (SIGKILL / `TerminateProcess`).
    fn kill(&self);
}

/// A started child: its pipes (each taken once) and its controls.
pub trait ChildIo: Send {
    fn take_stdin(&mut self) -> Option<Box<dyn Write + Send>>;
    fn take_stdout(&mut self) -> Option<Box<dyn Read + Send>>;
    fn take_stderr(&mut self) -> Option<Box<dyn Read + Send>>;
    fn ctl(&self) -> Arc<dyn ChildCtl>;
}

pub trait Spawner: Send + Sync {
    fn spawn(&self, spec: &ChildSpec) -> std::io::Result<Box<dyn ChildIo>>;
}

/// Time as the stop sees it. The real one sleeps; the fake one only counts.
pub trait Clock: Send + Sync {
    fn now(&self) -> Duration;
    fn sleep(&self, d: Duration);
}

/// Finds and ends what a killed child left behind, by mark.
pub trait Sweeper: Send + Sync {
    /// Ends what carries `mark` and reports it; waits at most `grace` for the carriers to go.
    fn sweep(&self, mark: &str, grace: Duration) -> SweepReport;
}

pub struct SystemClock {
    t0: Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        SystemClock { t0: Instant::now() }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Duration {
        self.t0.elapsed()
    }
    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }
}

/// The real sweep: `/proc`, this process's pid and uid. `Unsupported` off Linux.
pub struct ProcSweeper;

impl Sweeper for ProcSweeper {
    #[cfg(unix)]
    fn sweep(&self, mark: &str, grace: Duration) -> SweepReport {
        // SAFETY: getuid has no arguments and cannot fail.
        let uid = unsafe { libc::getuid() };
        super::appserver_sweep::sweep(mark, Path::new("/proc"), std::process::id(), uid, grace)
    }
    #[cfg(not(unix))]
    fn sweep(&self, _mark: &str, _grace: Duration) -> SweepReport {
        SweepReport::Unsupported
    }
}

// ---- the real process

/// Starts the child with `std::process::Command`: no shell, the environment cleared and then set to
/// the spec's, three pipes. Unix: own process group (and no group kill anywhere). Windows: no console window.
pub struct ProcessSpawner;

struct RealCtl {
    pid: u32,
    child: Mutex<std::process::Child>,
    exit: Mutex<Option<ExitInfo>>,
}

fn exit_info(st: std::process::ExitStatus) -> ExitInfo {
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;
        st.signal()
    };
    #[cfg(not(unix))]
    let signal = None;
    ExitInfo {
        code: st.code(),
        signal,
    }
}

impl RealCtl {
    /// Reaps the child if it is gone. The child lock is held by the caller: a signal is only ever
    /// sent under the same lock and only while the child has not been reaped, so a recycled pid
    /// cannot be signalled.
    fn reap(&self, child: &mut std::process::Child) -> Option<ExitInfo> {
        let mut cached = self.exit.lock().unwrap_or_else(|e| e.into_inner());
        if cached.is_some() {
            return *cached;
        }
        match child.try_wait() {
            Ok(Some(st)) => {
                *cached = Some(exit_info(st));
                *cached
            }
            Ok(None) => None,
            Err(_) => {
                // The operating system cannot tell: treat the child as gone, with no code.
                *cached = Some(ExitInfo {
                    code: None,
                    signal: None,
                });
                *cached
            }
        }
    }
}

impl ChildCtl for RealCtl {
    fn pid(&self) -> Option<u32> {
        Some(self.pid)
    }
    fn try_wait(&self) -> Option<ExitInfo> {
        let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
        self.reap(&mut child)
    }
    fn wait(&self) -> ExitInfo {
        loop {
            if let Some(i) = self.try_wait() {
                return i;
            }
            std::thread::sleep(POLL);
        }
    }
    fn term(&self) {
        let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if self.reap(&mut child).is_some() {
            return;
        }
        #[cfg(unix)]
        {
            if let Ok(p) = libc::pid_t::try_from(self.pid) {
                if p > 0 {
                    // SAFETY: a positive pid of a child that has not been reaped (checked under the
                    // lock that also guards reaping) and a valid signal number. Never a group (no negative pid).
                    unsafe {
                        libc::kill(p, libc::SIGTERM);
                    }
                }
            }
        }
        #[cfg(not(unix))]
        {
            // No SIGTERM without a console: the strongest thing there is (plan D4, UNVERIFIED).
            let _ = child.kill();
        }
    }
    fn kill(&self) {
        let mut child = self.child.lock().unwrap_or_else(|e| e.into_inner());
        if self.reap(&mut child).is_some() {
            return;
        }
        let _ = child.kill();
    }
}

struct RealIo {
    stdin: Option<std::process::ChildStdin>,
    stdout: Option<std::process::ChildStdout>,
    stderr: Option<std::process::ChildStderr>,
    ctl: Arc<RealCtl>,
}

impl ChildIo for RealIo {
    fn take_stdin(&mut self) -> Option<Box<dyn Write + Send>> {
        self.stdin
            .take()
            .map(|s| Box::new(s) as Box<dyn Write + Send>)
    }
    fn take_stdout(&mut self) -> Option<Box<dyn Read + Send>> {
        self.stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>)
    }
    fn take_stderr(&mut self) -> Option<Box<dyn Read + Send>> {
        self.stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>)
    }
    fn ctl(&self) -> Arc<dyn ChildCtl> {
        self.ctl.clone()
    }
}

impl Spawner for ProcessSpawner {
    fn spawn(&self, spec: &ChildSpec) -> std::io::Result<Box<dyn ChildIo>> {
        use std::process::{Command, Stdio};
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .env_clear()
            .envs(spec.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(cwd) = &spec.cwd {
            cmd.current_dir(cwd);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Its own group so that a terminal signal aimed at Desktop does not also hit it. The
            // group is never signalled by this code (plan D4).
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let pid = child.id();
        Ok(Box::new(RealIo {
            stdin,
            stdout,
            stderr,
            ctl: Arc::new(RealCtl {
                pid,
                child: Mutex::new(child),
                exit: Mutex::new(None),
            }),
        }))
    }
}

// ------------------------------------------------------------------------------------------------
// Events and errors

/// What the host tells its owner. Nothing here carries the child's standard error as text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostEvent {
    /// One complete line of the child's stdout.
    Line(String),
    /// A line that was not valid UTF-8 (skipped; the next line is unaffected).
    Invalid,
    /// A line longer than `MAX_LINE_BYTES_OUT` (skipped; the connection lives on).
    Overflow,
    /// The child wrote this many bytes to its standard error. Only the count is passed on.
    Stderr { bytes: usize },
    /// The child is gone. `code` is its exit code (`None` when a signal ended it).
    Close { code: Option<i32> },
}

pub type EventSink = Arc<dyn Fn(HostEvent) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StartError {
    AlreadyRunning,
    /// The spec has no single valid mark in its environment.
    Invalid,
    SpawnFailed,
}

impl StartError {
    /// The word the command layer sends is `cmd_error::Code`'s; this one is kept in step by its tests.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn code(self) -> &'static str {
        match self {
            StartError::AlreadyRunning => "already_running",
            StartError::Invalid => "invalid",
            StartError::SpawnFailed => "spawn_failed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteError {
    NotRunning,
    /// Empty, or holds a line break.
    Invalid,
    TooLarge,
    /// The pipe broke.
    Io,
}

impl WriteError {
    #[cfg_attr(not(test), allow(dead_code))] // see StartError::code
    pub fn code(self) -> &'static str {
        match self {
            WriteError::NotRunning => "not_running",
            WriteError::Invalid => "invalid",
            WriteError::TooLarge => "too_large",
            WriteError::Io => "not_running",
        }
    }
}

// ------------------------------------------------------------------------------------------------
// The host

/// The steps of stopping, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopPhase {
    Shutdown,
    CloseStdin,
    Term,
    Kill,
}

/// How long each step waits for the child to be gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StopTimings {
    pub shutdown: Duration,
    pub close_stdin: Duration,
    pub term: Duration,
    pub kill: Duration,
    /// The grace the sweep may take after the child is gone.
    pub sweep: Duration,
}

impl Default for StopTimings {
    fn default() -> Self {
        StopTimings {
            shutdown: Duration::from_secs(5),
            close_stdin: Duration::from_secs(5),
            term: Duration::from_secs(5),
            kill: Duration::from_secs(3),
            sweep: SWEEP_GRACE,
        }
    }
}

impl StopTimings {
    /// For the stop at app exit: 4 + 3 + 2 + 1 + 1 = 11 seconds of waits inside the 12 of
    /// `EXIT_STOP_BUDGET` (the second left over is for the bookkeeping).
    pub fn for_exit() -> Self {
        StopTimings {
            shutdown: Duration::from_secs(4),
            close_stdin: Duration::from_secs(3),
            term: Duration::from_secs(2),
            kill: Duration::from_secs(1),
            sweep: Duration::from_secs(1),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StopReport {
    /// False when there was no child (nothing was done).
    pub was_running: bool,
    /// The steps that were started, in order.
    pub phases: Vec<StopPhase>,
    /// Whether the child is gone at the end.
    pub exited: bool,
    /// What the sweep of the orphans found; `None` when there was no child, or when the stop gave up
    /// before the child was even asked (another stop held the turn and the time ran out).
    pub sweep: Option<SweepReport>,
}

struct Running {
    id: u64,
    mark: String,
    ctl: Arc<dyn ChildCtl>,
    stdin: Mutex<Option<Box<dyn Write + Send>>>,
    /// True once `close` was sent: later events are dropped. The lock also orders emits.
    gate: Mutex<bool>,
    sink: EventSink,
    stdout_done: (Mutex<bool>, Condvar),
    /// Held while the end of the child is processed; whoever comes second waits for the first.
    finished: Mutex<bool>,
    stderr_tail: Mutex<Vec<u8>>,
    stderr_total: AtomicU64,
    /// The sweep done when the child was finished (set before `finished` turns true).
    sweep: Mutex<Option<SweepReport>>,
}

impl Running {
    fn emit(&self, ev: HostEvent) {
        let closed = self.gate.lock().unwrap_or_else(|e| e.into_inner());
        if !*closed {
            (self.sink)(ev);
        }
    }
}

pub struct AppServerHost {
    spawner: Arc<dyn Spawner>,
    clock: Arc<dyn Clock>,
    sweeper: Arc<dyn Sweeper>,
    drain: Duration,
    state: Mutex<Option<Arc<Running>>>,
    stop_gate: Mutex<()>,
    next_id: AtomicU64,
}

impl AppServerHost {
    pub fn new(
        spawner: Arc<dyn Spawner>,
        clock: Arc<dyn Clock>,
        sweeper: Arc<dyn Sweeper>,
    ) -> Self {
        AppServerHost {
            spawner,
            clock,
            sweeper,
            drain: DRAIN,
            state: Mutex::new(None),
            stop_gate: Mutex::new(()),
            next_id: AtomicU64::new(1),
        }
    }

    /// The host with the real process, clock and sweep.
    pub fn real() -> Self {
        Self::new(
            Arc::new(ProcessSpawner),
            Arc::new(SystemClock::new()),
            Arc::new(ProcSweeper),
        )
    }

    #[cfg(test)]
    fn with_drain(mut self, d: Duration) -> Self {
        self.drain = d;
        self
    }

    pub fn is_running(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// Starts the child. One child at a time: a second call answers `AlreadyRunning`.
    pub fn start(self: &Arc<Self>, spec: ChildSpec, sink: EventSink) -> Result<(), StartError> {
        let mark = spec.mark().ok_or(StartError::Invalid)?;
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.is_some() {
            return Err(StartError::AlreadyRunning);
        }
        let mut io = self
            .spawner
            .spawn(&spec)
            .map_err(|_| StartError::SpawnFailed)?;
        let ctl = io.ctl();
        let (stdin, stdout, stderr) = (io.take_stdin(), io.take_stdout(), io.take_stderr());
        let (Some(stdin), Some(stdout), Some(stderr)) = (stdin, stdout, stderr) else {
            ctl.kill();
            return Err(StartError::SpawnFailed);
        };
        let run = Arc::new(Running {
            id: self.next_id.fetch_add(1, Ordering::SeqCst),
            mark,
            ctl,
            stdin: Mutex::new(Some(stdin)),
            gate: Mutex::new(false),
            sink,
            stdout_done: (Mutex::new(false), Condvar::new()),
            finished: Mutex::new(false),
            stderr_tail: Mutex::new(Vec::new()),
            stderr_total: AtomicU64::new(0),
            sweep: Mutex::new(None),
        });
        let spawned = (|| {
            let r = run.clone();
            std::thread::Builder::new()
                .name("appserver-stdout".into())
                .spawn(move || read_stdout(&r, stdout))?;
            let r = run.clone();
            std::thread::Builder::new()
                .name("appserver-stderr".into())
                .spawn(move || read_stderr(&r, stderr))?;
            let (host, r) = (self.clone(), run.clone());
            std::thread::Builder::new()
                .name("appserver-wait".into())
                .spawn(move || {
                    r.ctl.wait();
                    host.finish(&r);
                })?;
            Ok::<(), std::io::Error>(())
        })();
        if spawned.is_err() {
            run.ctl.kill();
            return Err(StartError::SpawnFailed);
        }
        *state = Some(run);
        Ok(())
    }

    /// Writes one line (and the line break) to the child's stdin. The content is not judged here:
    /// the command layer runs `appserver_guard::check_write` first. Only what would break the framing
    /// is refused: an empty line, a line break inside, more than `MAX_LINE_BYTES_IN`.
    pub fn write_line(&self, line: &str) -> Result<(), WriteError> {
        if line.len() > MAX_LINE_BYTES_IN {
            return Err(WriteError::TooLarge);
        }
        if line.is_empty() || line.contains(['\n', '\r']) {
            return Err(WriteError::Invalid);
        }
        let run = self
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or(WriteError::NotRunning)?;
        let mut buf = Vec::with_capacity(line.len() + 1);
        buf.extend_from_slice(line.as_bytes());
        buf.push(b'\n');
        let mut stdin = run.stdin.lock().unwrap_or_else(|e| e.into_inner());
        let w = stdin.as_mut().ok_or(WriteError::NotRunning)?;
        w.write_all(&buf)
            .and_then(|_| w.flush())
            .map_err(|_| WriteError::Io)
    }

    /// The child is gone (called by the waiter thread, and by `stop` when it saw the exit first).
    /// Reads the last output, sends `close` once, and frees the slot for a new start.
    #[allow(dead_code)] // the waiter thread finishes through `finish`; tests drive this
    pub fn on_exit(&self, run_id: u64) {
        let run = self.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(run) = run.filter(|r| r.id == run_id) {
            self.finish(&run);
        }
    }

    fn finish(&self, run: &Arc<Running>) {
        self.finish_with(run, self.drain, SWEEP_GRACE, None);
    }

    /// Ends the bookkeeping of a child that is gone, once: last output, `close`, the free slot, then the
    /// sweep of the orphans (after `close`, so the page is not kept waiting for it). `give_up_at` (clock time)
    /// bounds the wait for whoever is doing this already. True when it is done, by this call or another.
    fn finish_with(
        &self,
        run: &Arc<Running>,
        drain: Duration,
        grace: Duration,
        give_up_at: Option<Duration>,
    ) -> bool {
        let mut done = match give_up_at {
            None => run.finished.lock().unwrap_or_else(|e| e.into_inner()),
            Some(at) => loop {
                match run.finished.try_lock() {
                    Ok(g) => break g,
                    Err(std::sync::TryLockError::Poisoned(e)) => break e.into_inner(),
                    Err(std::sync::TryLockError::WouldBlock) => {
                        let now = self.clock.now();
                        if now >= at {
                            return false;
                        }
                        self.clock.sleep(POLL.min(at - now));
                    }
                }
            },
        };
        if *done {
            return true;
        }
        // The output the child wrote before it went is delivered before `close`. A process that
        // still holds the pipe open (a grandchild) cannot hold `close` back longer than `drain`.
        {
            let (m, cv) = &run.stdout_done;
            let g = m.lock().unwrap_or_else(|e| e.into_inner());
            let _ = cv.wait_timeout_while(g, drain, |d| !*d);
        }
        let info = run.ctl.try_wait().unwrap_or(ExitInfo {
            code: None,
            signal: None,
        });
        *run.stdin.lock().unwrap_or_else(|e| e.into_inner()) = None;
        // The slot is free before `close` is sent: whoever sees `close` can start again at once.
        {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.as_ref().map(|r| r.id) == Some(run.id) {
                *state = None;
            }
        }
        {
            let mut closed = run.gate.lock().unwrap_or_else(|e| e.into_inner());
            if !*closed {
                (run.sink)(HostEvent::Close { code: info.code });
                *closed = true;
            }
        }
        // Whatever the child started and left behind (it carries the mark) is found now: the child ended
        // by our stop, by itself, or by a crash.
        let report = self.sweeper.sweep(&run.mark, grace);
        *run.sweep.lock().unwrap_or_else(|e| e.into_inner()) = Some(report);
        *done = true;
        true
    }

    /// Waits for the child to be gone for at most `limit` of the clock's time.
    fn wait_exit(&self, run: &Running, limit: Duration) -> bool {
        let start = self.clock.now();
        loop {
            if run.ctl.try_wait().is_some() {
                return true;
            }
            let spent = self.clock.now().saturating_sub(start);
            if spent >= limit {
                return false;
            }
            self.clock.sleep(POLL.min(limit - spent));
        }
    }

    /// Waits for another stop that is running (the turn), for at most until `until` (clock time) when given.
    fn take_turn(&self, until: Option<Duration>) -> Option<std::sync::MutexGuard<'_, ()>> {
        let Some(until) = until else {
            return Some(self.stop_gate.lock().unwrap_or_else(|e| e.into_inner()));
        };
        loop {
            match self.stop_gate.try_lock() {
                Ok(g) => return Some(g),
                Err(std::sync::TryLockError::Poisoned(e)) => return Some(e.into_inner()),
                Err(std::sync::TryLockError::WouldBlock) => {
                    let now = self.clock.now();
                    if now >= until {
                        return None;
                    }
                    self.clock.sleep(POLL.min(until - now));
                }
            }
        }
    }

    /// Stops the child: `shutdown` request, close stdin, SIGTERM, SIGKILL (plan D4), each followed
    /// by a wait; the later steps are skipped once the child is gone. Then the orphans are swept (always,
    /// once, see `finish_with`). With `total`, the whole stop (the wait for another stop, the steps, the
    /// sweep) ends within it: no step waits longer than what is left, and the waits reserved for the kill
    /// and the sweep are not given to the polite steps. Without it the worst case is the one in the module doc.
    pub fn stop(&self, t: StopTimings, total: Option<Duration>) -> StopReport {
        let t0 = self.clock.now();
        let reserve = t.kill + t.sweep;
        // the wait for another stop must leave room for the kill and the sweep
        let Some(_gate) = self.take_turn(total.map(|tot| t0 + tot.saturating_sub(reserve))) else {
            // gave up: a stop is in flight (so there was a child); whether it is gone is what the slot says
            return StopReport {
                was_running: true,
                phases: vec![],
                exited: !self.is_running(),
                sweep: None,
            };
        };
        let run = self.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let Some(run) = run else {
            return StopReport {
                was_running: false,
                phases: vec![],
                exited: true,
                sweep: None,
            };
        };
        let left = |used_from: Duration| -> Option<Duration> {
            total.map(|tot| tot.saturating_sub(self.clock.now().saturating_sub(used_from)))
        };
        let limit = |want: Duration| -> Duration {
            match left(t0) {
                None => want,
                Some(l) => want.min(l.saturating_sub(reserve)),
            }
        };
        let mut phases = Vec::new();
        let mut exited = run.ctl.try_wait().is_some();
        let mut sweep = None;

        if !exited {
            phases.push(StopPhase::Shutdown);
            // A writer stuck on a full pipe holds the lock: then there is nobody to read the request.
            if let Ok(mut g) = run.stdin.try_lock() {
                if let Some(w) = g.as_mut() {
                    let _ = w
                        .write_all(format!("{SHUTDOWN_LINE}\n").as_bytes())
                        .and_then(|_| w.flush());
                }
            }
            exited = self.wait_exit(&run, limit(t.shutdown));
        }
        if !exited {
            phases.push(StopPhase::CloseStdin);
            if let Ok(mut g) = run.stdin.try_lock() {
                *g = None; // drops the pipe: the child reads the end of its input
            }
            exited = self.wait_exit(&run, limit(t.close_stdin));
        }
        if !exited {
            phases.push(StopPhase::Term);
            run.ctl.term();
            exited = self.wait_exit(&run, limit(t.term));
        }
        if !exited {
            phases.push(StopPhase::Kill);
            run.ctl.kill();
            let wait = left(t0).map_or(t.kill, |l| t.kill.min(l));
            exited = self.wait_exit(&run, wait);
        }
        let grace = left(t0).map_or(t.sweep, |l| t.sweep.min(l));
        if exited {
            // at exit nobody reads the last output: no drain; and whoever else is finishing is waited for
            // only until the budget is gone
            let drain = if total.is_some() {
                Duration::ZERO
            } else {
                self.drain
            };
            let give_up = total.map(|tot| t0 + tot);
            sweep = Some(if self.finish_with(&run, drain, grace, give_up) {
                run.sweep
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                    .unwrap_or(SweepReport::NotFinished)
            } else {
                SweepReport::NotFinished
            });
        } else if phases.last().is_some_and(|p| matches!(p, StopPhase::Kill)) {
            // SIGKILL did not end it (it cannot be waited for): what it left is still looked for
            sweep = Some(self.sweeper.sweep(&run.mark, grace));
        }
        StopReport {
            was_running: true,
            phases,
            exited,
            sweep,
        }
    }

    /// The stop for the end of the app: the same order, at most 12 seconds.
    pub fn stop_for_exit(&self) -> StopReport {
        self.stop(StopTimings::for_exit(), Some(EXIT_STOP_BUDGET))
    }

    /// The most recent standard error bytes kept (test only: nothing outside reads them).
    #[cfg(test)]
    fn stderr_tail_for_test(&self) -> Vec<u8> {
        let run = self.state.lock().unwrap().clone();
        run.map(|r| r.stderr_tail.lock().unwrap().clone())
            .unwrap_or_default()
    }
}

fn read_stdout(run: &Running, mut out: Box<dyn Read + Send>) {
    let mut framer = LineFramer::new(MAX_LINE_BYTES_OUT);
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        match out.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                for ev in framer.push(&buf[..n]) {
                    run.emit(match ev {
                        FrameEvent::Line(s) => HostEvent::Line(s),
                        FrameEvent::Invalid(_) => HostEvent::Invalid,
                        FrameEvent::Overflow => HostEvent::Overflow,
                    });
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    let (m, cv) = &run.stdout_done;
    *m.lock().unwrap_or_else(|e| e.into_inner()) = true;
    cv.notify_all();
}

fn read_stderr(run: &Running, mut err: Box<dyn Read + Send>) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        match err.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                run.stderr_total.fetch_add(n as u64, Ordering::SeqCst);
                {
                    let mut tail = run.stderr_tail.lock().unwrap_or_else(|e| e.into_inner());
                    tail.extend_from_slice(&buf[..n]);
                    if tail.len() > STDERR_KEEP_BYTES {
                        let cut = tail.len() - STDERR_KEEP_BYTES;
                        tail.drain(..cut);
                    }
                }
                run.emit(HostEvent::Stderr { bytes: n });
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

// ------------------------------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver, Sender};

    const MARK: &str = "0123456789abcdef0123456789abcdef";
    /// A safety net only: a test that waits longer than this has failed (nothing depends on it passing).
    const NET: Duration = Duration::from_secs(60);

    // ---------------------------------------------------------------- fakes

    #[derive(Default)]
    struct FakeClock(Mutex<Duration>);
    impl Clock for FakeClock {
        fn now(&self) -> Duration {
            *self.0.lock().unwrap()
        }
        fn sleep(&self, d: Duration) {
            *self.0.lock().unwrap() += d;
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Act {
        Line(String),
        StdinClosed,
        Term,
        Kill,
    }

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    enum ExitOn {
        Never,    // ignores everything, even SIGKILL
        Shutdown, // the shutdown request line
        StdinEof,
        Term,
        Kill, // ignores everything but SIGKILL
    }

    struct FakeState {
        exited: Option<ExitInfo>,
        log: Vec<(Duration, Act)>,
    }

    struct FakeCtl {
        st: Arc<(Mutex<FakeState>, Condvar)>,
        clock: Arc<FakeClock>,
        exit_on: ExitOn,
    }

    impl FakeCtl {
        fn exit(&self, info: ExitInfo) {
            let (m, cv) = &*self.st;
            let mut s = m.lock().unwrap();
            if s.exited.is_none() {
                s.exited = Some(info);
            }
            cv.notify_all();
        }
        fn record(&self, a: Act) {
            self.st.0.lock().unwrap().log.push((self.clock.now(), a));
        }
    }

    impl ChildCtl for FakeCtl {
        fn pid(&self) -> Option<u32> {
            Some(4242)
        }
        fn try_wait(&self) -> Option<ExitInfo> {
            self.st.0.lock().unwrap().exited
        }
        fn wait(&self) -> ExitInfo {
            let (m, cv) = &*self.st;
            let mut s = m.lock().unwrap();
            while s.exited.is_none() {
                s = cv.wait(s).unwrap();
            }
            s.exited.unwrap()
        }
        fn term(&self) {
            self.record(Act::Term);
            if self.exit_on == ExitOn::Term {
                self.exit(ExitInfo {
                    code: None,
                    signal: Some(15),
                });
            }
        }
        fn kill(&self) {
            self.record(Act::Kill);
            if matches!(self.exit_on, ExitOn::Term | ExitOn::Kill) {
                self.exit(ExitInfo {
                    code: None,
                    signal: Some(9),
                });
            }
        }
    }

    struct FakeStdin {
        ctl: Arc<FakeCtl>,
        /// When set, the first write signals here and then blocks until the child is gone (a full pipe).
        block: Option<Sender<()>>,
    }
    impl Write for FakeStdin {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            if let Some(tx) = self.block.take() {
                let _ = tx.send(());
                self.ctl.wait();
                return Err(std::io::ErrorKind::BrokenPipe.into());
            }
            let text = String::from_utf8_lossy(b)
                .trim_end_matches('\n')
                .to_string();
            self.ctl.record(Act::Line(text));
            if self.ctl.exit_on == ExitOn::Shutdown && b.windows(10).any(|w| w == b"\"shutdown\"") {
                self.ctl.exit(ExitInfo {
                    code: Some(0),
                    signal: None,
                });
            }
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    impl Drop for FakeStdin {
        fn drop(&mut self) {
            self.ctl.record(Act::StdinClosed);
            if self.ctl.exit_on == ExitOn::StdinEof {
                self.ctl.exit(ExitInfo {
                    code: Some(0),
                    signal: None,
                });
            }
        }
    }

    /// A reader fed from the test. At the end of the stream it announces itself on `eof`: the same
    /// thread has handled every chunk before it, so a test can tell that all of them are done.
    struct ChanReader {
        rx: Receiver<Vec<u8>>,
        rest: Vec<u8>,
        eof: Sender<()>,
    }
    impl Read for ChanReader {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            if self.rest.is_empty() {
                match self.rx.recv() {
                    Ok(v) => self.rest = v,
                    Err(_) => {
                        let _ = self.eof.send(());
                        return Ok(0);
                    }
                }
            }
            let n = self.rest.len().min(out.len());
            out[..n].copy_from_slice(&self.rest[..n]);
            self.rest.drain(..n);
            Ok(n)
        }
    }

    struct Handle {
        ctl: Arc<FakeCtl>,
        out: Option<Sender<Vec<u8>>>,
        err: Option<Sender<Vec<u8>>>,
        out_eof: Receiver<()>,
        block_entered: Receiver<()>,
    }
    impl Handle {
        fn log(&self) -> Vec<(Duration, Act)> {
            self.ctl.st.0.lock().unwrap().log.clone()
        }
        fn acts(&self) -> Vec<Act> {
            self.log().into_iter().map(|(_, a)| a).collect()
        }
        fn out(&self, b: &[u8]) {
            self.out.as_ref().unwrap().send(b.to_vec()).unwrap();
        }
        fn close_out(&mut self) {
            self.out = None;
        }
        /// Ends the stream and returns once the reader handled everything sent before.
        fn finish_out(&mut self) {
            self.out = None;
            self.out_eof.recv_timeout(NET).unwrap();
        }
    }

    struct Config {
        exit_on: ExitOn,
        block_first_write: bool,
    }

    struct FakeSpawner {
        clock: Arc<FakeClock>,
        next: Mutex<Vec<Config>>,
        handles: Mutex<Vec<Handle>>,
        spawns: Mutex<Vec<ChildSpec>>,
        fail: Mutex<bool>,
    }
    impl FakeSpawner {
        fn new(clock: Arc<FakeClock>) -> Arc<Self> {
            Arc::new(FakeSpawner {
                clock,
                next: Mutex::new(vec![]),
                handles: Mutex::new(vec![]),
                spawns: Mutex::new(vec![]),
                fail: Mutex::new(false),
            })
        }
        fn queue(&self, exit_on: ExitOn) {
            self.next.lock().unwrap().push(Config {
                exit_on,
                block_first_write: false,
            });
        }
        fn take(&self) -> Handle {
            self.handles.lock().unwrap().remove(0)
        }
    }
    struct FakeIo {
        stdin: Option<Box<dyn Write + Send>>,
        stdout: Option<Box<dyn Read + Send>>,
        stderr: Option<Box<dyn Read + Send>>,
        ctl: Arc<FakeCtl>,
    }
    impl ChildIo for FakeIo {
        fn take_stdin(&mut self) -> Option<Box<dyn Write + Send>> {
            self.stdin.take()
        }
        fn take_stdout(&mut self) -> Option<Box<dyn Read + Send>> {
            self.stdout.take()
        }
        fn take_stderr(&mut self) -> Option<Box<dyn Read + Send>> {
            self.stderr.take()
        }
        fn ctl(&self) -> Arc<dyn ChildCtl> {
            self.ctl.clone()
        }
    }
    impl Spawner for FakeSpawner {
        fn spawn(&self, spec: &ChildSpec) -> std::io::Result<Box<dyn ChildIo>> {
            self.spawns.lock().unwrap().push(spec.clone());
            if *self.fail.lock().unwrap() {
                return Err(std::io::ErrorKind::NotFound.into());
            }
            let cfg = {
                let mut q = self.next.lock().unwrap();
                if q.is_empty() {
                    Config {
                        exit_on: ExitOn::Never,
                        block_first_write: false,
                    }
                } else {
                    q.remove(0)
                }
            };
            let ctl = Arc::new(FakeCtl {
                st: Arc::new((
                    Mutex::new(FakeState {
                        exited: None,
                        log: vec![],
                    }),
                    Condvar::new(),
                )),
                clock: self.clock.clone(),
                exit_on: cfg.exit_on,
            });
            let (otx, orx) = channel();
            let (etx, erx) = channel();
            let (oeof_tx, oeof_rx) = channel();
            let (eeof_tx, _eeof_rx) = channel();
            let (btx, brx) = channel();
            self.handles.lock().unwrap().push(Handle {
                ctl: ctl.clone(),
                out: Some(otx),
                err: Some(etx),
                out_eof: oeof_rx,
                block_entered: brx,
            });
            Ok(Box::new(FakeIo {
                stdin: Some(Box::new(FakeStdin {
                    ctl: ctl.clone(),
                    block: cfg.block_first_write.then_some(btx),
                })),
                stdout: Some(Box::new(ChanReader {
                    rx: orx,
                    rest: vec![],
                    eof: oeof_tx,
                })),
                stderr: Some(Box::new(ChanReader {
                    rx: erx,
                    rest: vec![],
                    eof: eeof_tx,
                })),
                ctl,
            }))
        }
    }

    /// Records every sweep (mark, grace). It can spend the grace on the fake clock (as the real one would
    /// wait it out), and can be held until released (a sweep that takes its time).
    struct FakeSweeper {
        calls: Mutex<Vec<(String, Duration)>>,
        notify: Mutex<Sender<()>>,
        clock: Arc<FakeClock>,
        spend: std::sync::atomic::AtomicBool,
        hold: Mutex<Option<Receiver<()>>>,
        entered: Mutex<Option<Sender<()>>>,
    }
    impl Sweeper for FakeSweeper {
        fn sweep(&self, mark: &str, grace: Duration) -> SweepReport {
            self.calls.lock().unwrap().push((mark.to_string(), grace));
            if let Some(tx) = self.entered.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let hold = self.hold.lock().unwrap().take();
            if let Some(rx) = hold {
                let _ = rx.recv_timeout(NET);
            }
            if self.spend.load(Ordering::SeqCst) {
                self.clock.sleep(grace);
            }
            let _ = self.notify.lock().unwrap().send(());
            SweepReport::Done {
                signalled: vec![7],
                failed: vec![],
                skipped: vec![],
                remaining: vec![],
            }
        }
    }

    struct Rig {
        host: Arc<AppServerHost>,
        spawner: Arc<FakeSpawner>,
        clock: Arc<FakeClock>,
        sweeper: Arc<FakeSweeper>,
        swept_rx: Receiver<()>,
        rx: Receiver<HostEvent>,
        sink: EventSink,
    }
    impl Rig {
        fn new() -> Rig {
            let clock = Arc::new(FakeClock::default());
            let spawner = FakeSpawner::new(clock.clone());
            let (stx, swept_rx) = channel();
            let sweeper = Arc::new(FakeSweeper {
                calls: Mutex::new(vec![]),
                notify: Mutex::new(stx),
                clock: clock.clone(),
                spend: std::sync::atomic::AtomicBool::new(false),
                hold: Mutex::new(None),
                entered: Mutex::new(None),
            });
            let host = Arc::new(
                AppServerHost::new(spawner.clone(), clock.clone(), sweeper.clone())
                    .with_drain(Duration::from_millis(200)),
            );
            let (tx, rx) = channel();
            let tx = Mutex::new(tx);
            let sink: EventSink = Arc::new(move |e| {
                let _ = tx.lock().unwrap().send(e);
            });
            Rig {
                host,
                spawner,
                clock,
                sweeper,
                swept_rx,
                rx,
                sink,
            }
        }
        fn start(&self) -> Result<(), StartError> {
            self.host.start(spec(), self.sink.clone())
        }
        fn next(&self) -> HostEvent {
            self.rx.recv_timeout(NET).expect("an event")
        }
        fn swept(&self) -> Vec<String> {
            self.sweeper
                .calls
                .lock()
                .unwrap()
                .iter()
                .map(|(m, _)| m.clone())
                .collect()
        }
        fn graces(&self) -> Vec<Duration> {
            self.sweeper
                .calls
                .lock()
                .unwrap()
                .iter()
                .map(|(_, g)| *g)
                .collect()
        }
        /// Returns once a sweep has finished (events, not time).
        fn until_swept(&self) {
            self.swept_rx.recv_timeout(NET).expect("a sweep");
        }
    }

    fn spec() -> ChildSpec {
        ChildSpec::for_app_server(
            Path::new("/usr/bin/node"),
            Path::new("/app/frapto.mjs"),
            77,
            vec![("PATH".to_string(), "/bin".to_string())].into_iter(),
            MARK,
        )
        .unwrap()
    }

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    // ---------------------------------------------------------------- (a) start once

    #[test]
    fn start_is_once_then_already_running_and_spawns_only_once() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        assert_eq!(r.start(), Ok(()));
        assert_eq!(r.start(), Err(StartError::AlreadyRunning));
        assert_eq!(r.start(), Err(StartError::AlreadyRunning));
        assert_eq!(r.spawner.spawns.lock().unwrap().len(), 1);
        assert_eq!(StartError::AlreadyRunning.code(), "already_running");
        r.spawner.take().ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
    }

    #[test]
    fn a_new_start_is_possible_after_the_child_ended() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let h = r.spawner.take();
        h.ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
        assert_eq!(r.start(), Ok(()));
        assert_eq!(r.spawner.spawns.lock().unwrap().len(), 2);
        r.spawner.take().ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
    }

    #[test]
    fn a_spawn_failure_is_a_fixed_code_and_leaves_no_child() {
        let r = Rig::new();
        *r.spawner.fail.lock().unwrap() = true;
        assert_eq!(r.start(), Err(StartError::SpawnFailed));
        assert!(!r.host.is_running());
        *r.spawner.fail.lock().unwrap() = false;
        r.spawner.queue(ExitOn::Never);
        assert_eq!(r.start(), Ok(()));
        r.spawner.take().ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
    }

    #[test]
    fn a_spec_without_exactly_one_valid_mark_is_not_started() {
        let r = Rig::new();
        let mut s = spec();
        s.env.retain(|(k, _)| k != CHILD_MARK_VAR);
        assert_eq!(
            r.host.start(s.clone(), r.sink.clone()),
            Err(StartError::Invalid)
        );
        s.env.push((CHILD_MARK_VAR.into(), "abc".into()));
        assert_eq!(
            r.host.start(s.clone(), r.sink.clone()),
            Err(StartError::Invalid)
        );
        s.env.pop();
        s.env.push((CHILD_MARK_VAR.into(), MARK.into()));
        s.env.push((CHILD_MARK_VAR.into(), MARK.into()));
        assert_eq!(r.host.start(s, r.sink.clone()), Err(StartError::Invalid));
        assert!(r.spawner.spawns.lock().unwrap().is_empty());
    }

    // ---------------------------------------------------------------- (b) lines

    #[test]
    fn stdout_lines_arrive_in_order_through_the_framing_and_close_comes_last() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let mut h = r.spawner.take();
        h.out(b"{\"a\":1}\r\n{\"b\":");
        h.out(b"2}\n\xff\xfe\n");
        h.out(b"{\"c\":3}\n");
        h.close_out();
        assert_eq!(r.next(), HostEvent::Line("{\"a\":1}".into()));
        assert_eq!(r.next(), HostEvent::Line("{\"b\":2}".into()));
        assert_eq!(r.next(), HostEvent::Invalid);
        assert_eq!(r.next(), HostEvent::Line("{\"c\":3}".into()));
        h.ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
    }

    #[test]
    fn an_oversized_line_is_reported_once_and_the_connection_lives_on() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let h = r.spawner.take();
        h.out(b"{\"ok\":1}\n");
        let big = vec![b'x'; MAX_LINE_BYTES_OUT + 10];
        h.out(&big);
        h.out(b"\n{\"after\":2}\n");
        assert_eq!(r.next(), HostEvent::Line("{\"ok\":1}".into()));
        assert_eq!(r.next(), HostEvent::Overflow);
        assert_eq!(r.next(), HostEvent::Line("{\"after\":2}".into()));
        // still writable, still running
        assert_eq!(r.host.write_line("{\"jsonrpc\":\"2.0\"}"), Ok(()));
        assert!(r.host.is_running());
        h.ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
    }

    #[test]
    fn a_line_of_exactly_the_cap_passes_and_one_more_overflows() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let h = r.spawner.take();
        let mut ok = vec![b'a'; MAX_LINE_BYTES_OUT];
        ok.push(b'\n');
        h.out(&ok);
        let mut over = vec![b'a'; MAX_LINE_BYTES_OUT + 1];
        over.push(b'\n');
        h.out(&over);
        match r.next() {
            HostEvent::Line(s) => assert_eq!(s.len(), MAX_LINE_BYTES_OUT),
            e => panic!("{e:?}"),
        }
        assert_eq!(r.next(), HostEvent::Overflow);
        h.ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
    }

    // ---------------------------------------------------------------- (c) exit

    #[test]
    fn exit_code_and_signal_end_in_close() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        r.spawner.take().ctl.exit(ExitInfo {
            code: Some(3),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(3) });
        r.start().unwrap();
        r.spawner.take().ctl.exit(ExitInfo {
            code: None,
            signal: Some(9),
        });
        assert_eq!(r.next(), HostEvent::Close { code: None });
        assert!(!r.host.is_running());
    }

    #[test]
    fn nothing_is_emitted_after_close_even_if_a_grandchild_keeps_the_pipe() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let mut h = r.spawner.take();
        h.out(b"{\"a\":1}\n");
        assert_eq!(r.next(), HostEvent::Line("{\"a\":1}".into()));
        // the child ends but the pipe stays open (the drain time runs out)
        let t0 = Instant::now();
        h.ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
        // `close` waited for the output that might still come, for the whole drain time (a lower
        // bound only: waiting can take longer but never less)
        assert!(
            t0.elapsed() >= Duration::from_millis(200),
            "{:?}",
            t0.elapsed()
        );
        h.out(b"{\"late\":1}\n");
        h.finish_out(); // the reader handled the late chunk (and saw the end)
        assert!(r.rx.try_recv().is_err(), "an event after close");
    }

    // ---------------------------------------------------------------- (d) stop order

    #[test]
    fn stop_runs_shutdown_close_term_kill_in_this_order_at_these_times() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let h = r.spawner.take();
        let rep = r.host.stop(StopTimings::default(), None);
        assert_eq!(
            rep.phases,
            vec![
                StopPhase::Shutdown,
                StopPhase::CloseStdin,
                StopPhase::Term,
                StopPhase::Kill
            ]
        );
        assert!(rep.was_running);
        assert!(!rep.exited); // the fake child ignores even SIGKILL
        let log = h.log();
        assert_eq!(
            log,
            vec![
                (secs(0), Act::Line(SHUTDOWN_LINE.to_string())),
                (secs(5), Act::StdinClosed),
                (secs(10), Act::Term),
                (secs(15), Act::Kill),
            ]
        );
        assert_eq!(r.clock.now(), secs(18)); // the last wait (3 s) ran out
        assert_eq!(r.swept(), vec![MARK.to_string()]);
        assert!(rep.sweep.is_some());
        h.ctl.exit(ExitInfo {
            code: None,
            signal: Some(9),
        });
        assert_eq!(r.next(), HostEvent::Close { code: None });
    }

    #[test]
    fn a_child_that_ends_at_shutdown_gets_nothing_more() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Shutdown);
        r.start().unwrap();
        let h = r.spawner.take();
        let rep = r.host.stop(StopTimings::default(), None);
        assert_eq!(rep.phases, vec![StopPhase::Shutdown]);
        assert!(rep.exited);
        // (the pipe is dropped once the child is gone: that is clean-up, not a stop step)
        assert_eq!(h.acts()[0], Act::Line(SHUTDOWN_LINE.to_string()));
        assert!(!h.acts().contains(&Act::Term) && !h.acts().contains(&Act::Kill));
        // the orphans are looked for after a clean end too, exactly once
        assert_eq!(r.swept(), vec![MARK.to_string()]);
        assert!(matches!(rep.sweep, Some(SweepReport::Done { .. })));
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
        assert!(!r.host.is_running()); // free for a new start as soon as stop returned
    }

    #[test]
    fn a_child_that_ends_at_stdin_close_gets_no_signal() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::StdinEof);
        r.start().unwrap();
        let h = r.spawner.take();
        let rep = r.host.stop(StopTimings::default(), None);
        assert_eq!(rep.phases, vec![StopPhase::Shutdown, StopPhase::CloseStdin]);
        assert_eq!(
            h.acts(),
            vec![Act::Line(SHUTDOWN_LINE.to_string()), Act::StdinClosed]
        );
        assert_eq!(r.clock.now(), secs(5));
        assert_eq!(r.swept(), vec![MARK.to_string()]);
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
    }

    #[test]
    fn a_child_that_ends_at_sigterm_is_not_killed_and_nothing_is_swept() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Term);
        r.start().unwrap();
        let h = r.spawner.take();
        let rep = r.host.stop(StopTimings::default(), None);
        assert_eq!(
            rep.phases,
            vec![StopPhase::Shutdown, StopPhase::CloseStdin, StopPhase::Term]
        );
        assert!(h.acts().contains(&Act::Term));
        assert!(!h.acts().contains(&Act::Kill));
        assert_eq!(r.swept(), vec![MARK.to_string()]);
        assert_eq!(r.next(), HostEvent::Close { code: None });
    }

    #[test]
    fn sigkill_reaches_a_child_that_ignores_term_and_the_sweep_runs_after_it() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Kill);
        r.start().unwrap();
        let h = r.spawner.take();
        let rep = r.host.stop(StopTimings::default(), None);
        assert_eq!(rep.phases.last(), Some(&StopPhase::Kill));
        assert!(rep.exited);
        assert_eq!(h.acts().iter().filter(|a| **a == Act::Kill).count(), 1);
        assert_eq!(r.swept(), vec![MARK.to_string()]);
        assert_eq!(
            rep.sweep,
            Some(SweepReport::Done {
                signalled: vec![7],
                failed: vec![],
                skipped: vec![],
                remaining: vec![],
            })
        );
        assert_eq!(r.next(), HostEvent::Close { code: None });
    }

    #[test]
    fn stop_without_a_child_does_nothing() {
        let r = Rig::new();
        let rep = r.host.stop(StopTimings::default(), None);
        assert!(!rep.was_running);
        assert!(rep.phases.is_empty());
        assert!(r.swept().is_empty());
    }

    #[test]
    fn a_writer_stuck_on_a_full_pipe_does_not_hold_the_stop_back() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Term);
        r.spawner.next.lock().unwrap()[0].block_first_write = true;
        r.start().unwrap();
        let h = r.spawner.take();
        let host = r.host.clone();
        let writer = std::thread::spawn(move || host.write_line("{\"jsonrpc\":\"2.0\"}"));
        h.block_entered.recv_timeout(NET).unwrap(); // the writer is inside the blocked write
        let rep = r.host.stop(StopTimings::default(), None);
        // no shutdown line and no close were possible, SIGTERM ended it
        assert_eq!(
            rep.phases,
            vec![StopPhase::Shutdown, StopPhase::CloseStdin, StopPhase::Term]
        );
        assert_eq!(h.acts()[0], Act::Term); // no shutdown line, no close before it
        assert_eq!(writer.join().unwrap(), Err(WriteError::Io));
        assert_eq!(r.next(), HostEvent::Close { code: None });
    }

    // ---------------------------------------------------------------- (e) exit budget

    #[test]
    fn the_stop_at_app_exit_gives_up_inside_twelve_seconds() {
        let r = Rig::new();
        r.sweeper.spend.store(true, Ordering::SeqCst);
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let h = r.spawner.take();
        let rep = r.host.stop_for_exit();
        assert_eq!(
            rep.phases,
            vec![
                StopPhase::Shutdown,
                StopPhase::CloseStdin,
                StopPhase::Term,
                StopPhase::Kill
            ]
        );
        assert!(r.clock.now() <= EXIT_STOP_BUDGET, "{:?}", r.clock.now());
        let log = h.log();
        assert_eq!(log[2], (secs(7), Act::Term));
        assert_eq!(log[3], (secs(9), Act::Kill));
        // kill wait 1 s, sweep grace 1 s (spent on the fake clock): 11 s, inside the 12
        assert_eq!(r.clock.now(), secs(11));
        assert_eq!(r.swept().len(), 1);
        assert_eq!(r.graces(), vec![secs(1)]);
    }

    #[test]
    fn a_small_total_never_skips_the_kill_and_never_overruns() {
        for total in [0u64, 1, 3, 7, 11, 12, 30] {
            let r = Rig::new();
            r.sweeper.spend.store(true, Ordering::SeqCst);
            r.spawner.queue(ExitOn::Never);
            r.start().unwrap();
            let _h = r.spawner.take();
            let rep = r.host.stop(StopTimings::for_exit(), Some(secs(total)));
            assert_eq!(rep.phases.last(), Some(&StopPhase::Kill), "total {total}");
            assert!(
                r.clock.now() <= secs(total),
                "total {total}: {:?}",
                r.clock.now()
            );
        }
    }

    // ---------------------------------------------------------------- the end of the child, the sweep, the time

    #[test]
    fn a_child_that_ends_on_its_own_is_swept_after_close_once() {
        for info in [
            ExitInfo {
                code: Some(1),
                signal: None,
            },
            ExitInfo {
                code: None,
                signal: Some(11),
            },
            ExitInfo {
                code: Some(0),
                signal: None,
            },
        ] {
            let r = Rig::new();
            r.spawner.queue(ExitOn::Never);
            r.start().unwrap();
            let h = r.spawner.take();
            h.ctl.exit(info);
            assert_eq!(r.next(), HostEvent::Close { code: info.code });
            r.until_swept();
            assert_eq!(r.swept(), vec![MARK.to_string()]);
            assert_eq!(r.graces(), vec![SWEEP_GRACE]);
            // a stop afterwards finds no child and does not sweep again
            let rep = r.host.stop(StopTimings::default(), None);
            assert!(!rep.was_running);
            assert_eq!(r.swept().len(), 1);
        }
    }

    #[test]
    fn a_stop_and_the_end_of_the_child_sweep_once_between_them() {
        for _ in 0..20 {
            let r = Rig::new();
            r.spawner.queue(ExitOn::Term);
            r.start().unwrap();
            let _h = r.spawner.take();
            let rep = r.host.stop(StopTimings::default(), None);
            assert!(rep.exited);
            assert!(matches!(rep.sweep, Some(SweepReport::Done { .. })));
            assert_eq!(r.swept().len(), 1);
        }
    }

    #[test]
    fn the_ordinary_stop_has_a_known_worst_case() {
        let r = Rig::new();
        r.sweeper.spend.store(true, Ordering::SeqCst);
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let _h = r.spawner.take();
        r.host.stop(StopTimings::default(), None);
        // 5 + 5 + 5 + 3 s of steps and 1.5 s of sweep grace (the last 2 s, for the last output, are real time)
        assert_eq!(r.clock.now(), secs(18) + SWEEP_GRACE);
        assert_eq!(ORDINARY_STOP_WORST_CASE, r.clock.now() + DRAIN);
    }

    #[test]
    fn the_exit_stop_does_not_wait_behind_a_stop_that_is_still_running() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Kill);
        r.start().unwrap();
        let _h = r.spawner.take();
        let (release, held) = channel();
        let (entered_tx, entered) = channel();
        *r.sweeper.hold.lock().unwrap() = Some(held);
        *r.sweeper.entered.lock().unwrap() = Some(entered_tx);
        let host = r.host.clone();
        let first = std::thread::spawn(move || host.stop(StopTimings::default(), None));
        // the first stop has the turn and is inside its sweep
        entered.recv_timeout(NET).unwrap();
        let before = r.clock.now();
        let (tx, rx) = channel();
        let host = r.host.clone();
        std::thread::spawn(move || {
            let _ = tx.send(host.stop_for_exit());
        });
        // (a real-time safety net only: without the bound this never answers)
        let rep = rx
            .recv_timeout(Duration::from_secs(30))
            .expect("the exit stop must not wait for the other stop");
        // it gave up: no step, no sweep of its own (the child is already gone, the other stop is sweeping)
        assert!(rep.phases.is_empty() && rep.sweep.is_none());
        assert!(rep.was_running && rep.exited);
        let spent = r.clock.now() - before;
        assert!(spent <= EXIT_STOP_BUDGET, "{spent:?}");
        assert!(
            spent >= secs(9),
            "it did wait for its turn first: {spent:?}"
        );
        release.send(()).unwrap();
        let done = first.join().unwrap();
        assert!(done.exited);
        assert_eq!(r.swept().len(), 1);
    }

    #[test]
    fn the_exit_stop_does_not_wait_for_the_last_output_of_a_child_a_grandchild_keeps_open() {
        // The child's own waiter thread and the stop race for the end of the bookkeeping; the drain is
        // what either of them would sit in. Several rounds, so that the stop wins some of them.
        for _ in 0..8 {
            let r = Rig::new();
            // a drain of 5 s (the fake stdout is never closed): the ordinary stop would sit in it
            let host = Arc::new(
                AppServerHost::new(r.spawner.clone(), r.clock.clone(), r.sweeper.clone())
                    .with_drain(Duration::from_secs(5)),
            );
            r.spawner.queue(ExitOn::Shutdown);
            host.start(spec(), r.sink.clone()).unwrap();
            let _h = r.spawner.take();
            let (tx, rx) = channel();
            let host2 = host.clone();
            std::thread::spawn(move || {
                let _ = tx.send(host2.stop_for_exit());
            });
            // (a safety net in real time: a stop that sat in the drain answers after 5 s)
            let rep = rx
                .recv_timeout(Duration::from_secs(3))
                .expect("the exit stop must not sit in the drain");
            assert!(rep.exited);
        }
    }

    #[test]
    fn the_waits_of_the_kill_and_the_sweep_are_kept_back_from_the_polite_steps() {
        let r = Rig::new();
        r.sweeper.spend.store(true, Ordering::SeqCst);
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let h = r.spawner.take();
        r.host.stop(StopTimings::for_exit(), Some(secs(5)));
        // 5 s: the polite steps get 3 (shutdown), the kill 1 s, the sweep its full 1 s
        assert_eq!(h.log()[1], (secs(3), Act::StdinClosed));
        assert_eq!(h.log().last().unwrap().1, Act::Kill);
        assert_eq!(r.graces(), vec![secs(1)]);
        assert_eq!(r.clock.now(), secs(5));
    }

    #[test]
    fn a_sweep_that_takes_the_rest_of_the_budget_is_cut_to_what_is_left() {
        let r = Rig::new();
        r.sweeper.spend.store(true, Ordering::SeqCst);
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let _h = r.spawner.take();
        // 3 s in all: shutdown 0 (reserve 2 s leaves 1 s: limited), kill 1, sweep 1
        let rep = r.host.stop(StopTimings::for_exit(), Some(secs(3)));
        assert!(r.clock.now() <= secs(3), "{:?}", r.clock.now());
        assert!(rep.sweep.is_some());
        assert!(r.graces().iter().all(|g| *g <= secs(1)));
    }

    // ---------------------------------------------------------------- (f) stderr

    #[test]
    fn stderr_is_kept_to_64_kib_and_only_its_size_goes_out() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let mut h = r.spawner.take();
        let secret = b"SECRET-TOKEN-abc123";
        let mut data = vec![b'.'; 200 * 1024];
        data.extend_from_slice(secret);
        let total = data.len();
        h.err.as_ref().unwrap().send(data).unwrap();
        h.err = None; // end of stderr
        let mut seen = 0usize;
        while seen < total {
            match r.next() {
                HostEvent::Stderr { bytes } => seen += bytes,
                e => panic!("{e:?}"),
            }
        }
        assert_eq!(seen, total);
        let tail = r.host.stderr_tail_for_test();
        assert_eq!(tail.len(), STDERR_KEEP_BYTES);
        assert!(tail.ends_with(secret)); // it is the END that is kept
                                         // no event in the whole stream carries text of stderr
        h.ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        loop {
            match r.next() {
                HostEvent::Close { .. } => break,
                HostEvent::Stderr { .. } => {}
                e => panic!("{e:?}"),
            }
        }
    }

    // ---------------------------------------------------------------- (g) in sweep module

    // ---------------------------------------------------------------- (h) environment and argv

    #[test]
    fn the_spec_environment_is_build_env_only_and_no_token_is_in_the_argv() {
        let vars = vec![
            ("PATH", "/bin"),
            ("HOME", "/home/u"),
            ("NODE_OPTIONS", "--require /evil.js"),
            ("LD_PRELOAD", "/evil.so"),
            ("FRAPTO_RELAY_TOKEN", "TOKEN-SECRET-1"),
            ("FRAPTO_RELAY_URL", "http://127.0.0.1:1"),
            ("FRAPTO_CHILD_MARK", "ffffffffffffffffffffffffffffffff"),
            ("HTTPS_PROXY", "http://p:3128"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()));
        let s = ChildSpec::for_app_server(
            Path::new("/opt/node"),
            Path::new("/opt/frapto.mjs"),
            1234,
            vars,
            MARK,
        )
        .unwrap();
        let names: Vec<String> = s
            .env
            .iter()
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["PATH", "HOME", "HTTPS_PROXY", "FRAPTO_CHILD_MARK"]);
        let all = format!("{:?}{:?}", s.env, s.args);
        assert!(!all.contains("TOKEN-SECRET-1"));
        assert!(!all.contains("evil"));
        assert!(!all.contains("ffffffff"));
        let args: Vec<String> = s
            .args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "/opt/frapto.mjs",
                "app-server",
                "--parent-pid",
                "1234",
                "--max-sessions",
                "4"
            ]
        );
        assert_eq!(s.program, OsString::from("/opt/node"));
        // never Desktop's own directory: the CLI's folder
        assert_eq!(s.cwd, Some(PathBuf::from("/opt")));
    }

    #[test]
    fn the_child_never_inherits_desktops_working_directory() {
        let mk = |cli: &str| {
            ChildSpec::for_app_server(Path::new("/n"), Path::new(cli), 1, std::iter::empty(), MARK)
                .unwrap()
        };
        assert_eq!(mk("/a/b/frapto.mjs").cwd, Some(PathBuf::from("/a/b")));
        // a bare file name has no folder to name: a neutral one, still explicit
        assert_eq!(mk("frapto.mjs").cwd, Some(std::env::temp_dir()));
    }

    #[test]
    fn a_bad_mark_is_an_error_not_a_spec() {
        let r = ChildSpec::for_app_server(
            Path::new("n"),
            Path::new("c"),
            1,
            std::iter::empty(),
            "short",
        );
        assert_eq!(r, Err(EnvError::BadMark));
    }

    #[test]
    fn new_marks_are_valid_and_distinct() {
        let a = new_mark();
        let b = new_mark();
        assert!(is_mark(&a) && a.len() == 32);
        assert_ne!(a, b);
    }

    // ---------------------------------------------------------------- writes

    #[test]
    fn write_line_frames_exactly_one_line_and_refuses_what_breaks_framing() {
        let r = Rig::new();
        assert_eq!(r.host.write_line("{}"), Err(WriteError::NotRunning));
        r.spawner.queue(ExitOn::Never);
        r.start().unwrap();
        let h = r.spawner.take();
        assert_eq!(r.host.write_line("{\"a\":1}"), Ok(()));
        assert_eq!(r.host.write_line("a\nb"), Err(WriteError::Invalid));
        assert_eq!(r.host.write_line("a\rb"), Err(WriteError::Invalid));
        assert_eq!(r.host.write_line(""), Err(WriteError::Invalid));
        assert_eq!(
            r.host.write_line(&"x".repeat(MAX_LINE_BYTES_IN + 1)),
            Err(WriteError::TooLarge)
        );
        assert_eq!(r.host.write_line(&"x".repeat(MAX_LINE_BYTES_IN)), Ok(()));
        let acts = h.acts();
        assert_eq!(acts.len(), 2); // only the good ones reached the child
        assert_eq!(acts[0], Act::Line("{\"a\":1}".into()));
        assert_eq!(WriteError::TooLarge.code(), "too_large");
        assert_eq!(WriteError::Invalid.code(), "invalid");
        assert_eq!(WriteError::NotRunning.code(), "not_running");
        h.ctl.exit(ExitInfo {
            code: Some(0),
            signal: None,
        });
        assert_eq!(r.next(), HostEvent::Close { code: Some(0) });
        assert_eq!(r.host.write_line("{}"), Err(WriteError::NotRunning));
    }

    #[test]
    fn writes_after_stdin_was_closed_by_a_stop_are_refused() {
        let r = Rig::new();
        r.spawner.queue(ExitOn::Term);
        r.start().unwrap();
        let _h = r.spawner.take();
        let t = StopTimings {
            shutdown: Duration::ZERO,
            close_stdin: Duration::ZERO,
            term: secs(1),
            kill: secs(1),
            sweep: secs(1),
        };
        let rep = r.host.stop(t, None);
        assert!(rep.exited);
        assert_eq!(r.next(), HostEvent::Close { code: None });
        assert_eq!(r.host.write_line("{}"), Err(WriteError::NotRunning));
    }

    #[test]
    fn the_shutdown_line_the_host_writes_passes_the_write_guard() {
        use super::super::appserver_guard::{check_write, GuardCtx};
        assert_eq!(check_write(SHUTDOWN_LINE, &GuardCtx::default()), Ok(()));
    }
}

// ------------------------------------------------------------------------------------------------
/// Real child processes (Unix): a tiny fake app-server written to a temp folder of its own. Nothing
/// here depends on how long anything takes; the waits are "until this event", with a long safety net.
#[cfg(all(test, unix))]
mod real_tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};

    const NET: Duration = Duration::from_secs(60);

    /// The fake server. `argv[2]` is its mode. It announces itself with one `ready` line that says
    /// which environment it got (names only for the forbidden ones), so the test can check the
    /// allowlist from the inside.
    const SCRIPT: &str = r#"
const { spawn } = require('node:child_process');
const mode = process.argv[2];
const env = process.env;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
out({
  ready: true,
  mode,
  envNames: Object.keys(env).sort(),
  mark: env.FRAPTO_CHILD_MARK || null,
  nodeOptions: 'NODE_OPTIONS' in env,
  relayToken: 'FRAPTO_RELAY_TOKEN' in env,
  relayUrl: 'FRAPTO_RELAY_URL' in env,
  ldPreload: 'LD_PRELOAD' in env,
  argv: process.argv.slice(3),
  cwd: process.cwd(),
});
if (mode === 'ignore-term' || mode === 'orphan') process.on('SIGTERM', () => {});
if (mode === 'kid') {
  // same process group as this process (not detached)
  const kid = spawn('sleep', ['600'], { stdio: 'ignore' });
  kid.unref();
  out({ kid: kid.pid });
}
if (mode === 'orphan-exit') {
  // a command left behind, and then the server goes by itself (no stop from the host)
  const gc = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' });
  gc.unref();
  out({ grandchild: gc.pid });
  setTimeout(() => process.exit(0), 300);
}
if (mode === 'orphan') {
  const gc = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' });
  gc.unref();
  out({ grandchild: gc.pid });
}
// stay alive whatever happens to stdin
const keep = setInterval(() => {}, 1 << 30);
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.includes('"method":"shutdown"') && mode === 'exit-on-shutdown') process.exit(0);
    if (line === 'BIG') {
      process.stdout.write('x'.repeat(5 * 1024 * 1024) + '\n');
      out({ after: 'big' });
    } else if (line === 'STDERR') {
      process.stderr.write('SECRET-STDERR-TEXT'.repeat(1000));
      out({ after: 'stderr' });
    } else if (line === 'EXIT3') {
      process.exit(3);
    } else {
      out({ echo: line });
    }
  }
});
process.stdin.on('end', () => {
  if (mode === 'exit-on-eof') process.exit(0);
});
"#;

    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Dir {
            use std::sync::atomic::AtomicU32;
            static N: AtomicU32 = AtomicU32::new(0);
            loop {
                let nanos = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.subsec_nanos())
                    .unwrap_or(0);
                let p = std::env::temp_dir().join(format!(
                    "frapto-host-{}-{}-{nanos}",
                    std::process::id(),
                    N.fetch_add(1, Ordering::SeqCst)
                ));
                if std::fs::create_dir(&p).is_ok() {
                    std::fs::write(p.join("server.js"), SCRIPT).unwrap();
                    return Dir(p);
                }
            }
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn node() -> Option<PathBuf> {
        std::env::var_os("PATH")?
            .to_str()?
            .split(':')
            .map(|d| Path::new(d).join("node"))
            .find(|p| p.is_file())
    }

    /// Ends whatever still carries the mark when a test ends, so a failed assertion leaves no process.
    struct Cleanup(String);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            for _ in 0..3 {
                let uid = unsafe { libc::getuid() };
                let _ = super::super::appserver_sweep::sweep_with(
                    &self.0,
                    Path::new("/proc"),
                    std::process::id(),
                    uid,
                    &mut |pid| unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) == 0 },
                    &mut || false,
                );
            }
        }
    }

    struct NoSweep;
    impl Sweeper for NoSweep {
        fn sweep(&self, _mark: &str, _grace: Duration) -> SweepReport {
            SweepReport::Done {
                signalled: vec![],
                failed: vec![],
                skipped: vec![],
                remaining: vec![],
            }
        }
    }

    fn carriers(mark: &str) -> Vec<u32> {
        let uid = unsafe { libc::getuid() };
        let mut seen = vec![];
        super::super::appserver_sweep::sweep_with(
            mark,
            Path::new("/proc"),
            std::process::id(),
            uid,
            &mut |pid| {
                seen.push(pid);
                false
            },
            &mut || false,
        );
        seen
    }

    struct Rig {
        host: Arc<AppServerHost>,
        rx: Receiver<HostEvent>,
        mark: String,
        _dir: Dir,
        _cleanup: Cleanup,
        node: PathBuf,
        script: PathBuf,
    }

    impl Rig {
        fn new() -> Option<Rig> {
            let Some(node) = node() else {
                eprintln!("SKIPPED: no node on PATH");
                return None;
            };
            let dir = Dir::new();
            let script = dir.0.join("server.js");
            let mark = new_mark();
            Some(Rig {
                host: Arc::new(AppServerHost::real()),
                rx: channel().1,
                _cleanup: Cleanup(mark.clone()),
                mark,
                _dir: dir,
                node,
                script,
            })
        }
        fn start(&mut self, mode: &str) {
            let vars = vec![
                ("PATH", std::env::var("PATH").unwrap_or_default()),
                ("NODE_OPTIONS", "--max-old-space-size=64".to_string()),
                ("LD_PRELOAD", "/nonexistent.so".to_string()),
                ("FRAPTO_RELAY_TOKEN", "REAL-TOKEN-VALUE".to_string()),
                ("FRAPTO_RELAY_URL", "http://127.0.0.1:9".to_string()),
            ]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v));
            let mut spec = ChildSpec::for_app_server(
                &self.node,
                &self.script,
                std::process::id(),
                vars,
                &self.mark,
            )
            .unwrap();
            // node runs the script with the mode in front of the fixed words
            spec.args = vec![
                self.script.clone().into_os_string(),
                mode.into(),
                "app-server".into(),
            ];
            let (tx, rx) = channel();
            let tx = Mutex::new(tx);
            self.rx = rx;
            self.host
                .start(
                    spec,
                    Arc::new(move |e| {
                        let _ = tx.lock().unwrap().send(e);
                    }),
                )
                .unwrap();
        }
        fn next(&self) -> HostEvent {
            self.rx.recv_timeout(NET).expect("an event")
        }
        fn next_line(&self) -> String {
            loop {
                match self.next() {
                    HostEvent::Line(l) => return l,
                    HostEvent::Stderr { .. } => {}
                    e => panic!("{e:?}"),
                }
            }
        }
        fn until_close(&self) -> Option<i32> {
            loop {
                if let HostEvent::Close { code } = self.next() {
                    return code;
                }
            }
        }
    }

    /// Long waits for children that leave by themselves (they are only a safety net).
    fn patient() -> StopTimings {
        StopTimings {
            shutdown: Duration::from_secs(30),
            close_stdin: Duration::from_secs(30),
            term: Duration::from_secs(30),
            kill: Duration::from_secs(30),
            sweep: Duration::from_secs(5),
        }
    }
    /// Short waits for children that will never leave by themselves: the waits only have to pass.
    fn impatient() -> StopTimings {
        StopTimings {
            shutdown: Duration::from_millis(100),
            close_stdin: Duration::from_millis(100),
            term: Duration::from_millis(100),
            kill: Duration::from_secs(30),
            sweep: Duration::from_secs(5),
        }
    }

    #[test]
    fn a_real_child_gets_only_the_allowed_environment_and_fixed_arguments() {
        let Some(mut r) = Rig::new() else { return };
        r.start("exit-on-shutdown");
        let ready: serde_json::Value = serde_json::from_str(&r.next_line()).unwrap();
        assert_eq!(ready["mark"], serde_json::json!(r.mark));
        // the whole environment, by name: nothing inherited from the test process
        assert_eq!(
            ready["envNames"],
            serde_json::json!(["FRAPTO_CHILD_MARK", "PATH"])
        );
        assert_eq!(ready["nodeOptions"], false);
        assert_eq!(ready["relayToken"], false);
        assert_eq!(ready["relayUrl"], false);
        assert_eq!(ready["ldPreload"], false);
        assert_eq!(ready["argv"], serde_json::json!(["app-server"]));
        // not the directory of this test process: the folder of the script (the CLI's own)
        assert_eq!(
            ready["cwd"],
            serde_json::json!(r._dir.0.canonicalize().unwrap().to_str().unwrap())
        );
        assert_ne!(
            ready["cwd"],
            serde_json::json!(std::env::current_dir().unwrap().to_str().unwrap())
        );
        let rep = r.host.stop(patient(), None);
        assert_eq!(rep.phases, vec![StopPhase::Shutdown]);
        assert!(rep.exited);
        assert_eq!(r.until_close(), Some(0));
        assert!(carriers(&r.mark).is_empty());
    }

    #[test]
    fn lines_flow_both_ways_and_a_huge_line_and_stderr_behave() {
        let Some(mut r) = Rig::new() else { return };
        r.start("exit-on-eof");
        let _ready = r.next_line();
        r.host.write_line("hello").unwrap();
        assert_eq!(r.next_line(), r#"{"echo":"hello"}"#);
        r.host.write_line("BIG").unwrap();
        loop {
            match r.next() {
                HostEvent::Overflow => break,
                HostEvent::Stderr { .. } => {}
                e => panic!("{e:?}"),
            }
        }
        assert_eq!(r.next_line(), r#"{"after":"big"}"#); // the connection lives on
        r.host.write_line("STDERR").unwrap();
        let mut bytes = 0usize;
        let mut after = false;
        while !after || bytes < 18_000 {
            match r.next() {
                HostEvent::Stderr { bytes: b } => bytes += b,
                HostEvent::Line(l) => {
                    assert_eq!(l, r#"{"after":"stderr"}"#);
                    after = true;
                }
                e => panic!("{e:?}"),
            }
        }
        assert_eq!(bytes, 18_000);
        // stdin close is what ends this mode: the shutdown request line is ignored by it
        let rep = r.host.stop(
            StopTimings {
                shutdown: Duration::from_millis(50),
                ..patient()
            },
            None,
        );
        assert_eq!(rep.phases, vec![StopPhase::Shutdown, StopPhase::CloseStdin]);
        assert!(rep.exited);
        // it left nothing behind, and that was looked at once the child was gone
        assert!(
            matches!(rep.sweep, Some(SweepReport::Done { ref signalled, .. }) if signalled.is_empty())
        );
        // every line of the child's stdout up to the end is delivered before close
        let mut echoes = 0;
        loop {
            match r.next() {
                HostEvent::Line(l) => {
                    assert!(l.contains("shutdown"), "{l}");
                    echoes += 1;
                }
                HostEvent::Close { code } => {
                    assert_eq!(code, Some(0));
                    break;
                }
                HostEvent::Stderr { .. } => {}
                e => panic!("{e:?}"),
            }
        }
        assert_eq!(echoes, 1);
        assert!(carriers(&r.mark).is_empty());
    }

    #[test]
    fn the_exit_code_of_a_child_that_dies_on_its_own_is_passed_on() {
        let Some(mut r) = Rig::new() else { return };
        r.start("serve");
        let _ready = r.next_line();
        r.host.write_line("EXIT3").unwrap();
        assert_eq!(r.until_close(), Some(3));
        assert!(!r.host.is_running());
        assert_eq!(r.host.write_line("x"), Err(WriteError::NotRunning));
    }

    #[test]
    fn a_child_that_ignores_everything_but_sigkill_is_killed_and_nothing_survives() {
        let Some(mut r) = Rig::new() else { return };
        r.start("ignore-term");
        let _ready = r.next_line();
        let rep = r.host.stop(impatient(), None);
        assert_eq!(
            rep.phases,
            vec![
                StopPhase::Shutdown,
                StopPhase::CloseStdin,
                StopPhase::Term,
                StopPhase::Kill
            ]
        );
        assert!(rep.exited);
        #[cfg(target_os = "linux")]
        assert!(matches!(rep.sweep, Some(SweepReport::Done { .. })));
        assert_eq!(r.until_close(), None); // ended by a signal
        assert!(carriers(&r.mark).is_empty());
        assert!(!r.host.is_running());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_command_the_killed_server_left_behind_is_found_by_its_mark_and_ended() {
        let Some(mut r) = Rig::new() else { return };
        r.start("orphan");
        let _ready = r.next_line();
        let gc: serde_json::Value = serde_json::from_str(&r.next_line()).unwrap();
        let gc = gc["grandchild"].as_u64().unwrap() as u32;
        assert!(
            carriers(&r.mark).contains(&gc),
            "the grandchild carries the mark"
        );
        let rep = r.host.stop(impatient(), None);
        assert!(rep.exited);
        match rep.sweep {
            Some(SweepReport::Done {
                signalled,
                failed,
                skipped,
                remaining,
            }) => {
                assert!(signalled.contains(&gc), "{signalled:?}");
                assert!(failed.is_empty() && skipped.is_empty());
                // SIGTERM ended the `sleep`: the second look finds nothing (so the report may say "swept")
                assert!(remaining.is_empty(), "{remaining:?}");
            }
            other => panic!("{other:?}"),
        }
        r.until_close();
        // the grandchild got SIGTERM: it is gone, or a zombie that nobody reaped (no environment left)
        let mut waited = 0u32;
        while carriers(&r.mark).contains(&gc) {
            waited += 1;
            assert!(waited < 6000, "the orphan is still alive");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(carriers(&r.mark).is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_command_left_behind_by_a_server_that_went_by_itself_is_found_and_ended() {
        let Some(mut r) = Rig::new() else { return };
        r.start("orphan-exit");
        let _ready = r.next_line();
        let gc: serde_json::Value = serde_json::from_str(&r.next_line()).unwrap();
        let gc = gc["grandchild"].as_u64().unwrap() as u32;
        assert!(carriers(&r.mark).contains(&gc));
        // nobody calls stop: the server exits (code 0) and the host's own waiter does the sweep
        assert_eq!(r.until_close(), Some(0));
        let mut waited = 0u32;
        while carriers(&r.mark).contains(&gc) {
            waited += 1;
            assert!(
                waited < 1500,
                "the orphan of a server that left by itself is still alive"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn sigterm_goes_to_the_child_only_never_to_its_group() {
        let Some(mut r) = Rig::new() else { return };
        // no sweep here: the kid carries the mark and the sweep would end it on purpose; this test is about the
        // stop's own signal
        r.host = Arc::new(AppServerHost::new(
            Arc::new(ProcessSpawner),
            Arc::new(SystemClock::new()),
            Arc::new(NoSweep),
        ));
        r.start("kid");
        let _ready = r.next_line();
        let kid: serde_json::Value = serde_json::from_str(&r.next_line()).unwrap();
        let kid = kid["kid"].as_u64().unwrap() as u32;
        // the same group as the child: a group signal would reach it
        let pgid_of = |pid: u32| -> u32 {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
            let rest = &stat[stat.rfind(')').unwrap() + 2..];
            rest.split(' ').nth(2).unwrap().parse().unwrap()
        };
        let child_pgid = pgid_of(kid);
        assert_ne!(
            child_pgid,
            std::process::id(),
            "the child has a group of its own"
        );
        // the server ends at SIGTERM (node's default), after the two polite steps were ignored
        let rep = r.host.stop(
            StopTimings {
                shutdown: Duration::from_millis(50),
                close_stdin: Duration::from_millis(50),
                term: Duration::from_secs(30),
                kill: Duration::from_secs(30),
                sweep: Duration::from_secs(5),
            },
            None,
        );
        assert_eq!(
            rep.phases,
            vec![StopPhase::Shutdown, StopPhase::CloseStdin, StopPhase::Term]
        );
        assert!(rep.exited && matches!(rep.sweep, Some(SweepReport::Done { .. })));
        r.until_close();
        // the grandchild in that group was NOT signalled (it is still running, not a zombie)
        let stat = std::fs::read_to_string(format!("/proc/{kid}/stat")).unwrap();
        let state = stat[stat.rfind(')').unwrap() + 2..].chars().next().unwrap();
        assert!(state == 'S' || state == 'R', "state {state}");
        assert!(carriers(&r.mark).contains(&kid));
    }

    #[test]
    fn a_second_start_is_refused_while_a_real_child_runs_and_allowed_after() {
        let Some(mut r) = Rig::new() else { return };
        r.start("exit-on-shutdown");
        let _ready = r.next_line();
        let spec =
            ChildSpec::for_app_server(&r.node, &r.script, 1, std::iter::empty(), &r.mark).unwrap();
        assert_eq!(
            r.host.start(spec, Arc::new(|_| {})),
            Err(StartError::AlreadyRunning)
        );
        r.host.stop(patient(), None);
        r.until_close();
        r.start("exit-on-shutdown");
        let _ready = r.next_line();
        r.host.stop(patient(), None);
        r.until_close();
    }

    #[test]
    fn a_program_that_does_not_exist_is_a_fixed_error() {
        let host = Arc::new(AppServerHost::real());
        let mark = new_mark();
        let spec = ChildSpec::for_app_server(
            Path::new("/nonexistent/definitely-not-here"),
            Path::new("x.mjs"),
            1,
            std::iter::empty(),
            &mark,
        )
        .unwrap();
        assert_eq!(
            host.start(spec, Arc::new(|_| {})),
            Err(StartError::SpawnFailed)
        );
        assert!(!host.is_running());
    }
}
