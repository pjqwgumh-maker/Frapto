// SPDX-License-Identifier: Apache-2.0
// UNVERIFIED unless `pnpm check:shell:desktop` was run where WebKitGTK is installed: see the
// task report. Not run on Windows or macOS.

// The commands the WebView may call. Listing them here makes Tauri generate an
// `allow-<command>` permission for each, which capabilities/default.json grants
// by name: nothing else the app defines is reachable from the page.
// Task 8 added store_*, Task 9 relay_*, Phase 4b appserver_*, workspace_* and node_check: each goes here, in lib.rs's handler list, in the
// capability and in EXPECTED_COMMANDS (capabilities.test.mjs keeps the four in step).
const COMMANDS: &[&str] = &[
    "store_list",
    "store_create",
    "store_rename",
    "store_set_route",
    "store_remove",
    "store_remove_all",
    "store_entries",
    "store_append",
    "store_finish",
    "store_recover_pending",
    "store_status",
    "relay_connection",
    "relay_start",
    "relay_quit",
    "appserver_start",
    "appserver_write",
    "appserver_stop",
    "workspace_pick",
    "workspace_check",
    "node_check",
    "workspace_list",
    "workspace_touch",
    "workspace_forget",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
