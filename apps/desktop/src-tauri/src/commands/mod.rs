// SPDX-License-Identifier: Apache-2.0
//! The commands the WebView may call. Each group is a module; build.rs, lib.rs and the capability
//! list the same names (capabilities.test.mjs keeps them in step).

// Pure framing; the host that uses it arrives in a later phase 4b task.
pub mod appserver_frame;
// Pure rules the app-server host uses (phase 4b task 3); the host that calls them arrives later.
pub mod appserver;
pub mod appserver_cmd;
pub mod appserver_env;
pub mod appserver_guard;
pub mod appserver_sweep;
pub mod cmd_error;
pub mod node_check;
pub mod relay;
pub mod store;
pub mod workspace;
pub mod workspace_rules;
