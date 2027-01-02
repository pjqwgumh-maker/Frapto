// SPDX-License-Identifier: Apache-2.0
// UNVERIFIED unless `pnpm check:shell:desktop` was run where WebKitGTK is installed: see the
// task report. Not run on Windows or macOS.

// The commands the WebView may call. Listing them here makes Tauri generate an
// `allow-<command>` permission for each, which capabilities/default.json grants
// by name: nothing else the app defines is reachable from the page.
// The skeleton has none; Task 8 (store_*) and Task 9 (relay_*) add theirs here, in lib.rs's
// handler list and in the capability (capabilities.test.mjs keeps the four in step).
const COMMANDS: &[&str] = &[];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
