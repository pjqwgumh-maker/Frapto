// SPDX-License-Identifier: Apache-2.0
// UNVERIFIED unless `pnpm check:shell:desktop` was run where WebKitGTK is installed.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    frapto_desktop_lib::run();
}
