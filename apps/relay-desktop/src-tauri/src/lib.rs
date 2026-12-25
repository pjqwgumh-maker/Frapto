// SPDX-License-Identifier: Apache-2.0
//! Relay Desktop shell (spec §6.1): attaches to a running relay or starts the
//! bundled one, hands the connection details to the page, lives in the tray.
//!
//! UNVERIFIED: the Tauri shell was written without being built or run (no
//! WebKit/GTK in the authoring environment); CI is the first verification.
//! The decisions themselves (discovery parsing, loopback check, paths, attach,
//! ownership, quit plan) are in the `relay-link` crate, which IS tested. This
//! file only wires them to Tauri and holds no logic of its own.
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
use std::time::Duration;

#[cfg(unix)]
use relay_link::poll_until;
use relay_link::{
    check_health, connection_from_env, decide_attach, discovery_path, is_owned, plan_quit,
    read_discovery, tray_labels, wait_for_relay, Attach, Discovery, Os, ProcessEnv,
};
use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

const HEALTH_TIMEOUT: Duration = Duration::from_secs(2);
/// 40 x 250 ms = 10 s for `relay.json` to appear and the relay to answer.
const START_ATTEMPTS: u32 = 40;
const START_INTERVAL: Duration = Duration::from_millis(250);
/// 100 x 100 ms = 10 s, the relay's own graceful-shutdown limit.
#[cfg(unix)]
const STOP_ATTEMPTS: u32 = 100;
#[cfg(unix)]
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

#[derive(Default)]
struct Shell {
    /// Held for a whole connect / start / stop so that two calls (React
    /// StrictMode runs effects twice) cannot start two sidecars.
    child: Mutex<Option<Child>>,
    unsaved: AtomicBool,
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
    // No arguments carry a secret: the relay creates its own token.
    let (mut rx, handle) = app
        .shell()
        .sidecar("frapto-relay")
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
    Ok(())
}

/// Attach, or (when `start` is set) start the bundled relay and wait for it.
fn connect(app: &AppHandle, shell: &Shell, start: bool) -> Result<Connection, Fail> {
    // Serialise whole connects; `child` itself is locked only in short bursts.
    static GATE: Mutex<()> = Mutex::new(());
    let _gate = GATE.lock().map_err(|_| Fail::StartFailed)?;

    if let Some(d) = find_relay()? {
        return Ok(to_connection(&d, is_owned(&d, child_pid(shell))));
    }
    if !start {
        return Err(Fail::RelayMissing);
    }
    spawn_sidecar(app, shell)?;
    let found = wait_for_relay(
        START_ATTEMPTS,
        START_INTERVAL,
        || find_relay().ok().flatten(),
        std::thread::sleep,
    );
    match found {
        Some(d) => Ok(to_connection(&d, is_owned(&d, child_pid(shell)))),
        None => Err(Fail::RelayMissing),
    }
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

/// Windows has no graceful signal for a console-less child without extra
/// dependencies, so it is terminated at once. `relay.json` is left behind and
/// counts as stale (no health answer) at the next start.
#[cfg(not(unix))]
fn terminate(child: Child) {
    let _ = child.handle.kill();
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
        let owned = child_pid(&shell).is_some();
        if plan_quit(false, owned).stop_relay {
            stop_owned_relay(&shell);
        }
        app.exit(0);
    });
}

/// Tray "Quit": ask the page first when it holds unsaved drafts.
fn request_quit(app: &AppHandle) {
    let shell = app.state::<Shell>();
    let plan = plan_quit(
        shell.unsaved.load(Ordering::SeqCst),
        child_pid(&shell).is_some(),
    );
    if plan.ask_frontend {
        show_main(app);
        let _ = app.emit(QUIT_REQUESTED_EVENT, ());
    } else {
        finish_quit(app.clone());
    }
}

async fn run_connect(app: AppHandle, start: bool) -> Result<Connection, Fail> {
    tauri::async_runtime::spawn_blocking(move || {
        let shell = app.state::<Shell>();
        connect(&app, &shell, start)
    })
    .await
    .map_err(|_| Fail::StartFailed)?
}

/// Attach to a relay, or start the bundled one.
#[tauri::command]
async fn relay_connection(app: AppHandle) -> Result<Connection, Fail> {
    run_connect(app, true).await
}

/// Re-read the connection (after a token rotation or a restart). Never starts a relay.
#[tauri::command]
async fn relay_reconnect(app: AppHandle) -> Result<Connection, Fail> {
    run_connect(app, false).await
}

/// Same as `relay_connection`; kept as a separate command for a future
/// "start the bundled relay" button.
#[tauri::command]
async fn relay_start(app: AppHandle) -> Result<Connection, Fail> {
    run_connect(app, true).await
}

/// The page confirmed (or had nothing unsaved): stop an owned relay and exit.
#[tauri::command]
fn relay_quit(app: AppHandle) {
    finish_quit(app);
}

/// The page tells Rust whether it holds unsaved drafts, so that "Quit" can ask first.
#[tauri::command]
fn report_unsaved(shell: State<'_, Shell>, unsaved: bool) {
    shell.unsaved.store(unsaved, Ordering::SeqCst);
}

pub fn run() {
    let app = tauri::Builder::default()
        // Used from Rust only. No `shell:` permission is granted to the page.
        .plugin(tauri_plugin_shell::init())
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![
            relay_connection,
            relay_reconnect,
            relay_start,
            relay_quit,
            report_unsaved
        ])
        .setup(|app| {
            let (show, quit) = tray_labels(&ProcessEnv);
            let show_item = MenuItem::with_id(app, "show", show, true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", quit, true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;
            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(true)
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

    app.run(|_app, event| {
        // No windows left (all hidden counts as open, so this is a safety net):
        // stay in the tray. An explicit `app.exit(..)` carries a code and passes.
        if let RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
        }
    });
}
