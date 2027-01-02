// SPDX-License-Identifier: Apache-2.0
//! The commands the WebView may call. Each group is a module; build.rs, lib.rs and the capability
//! list the same names (capabilities.test.mjs keeps them in step).

// Pure framing; the host that uses it arrives in a later phase 4b task.
#[allow(dead_code)]
pub mod appserver_frame;
pub mod relay;
pub mod store;
