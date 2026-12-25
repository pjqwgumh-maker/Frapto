// SPDX-License-Identifier: Apache-2.0
// UNVERIFIED: not built or run in the authoring environment.

// The commands the WebView may call. Listing them here makes Tauri generate an
// `allow-<command>` permission for each, which capabilities/default.json grants
// by name: nothing else the app defines is reachable from the page.
const COMMANDS: &[&str] = &[
    "relay_connection",
    "relay_reconnect",
    "relay_start",
    "relay_quit",
    "report_unsaved",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
