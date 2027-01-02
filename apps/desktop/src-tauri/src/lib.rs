// SPDX-License-Identifier: Apache-2.0
//! Frapto Desktop shell: skeleton (Phase 4a, Task 7).
//!
//! The shell is a window around the WebView plus, in later tasks, two groups of narrow commands:
//! `store_*` (Task 8, over the `desktop-store` crate) and `relay_*` (Task 9, over `relay-link`).
//! This file only builds the application: no command exists yet, so the WebView can reach
//! nothing of the shell except Tauri's own event listening (see capabilities/default.json).
//!
//! Secret and conversation hygiene for everything added here later:
//! - no conversation text, relay token, path or URL goes to a log line or an error;
//! - errors cross IPC as fixed codes only;
//! - the shell plugin is used from Rust only and is granted to no page.
//!
//! The Tauri-independent logic is in `desktop-store` and `relay-link`, which have their own tests.

pub fn run() {
    tauri::Builder::default()
        // Used from Rust only (Task 9 starts the bundled relay). No `shell:` permission is
        // granted to the page: capabilities.test.mjs fails if one appears.
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![])
        .run(tauri::generate_context!())
        .expect("error while running the Frapto Desktop shell");
}
