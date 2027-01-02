// SPDX-License-Identifier: Apache-2.0
//! Frapto Desktop shell (Phase 4a, Tasks 7 and 8).
//!
//! The shell is a window around the WebView plus two groups of narrow commands:
//! `store_*` (Task 8, over the `desktop-store` crate, in `commands/store.rs`) and `relay_*` (Task 9,
//! over `relay-link`, in `commands/relay.rs`). Besides its own commands the WebView can reach nothing of the
//! shell except Tauri's event listening (see capabilities/default.json).
//!
//! Secret and conversation hygiene for everything added here later:
//! - no conversation text, relay token, path or URL goes to a log line or an error;
//! - errors cross IPC as fixed codes only;
//! - the shell plugin is used from Rust only and is granted to no page.
//!
//! The Tauri-independent logic is in `desktop-store` and `relay-link`, which have their own tests.

mod commands;

use tauri::{Manager, RunEvent};

use commands::relay::{self, RelayState};
use commands::store::{self, now_ms, StoreState};

pub fn run() {
    tauri::Builder::default()
        // Used from Rust only (`relay_start` starts the bundled relay). No `shell:` permission is
        // granted to the page: capabilities.test.mjs fails if one appears.
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            // A store that cannot be opened must not stop the app: the page learns it from `store_status`.
            let dir = app.path().app_data_dir().ok();
            app.manage(StoreState::open(dir.as_deref(), now_ms()));
            app.manage(RelayState::default());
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
            relay::relay_quit
        ])
        .build(tauri::generate_context!())
        .expect("error while building the Frapto Desktop shell")
        .run(|app, event| {
            // Whatever way the app ends (window closed, Cmd+Q, `relay_quit`), a relay this app started is
            // stopped with it; an attached relay is left running (D6). UNVERIFIED at run time.
            if let RunEvent::Exit = event {
                relay::stop_owned(app);
            }
        });
}
