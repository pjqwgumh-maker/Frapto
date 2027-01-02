// SPDX-License-Identifier: Apache-2.0
//! The one error shape of the `appserver_*` and `workspace_*` commands (plan D6): `{ "code": "<word>" }`
//! and nothing else. No path, no text the child or the model wrote, no system error message: the page
//! gets one of seven fixed words and has its own sentence for each.

use serde_json::{json, Value};

use super::appserver::{StartError, WriteError};
use super::appserver_guard::GuardError;
use super::workspace_rules::WorkspaceError;

/// The only words that cross IPC as an error, in this order.
pub const CODES: [&str; 7] = [
    "not_found",
    "refused",
    "invalid",
    "too_large",
    "not_running",
    "already_running",
    "io",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    NotFound,
    Refused,
    Invalid,
    TooLarge,
    NotRunning,
    AlreadyRunning,
    Io,
}

impl Code {
    pub fn code(self) -> &'static str {
        CODES[self as usize]
    }

    /// The codes of `desktop-store` (`invalid`, `too_large`, `limit`, `not_found`, `store_full`, `io`):
    /// the ones that exist here keep their meaning, everything else is `io`.
    pub fn from_store(code: &str) -> Code {
        match code {
            "invalid" => Code::Invalid,
            "too_large" => Code::TooLarge,
            "not_found" => Code::NotFound,
            _ => Code::Io,
        }
    }
}

/// What a failed command returns: `{"code":"refused"}`. It crosses IPC as a `serde_json::Value` (the
/// crate's only JSON type: no `serde` dependency of its own, as in `store.rs` and `relay.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CmdError {
    pub code: &'static str,
}

impl CmdError {
    pub fn to_json(self) -> Value {
        json!({ "code": self.code })
    }
}

/// `Result<T, Value>`: what the commands return, so Tauri sends the error as the object above.
pub type CmdResult<T> = Result<T, Value>;

/// Runs a command's work on a blocking thread (it may wait for a dialog, a process or the database) and
/// turns its failure into the error value. A thread that died is `io`.
pub async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, Code> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| fail(Code::Io))?
        .map_err(fail)
}

/// A `Code` as the command's error value.
pub fn fail(c: Code) -> Value {
    CmdError::from(c).to_json()
}

impl From<Code> for CmdError {
    fn from(c: Code) -> Self {
        CmdError { code: c.code() }
    }
}

impl From<GuardError> for Code {
    fn from(e: GuardError) -> Self {
        match e {
            GuardError::Invalid => Code::Invalid,
            GuardError::TooLarge => Code::TooLarge,
            GuardError::Refused => Code::Refused,
        }
    }
}

impl From<WriteError> for Code {
    fn from(e: WriteError) -> Self {
        match e {
            WriteError::NotRunning | WriteError::Io => Code::NotRunning,
            WriteError::Invalid => Code::Invalid,
            WriteError::TooLarge => Code::TooLarge,
        }
    }
}

impl From<StartError> for Code {
    fn from(e: StartError) -> Self {
        match e {
            StartError::AlreadyRunning => Code::AlreadyRunning,
            StartError::Invalid => Code::Invalid,
            StartError::SpawnFailed => Code::Io,
        }
    }
}

impl From<WorkspaceError> for Code {
    fn from(e: WorkspaceError) -> Self {
        match e {
            WorkspaceError::NotFound => Code::NotFound,
            // a file where a folder should be: the same word as any other wrong value
            WorkspaceError::NotDir => Code::Invalid,
            WorkspaceError::Refused(_) => Code::Refused,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::workspace_rules::Reason;

    #[test]
    fn every_code_has_its_fixed_word() {
        let all = [
            (Code::NotFound, "not_found"),
            (Code::Refused, "refused"),
            (Code::Invalid, "invalid"),
            (Code::TooLarge, "too_large"),
            (Code::NotRunning, "not_running"),
            (Code::AlreadyRunning, "already_running"),
            (Code::Io, "io"),
        ];
        for (c, w) in all {
            assert_eq!(c.code(), w);
            assert_eq!(CmdError::from(c).code, w);
        }
        assert_eq!(all.len(), CODES.len());
    }

    #[test]
    fn the_error_is_a_json_object_with_the_code_and_nothing_else() {
        let v = CmdError::from(Code::Refused).to_json();
        assert_eq!(v, json!({ "code": "refused" }));
        assert_eq!(fail(Code::TooLarge), json!({ "code": "too_large" }));
        assert_eq!(v.as_object().map(|o| o.len()), Some(1));
    }

    #[test]
    fn errors_of_the_layers_below_map_to_fixed_words() {
        assert_eq!(Code::from(GuardError::Invalid), Code::Invalid);
        assert_eq!(Code::from(GuardError::TooLarge), Code::TooLarge);
        assert_eq!(Code::from(GuardError::Refused), Code::Refused);
        assert_eq!(Code::from(WriteError::NotRunning), Code::NotRunning);
        assert_eq!(Code::from(WriteError::Io), Code::NotRunning);
        assert_eq!(Code::from(WriteError::Invalid), Code::Invalid);
        assert_eq!(Code::from(WriteError::TooLarge), Code::TooLarge);
        assert_eq!(Code::from(StartError::AlreadyRunning), Code::AlreadyRunning);
        assert_eq!(Code::from(StartError::Invalid), Code::Invalid);
        assert_eq!(Code::from(StartError::SpawnFailed), Code::Io);
        assert_eq!(Code::from(WorkspaceError::NotFound), Code::NotFound);
        assert_eq!(Code::from(WorkspaceError::NotDir), Code::Invalid);
        assert_eq!(
            Code::from(WorkspaceError::Refused(Reason::Home)),
            Code::Refused
        );
    }

    #[test]
    fn the_words_of_the_layers_below_and_the_words_of_the_page_agree() {
        for e in [
            GuardError::Invalid,
            GuardError::TooLarge,
            GuardError::Refused,
        ] {
            assert_eq!(Code::from(e).code(), e.code());
        }
        for e in [
            WriteError::NotRunning,
            WriteError::Io,
            WriteError::Invalid,
            WriteError::TooLarge,
        ] {
            assert_eq!(Code::from(e).code(), e.code());
        }
        for e in [StartError::AlreadyRunning, StartError::Invalid] {
            assert_eq!(Code::from(e).code(), e.code());
        }
    }

    #[test]
    fn store_codes_that_have_no_word_here_are_io() {
        assert_eq!(Code::from_store("invalid"), Code::Invalid);
        assert_eq!(Code::from_store("too_large"), Code::TooLarge);
        assert_eq!(Code::from_store("not_found"), Code::NotFound);
        for c in ["limit", "store_full", "io", "", "anything else"] {
            assert_eq!(Code::from_store(c), Code::Io, "{c}");
        }
    }
}
