// SPDX-License-Identifier: Apache-2.0
//! The write guard: what the page may put on the app-server child's stdin (pure, no I/O; plan D7).
//!
//! The page can be taken over (an XSS, a bad dependency). This check is the second wall: whatever it
//! sends, Rust refuses `trust.grant`, `session.compact`, `full-auto`, a folder nobody picked, a line
//! with a newline in it, and anything that is not a JSON-RPC 2.0 request or the answer to one. It is
//! deliberately small: the server validates every method's params again.
//!
//! The line is parsed by `serde_json`; what is checked is the PARSED value, never the text, so a JSON
//! escape (`"trust\u002egrant"`) cannot hide a method. A duplicate key keeps its last value in both
//! `serde_json` and `JSON.parse` (the server), so both sides see the same method and the same `cwd`.

use serde_json::{Map, Value};
use std::ffi::OsStr;
use std::path::PathBuf;

/// The longest line the page may send (protocol `MAX_LINE_BYTES_IN`).
pub const MAX_LINE_BYTES_IN: usize = 1_048_576;
/// The longest `session.send` text in UTF-8 bytes (protocol `MAX_SEND_TEXT_BYTES`).
pub const MAX_SEND_TEXT_BYTES: usize = 524_288;

/// The client requests the page may send. `trust.grant` and `session.compact` are not here.
pub const ALLOWED_METHODS: &[&str] = &[
    "initialize",
    "shutdown",
    "session.start",
    "session.resume",
    "session.list",
    "session.send",
    "session.interrupt",
    "session.undo",
    "session.setApproval",
    "session.setRoute",
    "session.close",
    "config.get",
    "trust.get",
];

/// Approval modes the screen offers. `full-auto` is not one of them (plan D12).
const ALLOWED_MODES: &[&str] = &["suggest", "auto-edit"];
/// The three words an approval can be answered with.
const DECISIONS: &[&str] = &["approve", "reject", "approve_always"];
/// Methods whose `cwd` is required (the others may carry one, and then it is checked all the same).
const CWD_REQUIRED: &[&str] = &[
    "session.start",
    "session.resume",
    "session.list",
    "trust.get",
];
/// The longest string id the protocol takes.
const MAX_ID_CHARS: usize = 64;
/// The longest error message a client answer may carry.
const MAX_ERROR_MESSAGE_CHARS: usize = 256;
/// The largest integer id JavaScript can hold exactly (`Number.isSafeInteger`).
const MAX_SAFE_ID: u64 = 9_007_199_254_740_991;

/// What the guard knows: the folders a person picked (canonical, as the workspace rules returned
/// them). A `cwd` passes only if it is byte-for-byte one of these.
#[derive(Debug, Clone, Default)]
pub struct GuardCtx {
    pub allowed_cwds: Vec<PathBuf>,
}

/// Why a line was not written. The codes are the fixed words the page sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardError {
    /// Not a line of JSON-RPC 2.0 the client may send (shape, types, newline, not JSON).
    Invalid,
    /// Over `MAX_LINE_BYTES_IN` (or a `session.send` text over its limit).
    TooLarge,
    /// A well-formed line that must not be sent: a refused method, mode, answer or folder.
    Refused,
}

impl GuardError {
    /// The fixed code for the page (`not_running` belongs to the host, not to the guard). The command layer
    /// sends `cmd_error::Code`'s word; a test there keeps the two in step.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn code(self) -> &'static str {
        match self {
            GuardError::Invalid => "invalid",
            GuardError::TooLarge => "too_large",
            GuardError::Refused => "refused",
        }
    }
}

fn is_valid_id(v: &Value) -> bool {
    match v {
        Value::Number(n) => n.as_u64().is_some_and(|u| u <= MAX_SAFE_ID),
        Value::String(s) => {
            let chars = s.chars().count();
            (1..=MAX_ID_CHARS).contains(&chars)
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
        }
        _ => false,
    }
}

fn only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> bool {
    obj.keys().all(|k| allowed.contains(&k.as_str()))
}

fn cwd_allowed(cwd: &str, ctx: &GuardCtx) -> bool {
    !cwd.is_empty()
        && !cwd.contains('\0')
        && ctx
            .allowed_cwds
            .iter()
            .any(|p| p.is_absolute() && p.as_os_str() == OsStr::new(cwd))
}

/// Check one line the page wants to write. `Ok(())` means it may go to the child's stdin (the host
/// adds the newline). The line must not include its line ending.
pub fn check_write(line: &str, ctx: &GuardCtx) -> Result<(), GuardError> {
    if line.len() > MAX_LINE_BYTES_IN {
        return Err(GuardError::TooLarge);
    }
    if line.contains(['\n', '\r']) {
        return Err(GuardError::Invalid);
    }
    // one JSON value, nothing after it, nesting capped by serde_json's own recursion limit
    let value: Value = serde_json::from_str(line).map_err(|_| GuardError::Invalid)?;
    let obj = value.as_object().ok_or(GuardError::Invalid)?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(GuardError::Invalid);
    }
    if !obj.get("id").is_some_and(is_valid_id) {
        return Err(GuardError::Invalid);
    }
    if obj.contains_key("method") {
        check_request(obj, ctx)
    } else {
        check_response(obj)
    }
}

fn check_request(obj: &Map<String, Value>, ctx: &GuardCtx) -> Result<(), GuardError> {
    if !only_keys(obj, &["jsonrpc", "id", "method", "params"]) {
        return Err(GuardError::Invalid);
    }
    let method = obj
        .get("method")
        .and_then(Value::as_str)
        .ok_or(GuardError::Invalid)?;
    // decided before the params are looked at: a refused method is refused even with garbage params
    if !ALLOWED_METHODS.contains(&method) {
        return Err(GuardError::Refused);
    }
    let empty = Map::new();
    let params = match obj.get("params") {
        None => &empty,
        Some(Value::Object(p)) => p,
        Some(_) => return Err(GuardError::Invalid),
    };

    match params.get("cwd") {
        Some(Value::String(cwd)) => {
            if !cwd_allowed(cwd, ctx) {
                return Err(GuardError::Refused);
            }
        }
        Some(_) => return Err(GuardError::Invalid),
        None if CWD_REQUIRED.contains(&method) => return Err(GuardError::Invalid),
        None => {}
    }

    match params.get("confirmFullAuto") {
        None | Some(Value::Bool(false)) => {}
        Some(Value::Bool(true)) => return Err(GuardError::Refused),
        Some(_) => return Err(GuardError::Invalid),
    }

    let mode_key = match method {
        "session.setApproval" => Some("mode"),
        "session.start" | "session.resume" => Some("approvalMode"),
        _ => None,
    };
    if let Some(key) = mode_key {
        match params.get(key) {
            Some(Value::String(m)) if ALLOWED_MODES.contains(&m.as_str()) => {}
            Some(Value::String(_)) => return Err(GuardError::Refused),
            Some(_) => return Err(GuardError::Invalid),
            None if method == "session.setApproval" => return Err(GuardError::Invalid),
            None => {}
        }
    }

    if method == "session.send" {
        match params.get("text") {
            Some(Value::String(t)) if t.len() > MAX_SEND_TEXT_BYTES => {
                return Err(GuardError::TooLarge)
            }
            Some(Value::String(_)) => {}
            _ => return Err(GuardError::Invalid),
        }
    }
    Ok(())
}

/// The page answers a server request (`approval.request`): a `decision`, or an error answer (the
/// client peer sends one for a request it does not know; it cannot approve anything).
fn check_response(obj: &Map<String, Value>) -> Result<(), GuardError> {
    match (obj.get("result"), obj.get("error")) {
        (Some(result), None) => {
            if !only_keys(obj, &["jsonrpc", "id", "result"]) {
                return Err(GuardError::Invalid);
            }
            let result = result.as_object().ok_or(GuardError::Invalid)?;
            if result.len() != 1 {
                return Err(GuardError::Refused);
            }
            match result.get("decision") {
                Some(Value::String(d)) if DECISIONS.contains(&d.as_str()) => Ok(()),
                _ => Err(GuardError::Refused),
            }
        }
        (None, Some(error)) => {
            if !only_keys(obj, &["jsonrpc", "id", "error"]) {
                return Err(GuardError::Invalid);
            }
            let error = error.as_object().ok_or(GuardError::Invalid)?;
            let shaped = only_keys(error, &["code", "message", "data"])
                && error.get("code").is_some_and(|c| c.as_i64().is_some())
                && error
                    .get("message")
                    .and_then(Value::as_str)
                    .is_some_and(|m| m.chars().count() <= MAX_ERROR_MESSAGE_CHARS)
                && error.get("data").is_none_or(Value::is_object);
            if shaped {
                Ok(())
            } else {
                Err(GuardError::Invalid)
            }
        }
        _ => Err(GuardError::Invalid),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    const PROJ: &str = "/work/proj";
    const OTHER: &str = "/work/other dir";

    fn ctx() -> GuardCtx {
        GuardCtx {
            allowed_cwds: vec![PathBuf::from(PROJ), PathBuf::from(OTHER)],
        }
    }

    fn req(method: &str, params: &str) -> String {
        format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":{},"params":{params}}}"#,
            Value::from(method)
        )
    }

    fn cwd_params(cwd: &Value) -> String {
        format!(r#"{{"cwd":{cwd}}}"#)
    }

    fn resp(result: &str) -> String {
        format!(r#"{{"jsonrpc":"2.0","id":7,"result":{result}}}"#)
    }

    fn ok(line: &str) {
        assert_eq!(check_write(line, &ctx()), Ok(()), "{line}");
    }

    fn err(line: &str, e: GuardError) {
        assert_eq!(check_write(line, &ctx()), Err(e), "{line}");
    }

    struct TmpDir(PathBuf);
    impl TmpDir {
        fn new(tag: &str) -> Self {
            use std::sync::atomic::{AtomicU32, Ordering};
            static N: AtomicU32 = AtomicU32::new(0);
            let p = std::env::temp_dir().join(format!(
                "frapto-guard-{tag}-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&p).unwrap();
            TmpDir(p.canonicalize().unwrap())
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn minimal(method: &str) -> String {
        let p = match method {
            "initialize" => {
                r#"{"protocolVersion":1,"clientInfo":{"name":"d","version":"0"}}"#.to_string()
            }
            "shutdown" => "{}".to_string(),
            "session.start" | "session.list" | "trust.get" => cwd_params(&Value::from(PROJ)),
            "session.resume" => format!(r#"{{"cwd":"{PROJ}","sessionId":"latest"}}"#),
            "session.send" => r#"{"sessionId":"s_aaaaaaaaaaaaaaaa","text":"hi"}"#.to_string(),
            "session.setApproval" => {
                r#"{"sessionId":"s_aaaaaaaaaaaaaaaa","mode":"suggest"}"#.to_string()
            }
            "session.setRoute" => {
                r#"{"sessionId":"s_aaaaaaaaaaaaaaaa","route":"auto"}"#.to_string()
            }
            "config.get" => "{}".to_string(),
            _ => r#"{"sessionId":"s_aaaaaaaaaaaaaaaa"}"#.to_string(),
        };
        req(method, &p)
    }

    #[test]
    fn every_allowed_method_passes_with_minimal_params() {
        for m in ALLOWED_METHODS {
            ok(&minimal(m));
        }
        assert_eq!(ALLOWED_METHODS.len(), 13);
    }

    #[test]
    fn a_request_without_params_passes_where_none_are_needed() {
        ok(r#"{"jsonrpc":"2.0","id":"a:1","method":"shutdown"}"#);
        ok(r#"{"jsonrpc":"2.0","id":0,"method":"config.get"}"#);
    }

    #[test]
    fn refused_methods_in_every_disguise() {
        let methods = [
            "trust.grant",
            "session.compact",
            "Trust.Grant",
            "TRUST.GRANT",
            "trust.grant ",
            " trust.grant",
            "trust.grant\u{0}",
            "trust\u{2024}grant",
            "trust.gr\u{200b}ant",
            "trust\u{ff0e}grant",
            "trust.grаnt",
            "session.Compact",
            "session.compact\t",
            "session.compact2",
            "",
            "unknown",
            "session",
            "session.",
            "session.start ",
            "session.Start",
            "session.startx",
            "approval.request",
            "approval.resolved",
            "rpc.discover",
            "__proto__",
            "constructor",
            "toString",
            "config.set",
            "initialize\n",
        ];
        for m in methods {
            // with a perfectly good cwd and with none: the method alone decides
            err(
                &req(m, &cwd_params(&Value::from(PROJ))),
                GuardError::Refused,
            );
            err(&req(m, "{}"), GuardError::Refused);
        }
    }

    #[test]
    fn refused_method_wins_over_broken_params() {
        err(&req("trust.grant", "[1]"), GuardError::Refused);
        err(&req("session.compact", "\"x\""), GuardError::Refused);
    }

    #[test]
    fn escapes_cannot_hide_a_method() {
        err(
            r#"{"jsonrpc":"2.0","id":1,"method":"trust\u002egrant","params":{}}"#,
            GuardError::Refused,
        );
        err(
            r#"{"jsonrpc":"2.0","id":1,"method":"\u0074rust.grant","params":{}}"#,
            GuardError::Refused,
        );
        err(
            r#"{"jsonrpc":"2.0","id":1,"m\u0065thod":"session.compact","params":{}}"#,
            GuardError::Refused,
        );
    }

    #[test]
    fn duplicate_keys_keep_the_last_value_like_the_server() {
        // `JSON.parse` and serde_json agree: the last one wins, so the guard and the server see one method
        ok(r#"{"jsonrpc":"2.0","id":1,"method":"trust.grant","method":"config.get"}"#);
        err(
            r#"{"jsonrpc":"2.0","id":1,"method":"config.get","method":"trust.grant"}"#,
            GuardError::Refused,
        );
        ok(&format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"session.list","params":{{"cwd":"/etc","cwd":"{PROJ}"}}}}"#
        ));
        err(
            &format!(
                r#"{{"jsonrpc":"2.0","id":1,"method":"session.list","params":{{"cwd":"{PROJ}","cwd":"/etc"}}}}"#
            ),
            GuardError::Refused,
        );
        err(
            r#"{"jsonrpc":"2.0","id":1,"method":"session.setApproval","params":{"sessionId":"s","mode":"suggest","mode":"full-auto"}}"#,
            GuardError::Refused,
        );
    }

    #[test]
    fn cwd_must_match_an_allowed_folder_byte_for_byte() {
        let bad = [
            "/work/proj/",
            "/work/proj//",
            "//work/proj",
            "/work//proj",
            "/work/proj/.",
            "/work/./proj",
            "/work/proj/..",
            "/work/proj/../proj",
            "/work/other/../proj",
            "/work/proj/sub",
            "/work/pro",
            "/work",
            "/",
            "",
            " /work/proj",
            "/work/proj ",
            "/work/proj\n",
            "/work/proj\t",
            "/work/proj\u{0}",
            "/work/proj\u{0}/../../etc",
            "/work/proj\u{200b}",
            "\u{feff}/work/proj",
            "/WORK/proj",
            "/work/PROJ",
            "/Work/Proj",
            "/work/pr\u{43e}j",    // Cyrillic o
            "/work/proj\u{301}",   // combining accent
            "/work\u{2215}proj",   // division slash
            "/work/proj/\u{202e}", // bidi override
            "\\work\\proj",
            "work/proj",
            "proj",
            "./proj",
            "~/proj",
            "~",
            "file:///work/proj",
            "/work/other",
            "/work/OTHER DIR",
            "/work/other  dir",
            "/etc",
            "/etc/passwd",
            "/work/proj;/etc",
            "/work/proj:/etc",
        ];
        for method in [
            "session.start",
            "session.resume",
            "session.list",
            "trust.get",
            "config.get",
        ] {
            for cwd in bad {
                let params = if method == "session.resume" {
                    format!(r#"{{"cwd":{},"sessionId":"latest"}}"#, Value::from(cwd))
                } else {
                    cwd_params(&Value::from(cwd))
                };
                err(&req(method, &params), GuardError::Refused);
            }
            for good in [PROJ, OTHER] {
                let params = if method == "session.resume" {
                    format!(r#"{{"cwd":{},"sessionId":"latest"}}"#, Value::from(good))
                } else {
                    cwd_params(&Value::from(good))
                };
                ok(&req(method, &params));
            }
        }
    }

    #[test]
    fn cwd_of_the_wrong_type_or_missing_is_invalid() {
        for v in [
            "5",
            "null",
            "true",
            "[]",
            "[\"/work/proj\"]",
            "{}",
            "{\"a\":1}",
        ] {
            for method in ["session.start", "session.list", "trust.get", "config.get"] {
                err(
                    &req(method, &format!(r#"{{"cwd":{v}}}"#)),
                    GuardError::Invalid,
                );
            }
        }
        for method in [
            "session.start",
            "session.resume",
            "session.list",
            "trust.get",
        ] {
            err(&req(method, "{}"), GuardError::Invalid);
            err(
                &format!(r#"{{"jsonrpc":"2.0","id":1,"method":"{method}"}}"#),
                GuardError::Invalid,
            );
        }
    }

    #[test]
    fn a_cwd_on_any_other_method_is_checked_too() {
        err(
            &req(
                "session.send",
                r#"{"sessionId":"s","text":"x","cwd":"/etc"}"#,
            ),
            GuardError::Refused,
        );
        err(&req("shutdown", r#"{"cwd":"/etc"}"#), GuardError::Refused);
        ok(&req("shutdown", &cwd_params(&Value::from(PROJ))));
    }

    #[test]
    fn config_get_without_cwd_is_fine_with_a_bad_one_it_is_not() {
        ok(&req("config.get", "{}"));
        err(&req("config.get", r#"{"cwd":"/"}"#), GuardError::Refused);
    }

    #[test]
    fn no_picked_folder_means_no_cwd_passes() {
        let none = GuardCtx::default();
        for m in ["session.start", "session.list", "trust.get", "config.get"] {
            assert_eq!(
                check_write(&req(m, &cwd_params(&Value::from(PROJ))), &none),
                Err(GuardError::Refused)
            );
        }
        // a relative or empty entry in the list never matches anything
        let weak = GuardCtx {
            allowed_cwds: vec![PathBuf::from(""), PathBuf::from("proj"), PathBuf::from(".")],
        };
        for cwd in ["", "proj", "."] {
            assert_eq!(
                check_write(&req("session.list", &cwd_params(&Value::from(cwd))), &weak),
                Err(GuardError::Refused),
                "{cwd:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_alias_or_a_dot_dot_route_to_an_allowed_folder_is_refused() {
        let t = TmpDir::new("alias");
        let real = t.path().join("real");
        std::fs::create_dir(&real).unwrap();
        let alias = t.path().join("alias");
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let ctx = GuardCtx {
            allowed_cwds: vec![real.clone()],
        };
        let line = |p: &Path| {
            req(
                "session.list",
                &cwd_params(&Value::from(p.to_str().unwrap())),
            )
        };
        assert_eq!(check_write(&line(&real), &ctx), Ok(()));
        assert_eq!(check_write(&line(&alias), &ctx), Err(GuardError::Refused));
        assert_eq!(
            check_write(&line(&real.join("..").join("real")), &ctx),
            Err(GuardError::Refused)
        );
        assert_eq!(
            check_write(&line(&alias.join("..").join("real")), &ctx),
            Err(GuardError::Refused)
        );
        assert_eq!(
            check_write(&line(&PathBuf::from(format!("{}/", real.display()))), &ctx),
            Err(GuardError::Refused)
        );
    }

    #[test]
    fn full_auto_is_refused_everywhere_it_can_appear() {
        let sid = r#""sessionId":"s_aaaaaaaaaaaaaaaa""#;
        for mode in [
            "full-auto",
            "FULL-AUTO",
            "Full-Auto",
            "full-auto ",
            " full-auto",
            "full_auto",
            "fullauto",
            "full-auto\u{0}",
            "",
            "yolo",
            "suggest ",
            "Suggest",
            "auto_edit",
        ] {
            err(
                &req(
                    "session.setApproval",
                    &format!(r#"{{{sid},"mode":{}}}"#, Value::from(mode)),
                ),
                GuardError::Refused,
            );
            err(
                &req(
                    "session.start",
                    &format!(r#"{{"cwd":"{PROJ}","approvalMode":{}}}"#, Value::from(mode)),
                ),
                GuardError::Refused,
            );
            err(
                &req(
                    "session.resume",
                    &format!(
                        r#"{{"cwd":"{PROJ}","sessionId":"latest","approvalMode":{}}}"#,
                        Value::from(mode)
                    ),
                ),
                GuardError::Refused,
            );
        }
        // the confirmation flag never goes through, with or without the mode
        err(
            &req(
                "session.setApproval",
                &format!(r#"{{{sid},"mode":"full-auto","confirmFullAuto":true}}"#),
            ),
            GuardError::Refused,
        );
        err(
            &req(
                "session.setApproval",
                &format!(r#"{{{sid},"mode":"suggest","confirmFullAuto":true}}"#),
            ),
            GuardError::Refused,
        );
        err(
            &req(
                "session.start",
                &format!(r#"{{"cwd":"{PROJ}","confirmFullAuto":true}}"#),
            ),
            GuardError::Refused,
        );
        for bad in ["\"true\"", "1", "null", "[]"] {
            err(
                &req(
                    "session.setApproval",
                    &format!(r#"{{{sid},"mode":"suggest","confirmFullAuto":{bad}}}"#),
                ),
                GuardError::Invalid,
            );
        }
        // the two modes the screen offers pass, and so does a false flag
        for mode in ["suggest", "auto-edit"] {
            ok(&req(
                "session.setApproval",
                &format!(r#"{{{sid},"mode":"{mode}"}}"#),
            ));
            ok(&req(
                "session.setApproval",
                &format!(r#"{{{sid},"mode":"{mode}","confirmFullAuto":false}}"#),
            ));
            ok(&req(
                "session.start",
                &format!(r#"{{"cwd":"{PROJ}","approvalMode":"{mode}"}}"#),
            ));
            ok(&req(
                "session.resume",
                &format!(r#"{{"cwd":"{PROJ}","sessionId":"latest","approvalMode":"{mode}"}}"#),
            ));
        }
        ok(&req("session.start", &format!(r#"{{"cwd":"{PROJ}"}}"#)));
        // mode missing or of the wrong type
        err(
            &req("session.setApproval", &format!("{{{sid}}}")),
            GuardError::Invalid,
        );
        for bad in ["5", "null", "[]", "{}", "true"] {
            err(
                &req("session.setApproval", &format!(r#"{{{sid},"mode":{bad}}}"#)),
                GuardError::Invalid,
            );
        }
    }

    #[test]
    fn a_line_with_a_line_ending_is_invalid() {
        let base = minimal("session.interrupt");
        for bad in [
            format!("{base}\n"),
            format!("{base}\r\n"),
            format!("{base}\r"),
            format!("\n{base}"),
            format!("{base}\n{base}"),
            format!("{base}\r{base}"),
            base.replace("\"id\":1", "\"id\":1\n"),
        ] {
            err(&bad, GuardError::Invalid);
        }
        ok(&base);
    }

    #[test]
    fn not_json_or_not_one_json_object_is_invalid() {
        let good = minimal("session.interrupt");
        let cases = [
            "".to_string(),
            " ".to_string(),
            "\t".to_string(),
            "null".to_string(),
            "true".to_string(),
            "5".to_string(),
            "\"x\"".to_string(),
            "[]".to_string(),
            format!("[{good}]"),
            format!("[{good},{good}]"),
            "{".to_string(),
            "}".to_string(),
            "{}".to_string(),
            "{\"jsonrpc\":\"2.0\"".to_string(),
            format!("{good} {good}"),
            format!("{good}{good}"),
            format!("{good} x"),
            format!("{good},"),
            format!("\u{feff}{good}"),
            format!("{good}\u{0}"),
            format!("\u{0}{good}"),
            good.replace("\"sessionId\"", "'sessionId'"),
            good.replace("2.0", "2.0\u{0}"),
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"shutdown\",}".to_string(),
            "{\"jsonrpc\":\"2.0\",\"id\":01,\"method\":\"shutdown\"}".to_string(),
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"shut\tdown\"}".to_string(), // raw tab in a string
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"\\ud800\"}".to_string(), // lone surrogate
            "NaN".to_string(),
        ];
        for c in cases {
            err(&c, GuardError::Invalid);
        }
    }

    #[test]
    fn deeply_nested_input_is_invalid_and_does_not_overflow_the_stack() {
        let depth = 100_000;
        let deep = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"shutdown","params":{}{}}}"#,
            "[".repeat(depth),
            "]".repeat(depth)
        );
        assert!(deep.len() < MAX_LINE_BYTES_IN);
        err(&deep, GuardError::Invalid);
        let deep_obj = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"shutdown","params":{}1{}}}"#,
            r#"{"a":"#.repeat(depth),
            "}".repeat(depth)
        );
        err(&deep_obj, GuardError::Invalid);
    }

    #[test]
    fn jsonrpc_and_id_are_strict() {
        let m = r#""method":"shutdown""#;
        for bad in [
            format!(r#"{{"id":1,{m}}}"#),
            format!(r#"{{"jsonrpc":"1.0","id":1,{m}}}"#),
            format!(r#"{{"jsonrpc":2.0,"id":1,{m}}}"#),
            format!(r#"{{"jsonrpc":2,"id":1,{m}}}"#),
            format!(r#"{{"jsonrpc":null,"id":1,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0 ","id":1,{m}}}"#),
            format!(r#"{{"JSONRPC":"2.0","id":1,{m}}}"#),
            // ids
            format!(r#"{{"jsonrpc":"2.0",{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":null,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":-1,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":1.5,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":1e2,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":9007199254740992,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":18446744073709551616,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":true,{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":[1],{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":{{}},{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":"",{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":"a b",{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":"a\nb",{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":"<x>",{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":"\u00e9",{m}}}"#),
            format!(r#"{{"jsonrpc":"2.0","id":"{}",{m}}}"#, "a".repeat(65)),
        ] {
            err(&bad, GuardError::Invalid);
        }
        for good in ["0", "1", "9007199254740991", "\"a\"", "\"req:1.a-b_c\""] {
            ok(&format!(r#"{{"jsonrpc":"2.0","id":{good},{m}}}"#));
        }
        ok(&format!(
            r#"{{"jsonrpc":"2.0","id":"{}",{m}}}"#,
            "a".repeat(64)
        ));
    }

    #[test]
    fn request_shape_is_closed() {
        for bad in [
            r#"{"jsonrpc":"2.0","id":1,"method":5}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":null}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":["shutdown"]}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","params":null}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","params":[]}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","params":"x"}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","params":5}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","extra":1}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","result":{}}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"shutdown","error":{}}"#,
            r#"{"jsonrpc":"2.0","method":"shutdown"}"#,
        ] {
            err(bad, GuardError::Invalid);
        }
    }

    #[test]
    fn a_line_over_the_input_limit_is_too_large_and_the_limit_counts_bytes() {
        let shell = |pad: usize| {
            format!(
                r#"{{"jsonrpc":"2.0","id":1,"method":"session.interrupt","params":{{"sessionId":"s","pad":"{}"}}}}"#,
                "a".repeat(pad)
            )
        };
        let base = shell(0).len();
        let exact = shell(MAX_LINE_BYTES_IN - base);
        assert_eq!(exact.len(), MAX_LINE_BYTES_IN);
        ok(&exact);
        let over = shell(MAX_LINE_BYTES_IN - base + 1);
        assert_eq!(over.len(), MAX_LINE_BYTES_IN + 1);
        err(&over, GuardError::TooLarge);
        // over the limit wins over every other complaint
        err(&"x".repeat(MAX_LINE_BYTES_IN + 1), GuardError::TooLarge);
        err(
            &format!("{}\n", "x".repeat(MAX_LINE_BYTES_IN + 1)),
            GuardError::TooLarge,
        );
        err(
            &req(
                "trust.grant",
                &format!(r#"{{"p":"{}"}}"#, "a".repeat(MAX_LINE_BYTES_IN)),
            ),
            GuardError::TooLarge,
        );
        // bytes, not characters: 3-byte characters, fewer characters than the limit
        let wide = "あ".repeat(MAX_LINE_BYTES_IN / 3 + 1);
        assert!(wide.chars().count() < MAX_LINE_BYTES_IN);
        err(&wide, GuardError::TooLarge);
    }

    #[test]
    fn session_send_text_is_limited_in_bytes() {
        let send = |text: &str| {
            req(
                "session.send",
                &format!(
                    r#"{{"sessionId":"s_aaaaaaaaaaaaaaaa","text":{}}}"#,
                    Value::from(text)
                ),
            )
        };
        ok(&send(&"a".repeat(MAX_SEND_TEXT_BYTES)));
        err(
            &send(&"a".repeat(MAX_SEND_TEXT_BYTES + 1)),
            GuardError::TooLarge,
        );
        // 3-byte characters: under the limit in characters, over it in bytes
        let wide = "あ".repeat(MAX_SEND_TEXT_BYTES / 3 + 1);
        assert!(wide.chars().count() < MAX_SEND_TEXT_BYTES && wide.len() > MAX_SEND_TEXT_BYTES);
        err(&send(&wide), GuardError::TooLarge);
        ok(&send(&"あ".repeat(MAX_SEND_TEXT_BYTES / 3)));
        // a text the server would check for its type
        err(
            &req("session.send", r#"{"sessionId":"s","text":5}"#),
            GuardError::Invalid,
        );
        err(
            &req("session.send", r#"{"sessionId":"s"}"#),
            GuardError::Invalid,
        );
    }

    #[test]
    fn answers_to_the_server_carry_only_one_of_three_words() {
        for d in ["approve", "reject", "approve_always"] {
            ok(&resp(&format!(r#"{{"decision":"{d}"}}"#)));
            ok(&format!(
                r#"{{"jsonrpc":"2.0","id":"r:1","result":{{"decision":"{d}"}}}}"#
            ));
        }
        for bad in [
            r#"{"decision":"approve_all"}"#,
            r#"{"decision":"always"}"#,
            r#"{"decision":"allow"}"#,
            r#"{"decision":"denied"}"#,
            r#"{"decision":"APPROVE"}"#,
            r#"{"decision":"Approve"}"#,
            r#"{"decision":"approve "}"#,
            r#"{"decision":" approve"}"#,
            r#"{"decision":"approve\u0000"}"#,
            r#"{"decision":"approve,reject"}"#,
            r#"{"decision":"appr\u043eve"}"#,
            r#"{"decision":""}"#,
            r#"{"decision":null}"#,
            r#"{"decision":true}"#,
            r#"{"decision":1}"#,
            r#"{"decision":["approve"]}"#,
            r#"{"decision":{"a":"approve"}}"#,
            r#"{}"#,
            r#"{"Decision":"approve"}"#,
            r#"{"decision":"approve","trust":true}"#,
            r#"{"decision":"approve","approveAll":true}"#,
            r#"{"decision":"reject","decision2":"approve"}"#,
            r#"{"other":"approve"}"#,
        ] {
            err(&resp(bad), GuardError::Refused);
        }
        for bad in ["\"approve\"", "null", "5", "true", "[\"approve\"]", "[]"] {
            err(&resp(bad), GuardError::Invalid);
        }
        // a later duplicate wins, in the guard and in the server alike
        err(
            &resp(r#"{"decision":"approve","decision":"bogus"}"#),
            GuardError::Refused,
        );
        ok(&resp(r#"{"decision":"bogus","decision":"reject"}"#));
    }

    #[test]
    fn an_answer_has_no_room_for_anything_else() {
        for bad in [
            r#"{"jsonrpc":"2.0","id":1}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":{"decision":"approve"},"error":{"code":1,"message":"m"}}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":{"decision":"approve"},"extra":1}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":{"decision":"approve"},"params":{}}"#,
            r#"{"jsonrpc":"2.0","result":{"decision":"approve"}}"#,
            r#"{"jsonrpc":"2.0","id":null,"result":{"decision":"approve"}}"#,
            r#"{"jsonrpc":"2.0","id":-3,"result":{"decision":"approve"}}"#,
            r#"{"jsonrpc":"1.0","id":1,"result":{"decision":"approve"}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":"x","message":"m"}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1.5,"message":"m"}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{"message":"m"}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":5}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"m","extra":1}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":"m","data":5}}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":"x"}"#,
            r#"{"jsonrpc":"2.0","id":1,"error":null}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":null}"#,
        ] {
            err(bad, GuardError::Invalid);
        }
        ok(r#"{"jsonrpc":"2.0","id":4,"error":{"code":-32601,"message":"Method not found"}}"#);
        ok(
            r#"{"jsonrpc":"2.0","id":"x","error":{"code":-32602,"message":"m","data":{"code":"bad"}}}"#,
        );
        let long = "m".repeat(MAX_ERROR_MESSAGE_CHARS + 1);
        err(
            &format!(r#"{{"jsonrpc":"2.0","id":1,"error":{{"code":1,"message":"{long}"}}}}"#),
            GuardError::Invalid,
        );
    }

    #[test]
    fn error_codes_are_the_fixed_words() {
        assert_eq!(GuardError::Invalid.code(), "invalid");
        assert_eq!(GuardError::TooLarge.code(), "too_large");
        assert_eq!(GuardError::Refused.code(), "refused");
    }

    #[test]
    fn the_refused_methods_are_not_in_the_allow_list() {
        for m in ["trust.grant", "session.compact"] {
            assert!(!ALLOWED_METHODS.contains(&m));
        }
    }
}
