// SPDX-License-Identifier: Apache-2.0
//! Frapto Desktop shell (Phase 4a, Tasks 7 and 8).
//!
//! The shell is a window around the WebView plus four groups of narrow commands:
//! `store_*` (Task 8, over the `desktop-store` crate, in `commands/store.rs`), `relay_*` (Task 9, over
//! `relay-link`, in `commands/relay.rs`), and for the coding screen (Phase 4b) `appserver_*`
//! (`commands/appserver_cmd.rs`: the app-server child) and `workspace_*` plus `node_check`
//! (`commands/workspace.rs`: the folder picker and the Node check). Besides its own commands the WebView can
//! reach nothing of the shell except Tauri's event listening (see capabilities/default.json).
//!
//! Secret and conversation hygiene for everything added here later:
//! - no conversation text, relay token, path or URL goes to a log line or an error;
//! - errors cross IPC as fixed codes only;
//! - the shell and dialog plugins are used from Rust only and are granted to no page (the native folder
//!   dialog is opened by `workspace_pick`; the page cannot name a folder).
//!
//! The Tauri-independent logic is in `desktop-store` and `relay-link`, which have their own tests.

mod commands;

use tauri::{Manager, RunEvent};

use std::sync::Arc;

use commands::appserver_cmd::{self, AppServerState};
use commands::relay::{self, RelayState};
use commands::store::{self, now_ms, StoreState};
use commands::workspace::{self, AllowedCwds, StoreWorkspaces, WorkspaceState};

pub fn run() {
    tauri::Builder::default()
        // Used from Rust only (`relay_start` starts the bundled relay). No `shell:` permission is
        // granted to the page: capabilities.test.mjs fails if one appears.
        .plugin(tauri_plugin_shell::init())
        // Used from Rust only (`workspace_pick` opens the folder dialog). No `dialog:` permission is granted
        // to the page: capabilities.test.mjs fails if one appears.
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // A store that cannot be opened must not stop the app: the page learns it from `store_status`.
            let dir = app.path().app_data_dir().ok();
            let store = StoreState::open(dir.as_deref(), now_ms());
            app.manage(store.clone());
            app.manage(RelayState::default());
            // The folders a person picked: what the write guard lets a `cwd` be. One set, two owners.
            let allowed = Arc::new(AllowedCwds::default());
            app.manage(WorkspaceState::new(
                workspace::workspace_env(app.handle()),
                allowed.clone(),
                Arc::new(StoreWorkspaces(store)),
            ));
            app.manage(AppServerState::new(allowed));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            store::store_list,
            store::store_create,
            store::store_rename,
            store::store_set_route,
            store::store_remove,
            store::store_remove_all,
            store::store_entries,
            store::store_append,
            store::store_finish,
            store::store_recover_pending,
            store::store_status,
            relay::relay_connection,
            relay::relay_start,
            relay::relay_quit,
            appserver_cmd::appserver_start,
            appserver_cmd::appserver_write,
            appserver_cmd::appserver_stop,
            workspace::workspace_pick,
            workspace::workspace_check,
            workspace::node_check,
            workspace::workspace_list,
            workspace::workspace_touch,
            workspace::workspace_forget
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Frapto Desktop shell")
        .run(|app, event| {
            // Whatever way the app ends (window closed, Cmd+Q, `relay_quit`), a relay this app started is
            // stopped with it; an attached relay is left running (D6). The app-server child is stopped with the
            // same hook, in the order of plan D4 and within 12 seconds. The two stops run side by side, so the
            // hook takes the longer of them (about 12 s: the relay's own limit is 10 s), not the sum.
            // UNVERIFIED at run time.
            if let RunEvent::Exit = event {
                std::thread::scope(|scope| {
                    scope.spawn(|| relay::stop_owned(app));
                    appserver_cmd::stop_for_exit(app);
                });
            }
        });
}
