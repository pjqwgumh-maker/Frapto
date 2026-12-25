// SPDX-License-Identifier: Apache-2.0
// UNVERIFIED: the Tauri shell was written without being built or run (no
// WebKit/GTK in the authoring environment); CI is the first verification.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    frapto_relay_desktop_lib::run();
}
