// SPDX-License-Identifier: Apache-2.0
//! Relay Desktop shell (spec §6.1): attaches to a running relay or starts the
//! bundled one, hands the connection details to the page, lives in the tray.
//!
//! UNVERIFIED: the Tauri shell was written without being built or run (no
//! WebKit/GTK in the authoring environment); CI is the first verification.
//! The decisions (discovery parsing, loopback check, paths, attach, ownership,
//! the quit handshake `QuitFlow`, the connect/spawn choice `connect_step`) are in
//! the `relay-link` crate, which IS tested. This file wires them to Tauri and also
//! holds the process plumbing that cannot be tested without a window: spawning,
//! draining and stopping the sidecar, the tray, the timer that drives
//! `QuitFlow::tick`, and the Tauri event/command glue. None of that is tested.
//!
//! Secret hygiene:
//! - The token goes to the page only as the return value of
//!   `relay_connection` / `relay_reconnect` (in-memory IPC). It is never put in
//!   a URL, an argument list, an environment variable, a log line or an error.
//! - Errors cross IPC as the fixed codes in [`Fail`]; no path, URL or file
//!   content is ever included.
//! - The sidecar's stdout / stderr are drained and dropped, never printed.
//! - The sidecar is started from Rust only (the shell plugin is not exposed to
//!   the page: see capabilities/default.json).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(unix)]
use relay_link::poll_until;
use relay_link::{
    check_health, connect_step, connection_from_env, decide_attach, discovery_path, inherit_env,
    is_owned, poll_until, read_discovery, tray_labels, wait_for_relay, Attach, ConnectKind,
    ConnectStep, Discovery, Os, ProcessEnv, QuitAction, QuitFlow, QUIT_ACK_TIMEOUT_MS,
};
use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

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
/// The page listens for this and asks before quitting when drafts are unsaved.
const QUIT_REQUESTED_EVENT: &str = "frapto://quit-requested";

/// What the page receives. `token` is a plain string here because it has to be
/// serialised; this struct has no `Debug` and is never logged.
#[derive(Serialize)]
pub struct Connection {
    base_url: String,
    token: String,
    mode: String,
    /// True only when this app started the relay it is connected to.
    owned: bool,
}

/// The only error text that crosses IPC. The page maps any failure to
/// "relay missing" and never shows this text.
#[derive(Serialize, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Fail {
    RelayMissing,
    StartFailed,
}

struct Child {
    handle: CommandChild,
    pid: u32,
    exited: Arc<AtomicBool>,
}

struct Shell {
    /// The sidecar this app started, alive or not yet noticed dead.
    child: Mutex<Option<Child>>,
    /// A sidecar was started at least once in this run (lets reconnect restart it).
    spawned_before: AtomicBool,
    flow: Mutex<QuitFlow>,
    clock: Instant,
}

impl Default for Shell {
    fn default() -> Self {
        Shell {
            child: Mutex::new(None),
            spawned_before: AtomicBool::new(false),
            flow: Mutex::new(QuitFlow::new()),
            clock: Instant::now(),
        }
    }
}

impl Shell {
    fn now_ms(&self) -> u64 {
        self.clock.elapsed().as_millis() as u64
    }
}

fn to_connection(d: &Discovery, owned: bool) -> Connection {
    Connection {
        base_url: d.base_url.clone(),
        token: d.token.reveal().to_string(),
        mode: d.mode.clone(),
        owned,
    }
}

/// Environment, then `relay.json` + health. `None` = no relay answers.
fn find_relay() -> Result<Option<Discovery>, Fail> {
    match connection_from_env(&ProcessEnv) {
        // Pointed somewhere by the user: attach or fail, never start a second relay.
        Ok(Some(d)) => {
            return if check_health(&d.base_url, HEALTH_TIMEOUT) {
                Ok(Some(d))
            } else {
                Err(Fail::RelayMissing)
            };
        }
        Ok(None) => {}
        Err(_) => return Err(Fail::RelayMissing),
    }
    let Ok(path) = discovery_path(&ProcessEnv, Os::current()) else {
        return Ok(None);
    };
    let d = read_discovery(&path).ok();
    if d.as_ref().is_some_and(|d| d.perm_warning) {
        // Never the token or the path; just the fact.
        eprintln!("frapto: relay.json is readable by other users");
    }
    let healthy = d
        .as_ref()
        .is_some_and(|d| check_health(&d.base_url, HEALTH_TIMEOUT));
    Ok(match decide_attach(d, healthy) {
        Attach::Attached(d) => Some(d),
        Attach::NoRelay => None,
    })
}

fn child_pid(shell: &Shell) -> Option<u32> {
    shell
        .child
        .lock()
        .ok()?
        .as_ref()
        .filter(|c| !c.exited.load(Ordering::SeqCst))
        .map(|c| c.pid)
}

fn spawn_sidecar(app: &AppHandle, shell: &Shell) -> Result<(), Fail> {
    // Single flight: never replace (and so orphan) a sidecar that is still alive.
    if child_pid(shell).is_some() {
        return Ok(());
    }
    // No arguments carry a secret: the relay creates its own token. The
    // client-side relay address/token variables are not passed on.
    let (mut rx, handle) = app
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
    // Drain and drop the output so the pipes never fill. Nothing is logged: the
    // relay's lines are not ours to print and could name a token file.
    tauri::async_runtime::spawn(async move {
        while let Some(ev) = rx.recv().await {
            if matches!(ev, CommandEvent::Terminated(_)) {
                break;
            }
        }
        flag.store(true, Ordering::SeqCst);
    });
    let pid = handle.pid();
    *shell.child.lock().map_err(|_| Fail::StartFailed)? = Some(Child {
        handle,
        pid,
        exited,
    });
    shell.spawned_before.store(true, Ordering::SeqCst);
    Ok(())
}

/// Attach, or start (or keep waiting for) the bundled relay, as `connect_step` decides.
fn connect(app: &AppHandle, shell: &Shell, kind: ConnectKind) -> Result<Connection, Fail> {
    // Serialise whole connects; `child` itself is locked only in short bursts.
    static GATE: Mutex<()> = Mutex::new(());
    let _gate = GATE.lock().map_err(|_| Fail::StartFailed)?;

    let found = find_relay()?;
    let step = connect_step(
        kind,
        shell.spawned_before.load(Ordering::SeqCst),
        found.is_some(),
        child_pid(shell).is_some(),
    );
    match (step, found) {
        (ConnectStep::Attach, Some(d)) => {
            return Ok(to_connection(&d, is_owned(&d, child_pid(shell))))
        }
        (ConnectStep::Spawn, _) => spawn_sidecar(app, shell)?,
        (ConnectStep::WaitForChild, _) => {}
        _ => return Err(Fail::RelayMissing),
    }
    wait_for_relay(
        START_ATTEMPTS,
        START_INTERVAL,
        || find_relay().ok().flatten(),
        std::thread::sleep,
    )
    .map(|d| to_connection(&d, is_owned(&d, child_pid(shell))))
    .ok_or(Fail::RelayMissing)
}

/// Stops the relay this app started: SIGTERM so it can close its sockets, then
/// a hard kill after 10 s. A relay we attached to is never touched.
fn stop_owned_relay(shell: &Shell) {
    let Some(child) = shell.child.lock().ok().and_then(|mut g| g.take()) else {
        return;
    };
    if child.exited.load(Ordering::SeqCst) {
        return;
    }
    terminate(child);
}

#[cfg(unix)]
fn terminate(child: Child) {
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

/// NOT graceful. The relay has no shutdown request on the Admin API and a
/// console-less Windows child has no SIGTERM, so this ends the process at once;
/// the relay's last buffered request logs may be lost and `relay.json` is left
/// stale (the next start treats it as stale). A relay-side stop mechanism is a
/// followup (Go is frozen in this phase). The grace below only waits for the
/// process to be gone before the app exits.
#[cfg(not(unix))]
fn terminate(child: Child) {
    let exited = child.exited.clone();
    let _ = child.handle.kill();
    poll_until(
        STOP_ATTEMPTS,
        STOP_INTERVAL,
        || exited.load(Ordering::SeqCst),
        std::thread::sleep,
    );
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Stop what we own, then leave. Runs off the main thread (it waits).
fn finish_quit(app: AppHandle) {
    tauri::async_runtime::spawn_blocking(move || {
        let shell = app.state::<Shell>();
        stop_owned_relay(&shell);
        app.exit(0);
    });
}

/// Carry out what `QuitFlow` decided.
fn apply_quit(app: &AppHandle, action: QuitAction) {
    match action {
        QuitAction::Quit => finish_quit(app.clone()),
        QuitAction::ShowAndStay => show_main(app),
        QuitAction::Nothing => {}
        QuitAction::AskPage => {
            let _ = app.emit(QUIT_REQUESTED_EVENT, ());
            // If the page never answers, the flow decides (it never discards).
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                std::thread::sleep(Duration::from_millis(QUIT_ACK_TIMEOUT_MS + 100));
                let shell = app.state::<Shell>();
                let action = shell.flow.lock().map(|mut f| f.tick(shell.now_ms()));
                if let Ok(a) = action {
                    apply_quit(&app, a);
                }
            });
        }
    }
}

/// Tray "Quit", Cmd+Q, Dock "Quit": ask the page first.
fn request_quit(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let action = shell.flow.lock().map(|mut f| f.request(shell.now_ms()));
    match action {
        Ok(a) => apply_quit(app, a),
        Err(_) => show_main(app),
    }
}

async fn run_connect(app: AppHandle, kind: ConnectKind) -> Result<Connection, Fail> {
    tauri::async_runtime::spawn_blocking(move || {
        let shell = app.state::<Shell>();
        connect(&app, &shell, kind)
    })
    .await
    .map_err(|_| Fail::StartFailed)?
}

/// Attach to a relay, or start the bundled one.
#[tauri::command]
async fn relay_connection(app: AppHandle) -> Result<Connection, Fail> {
    run_connect(app, ConnectKind::Connection).await
}

/// Re-read the connection (after a token rotation or a crash). Restarts the
/// bundled relay only if this app started one earlier; an attached relay that
/// went away is not ours to start.
#[tauri::command]
async fn relay_reconnect(app: AppHandle) -> Result<Connection, Fail> {
    run_connect(app, ConnectKind::Reconnect).await
}

/// The page confirmed a quit with unsaved work: stop an owned relay and exit.
#[tauri::command]
fn relay_quit(app: AppHandle) {
    finish_quit(app);
}

/// The page answers `frapto://quit-requested` with its unsaved state.
#[tauri::command]
fn quit_ack(app: AppHandle, unsaved: bool) {
    let shell = app.state::<Shell>();
    let action = shell
        .flow
        .lock()
        .map(|mut f| f.ack(unsaved, shell.now_ms()));
    if let Ok(a) = action {
        apply_quit(&app, a);
    }
}

/// The page tells Rust whether it holds unsaved drafts (used only when it goes silent).
#[tauri::command]
fn report_unsaved(shell: State<'_, Shell>, unsaved: bool) {
    if let Ok(mut f) = shell.flow.lock() {
        f.report(unsaved);
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        // Used from Rust only. No `shell:` permission is granted to the page.
        .plugin(tauri_plugin_shell::init())
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![
            relay_connection,
            relay_reconnect,
            relay_quit,
            quit_ack,
            report_unsaved
        ])
        .on_page_load(|webview, payload| {
            // A new page knows nothing about the old one's drafts.
            if payload.event() == PageLoadEvent::Started {
                let shell = webview.state::<Shell>();
                let _ = shell.flow.lock().map(|mut f| f.page_loaded());
            }
        })
        .setup(|app| {
            let (show, quit) = tray_labels(&ProcessEnv);
            let show_item = MenuItem::with_id(app, "show", show, true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", quit, true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = ev
                    {
                        show_main(tray.app_handle());
                    }
                })
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "show" => show_main(app),
                    "quit" => request_quit(app),
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // The close button hides the window; the relay and the page (with
            // its drafts) keep running in the tray. Only "Quit" ends the app.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the Frapto Relay shell");

    app.run(|app, event| match event {
        // Cmd+Q / Dock "Quit" (macOS) arrive as `code: None`: they take the same
        // asking path as the tray. An explicit `app.exit(..)` carries a code and passes.
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            request_quit(app);
        }
        // Clicking the Dock icon while the window is hidden shows it again.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_main(app),
        _ => {}
    });
}
