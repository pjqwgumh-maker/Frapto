// SPDX-License-Identifier: Apache-2.0
//! The environment the app-server child gets (pure, no I/O).
//!
//! Why an ALLOW list, when Relay's `relay_link::inherit_env` is a deny list:
//! 1. `inherit_env` drops two names (`FRAPTO_RELAY_URL`, `FRAPTO_RELAY_TOKEN`) and passes the rest, which
//!    is right for the relay sidecar (it never runs the person's commands) and wrong here.
//! 2. The app-server runs commands in the person's folder and can start MCP servers; what it inherits,
//!    they inherit. A deny list only blocks the names somebody thought of (`NODE_OPTIONS`, `LD_PRELOAD`,
//!    a provider key with a name nobody listed); an allow list blocks all of those by default.
//! 3. The child reads its own relay address and token from `relay.json`: Desktop never hands it one in
//!    the environment or the argv (D3), so `FRAPTO_RELAY_*` is dropped twice over (not allowed, and denied
//!    by name as a second check). That is NOT "the child cannot get the token": `relay.json` (found through
//!    `FRAPTO_HOME`, or through `HOME` / `XDG_*` when that is unset) is a file the child can read, and so can
//!    any command it runs; the CLI asks before a command touches it. The child needs it to call the relay.
//! 4. A proxy address with a login in it (`user:pass@host`) is not passed on; a proxy that needs one is not
//!    supported (docs/desktop.md).

use std::ffi::OsString;

/// The whole list (plan D3). `LC_*` is matched by prefix in [`is_allowed`]. Names compare ASCII
/// case-insensitively (`Path` on Windows, `https_proxy` on Unix).
pub const ALLOWED_NAMES: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "LANG",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SystemRoot",
    "ComSpec",
    "FRAPTO_HOME",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
];

/// The variable Rust adds so that an orphan can be found later (plan D4).
pub const CHILD_MARK_VAR: &str = "FRAPTO_CHILD_MARK";

/// Why the environment could not be built. The text of the bad value is never kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvError {
    /// The mark is not exactly 32 lowercase hexadecimal digits.
    BadMark,
}

/// A second, explicit check: names that must never reach the child, whatever the allow list says.
/// (Runtime loaders, Node's own switches, and every Frapto variable except `FRAPTO_HOME`.)
pub fn is_denied(name: &str) -> bool {
    let up = name.to_ascii_uppercase();
    up.starts_with("NODE_")
        || up == "NODE"
        || up.starts_with("LD_")
        || up.starts_with("DYLD_")
        || (up.starts_with("FRAPTO_") && up != "FRAPTO_HOME")
}

/// `LC_` followed by at least one of `A-Z0-9_` (a locale category such as `LC_ALL`).
fn is_locale(name: &str) -> bool {
    match name.strip_prefix("LC_") {
        Some(rest) => {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
        }
        None => false,
    }
}

/// Whether the allow list lets this name through.
pub fn is_allowed(name: &str) -> bool {
    if is_denied(name) {
        return false;
    }
    is_locale(name) || ALLOWED_NAMES.iter().any(|a| a.eq_ignore_ascii_case(name))
}

fn valid_mark(mark: &str) -> bool {
    mark.len() == 32 && mark.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A name or value the operating system could not carry anyway (empty name, `=`, NUL).
fn representable(key: &str, value: &str) -> bool {
    !key.is_empty() && !key.contains(['=', '\0']) && !value.contains('\0')
}

/// A proxy address that carries credentials (`user:pass@host`): the part before the first `/`, `?` or
/// `#` of what follows `://` (or of the whole value) holds an `@`. Such a value is not passed on: the
/// child and every command it runs could read it (the review's M-4; proxies that need a login are a
/// documented limit, see docs/desktop.md).
fn proxy_has_userinfo(value: &str) -> bool {
    let rest = value.split_once("://").map_or(value, |(_, r)| r);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    authority.contains('@')
}

fn is_proxy_address(name: &str) -> bool {
    name.eq_ignore_ascii_case("HTTPS_PROXY") || name.eq_ignore_ascii_case("HTTP_PROXY")
}

/// The child's environment: the allowed variables of `vars` (a later duplicate replaces an earlier
/// one) and then `FRAPTO_CHILD_MARK=<mark>` exactly once. A `FRAPTO_CHILD_MARK` already in `vars` is
/// dropped (it is not allowed), so an outer mark never leaks through. Where the system folds case
/// (Windows) `Path` and `PATH` are one variable and the last one wins; a proxy address with a login
/// in it is dropped.
pub fn build_env(
    vars: impl Iterator<Item = (String, String)>,
    mark: &str,
) -> Result<Vec<(OsString, OsString)>, EnvError> {
    build_env_on(vars, mark, cfg!(windows))
}

/// [`build_env`] with the platform's case rule given (so that both can be tested anywhere).
pub fn build_env_on(
    vars: impl Iterator<Item = (String, String)>,
    mark: &str,
    case_insensitive: bool,
) -> Result<Vec<(OsString, OsString)>, EnvError> {
    if !valid_mark(mark) {
        return Err(EnvError::BadMark);
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for (k, v) in vars {
        if !representable(&k, &v) || !is_allowed(&k) {
            continue;
        }
        if is_proxy_address(&k) && proxy_has_userinfo(&v) {
            continue;
        }
        let same = |ek: &str| {
            if case_insensitive {
                ek.eq_ignore_ascii_case(&k)
            } else {
                ek == k
            }
        };
        match out.iter_mut().find(|(ek, _)| same(ek)) {
            Some(slot) => *slot = (k, v),
            None => out.push((k, v)),
        }
    }
    out.push((CHILD_MARK_VAR.to_string(), mark.to_string()));
    Ok(out
        .into_iter()
        .map(|(k, v)| (OsString::from(k), OsString::from(v)))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const MARK: &str = "0123456789abcdef0123456789abcdef";

    fn vars(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn build(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        build_env(vars(pairs).into_iter(), MARK)
            .expect("valid mark")
            .into_iter()
            .map(|(k, v)| (k.into_string().unwrap(), v.into_string().unwrap()))
            .collect()
    }

    fn names(pairs: &[(&str, &str)]) -> Vec<String> {
        build(pairs).into_iter().map(|(k, _)| k).collect()
    }

    #[test]
    fn dangerous_and_unknown_names_never_pass() {
        let hostile = [
            "NODE_OPTIONS",
            "NODE_PATH",
            "NODE_EXTRA_CA_CERTS",
            "node_options",
            "Node_Options",
            "LD_PRELOAD",
            "LD_LIBRARY_PATH",
            "ld_preload",
            "DYLD_INSERT_LIBRARIES",
            "DYLD_LIBRARY_PATH",
            "dyld_insert_libraries",
            "FRAPTO_RELAY_TOKEN",
            "FRAPTO_RELAY_URL",
            "frapto_relay_token",
            "Frapto_Relay_Url",
            "FRAPTO_ANYTHING",
            "FRAPTO_HOMEX",
            "SECRET_X",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "GITHUB_TOKEN",
            "SSH_AUTH_SOCK",
            "SHELL",
            "BASH_ENV",
            "ENV",
            "PYTHONPATH",
            "PS4",
            "IFS",
        ];
        let input: Vec<(&str, &str)> = hostile.iter().map(|n| (*n, "leak-value")).collect();
        let got = build(&input);
        assert_eq!(got.len(), 1, "only the mark may remain: {got:?}");
        assert_eq!(got[0].0, CHILD_MARK_VAR);
        assert!(got.iter().all(|(_, v)| v != "leak-value"));
    }

    #[test]
    fn allowed_names_pass_with_their_values() {
        let input = [
            ("PATH", "/usr/bin:/bin"),
            ("HOME", "/home/u"),
            ("USERPROFILE", "C:\\Users\\u"),
            ("APPDATA", "a"),
            ("LOCALAPPDATA", "b"),
            ("XDG_CONFIG_HOME", "c"),
            ("XDG_DATA_HOME", "d"),
            ("XDG_STATE_HOME", "e"),
            ("XDG_CACHE_HOME", "f"),
            ("LANG", "ja_JP.UTF-8"),
            ("LC_ALL", "C"),
            ("LC_CTYPE", "en_US.UTF-8"),
            ("TMPDIR", "/tmp"),
            ("TEMP", "t"),
            ("TMP", "t"),
            ("SystemRoot", "C:\\Windows"),
            ("ComSpec", "cmd.exe"),
            ("FRAPTO_HOME", "/h"),
            ("HTTPS_PROXY", "http://p:1"),
            ("https_proxy", "http://p:2"),
            ("HTTP_PROXY", "http://p:3"),
            ("http_proxy", "http://p:4"),
            ("NO_PROXY", "localhost"),
            ("no_proxy", "localhost"),
        ];
        let got = build(&input);
        for (k, v) in input {
            assert!(
                got.iter().any(|(gk, gv)| gk == k && gv == v),
                "{k} must pass with its value"
            );
        }
        assert_eq!(got.len(), input.len() + 1, "inputs plus the mark");
    }

    #[test]
    fn locale_prefix_is_strict() {
        for bad in [
            "LC_", "LC_all", "LC_X Y", "LC_=", "LCALL", "LC-ALL", "xLC_ALL",
        ] {
            assert!(
                !names(&[(bad, "v")]).contains(&bad.to_string()),
                "{bad:?} must not pass"
            );
        }
        for ok in ["LC_ALL", "LC_MESSAGES", "LC_TIME", "LC_NUMERIC_2"] {
            assert!(names(&[(ok, "v")]).contains(&ok.to_string()));
        }
    }

    #[test]
    fn mark_is_added_exactly_once_and_a_foreign_mark_is_replaced() {
        let got = build(&[
            ("FRAPTO_CHILD_MARK", "ffffffffffffffffffffffffffffffff"),
            ("PATH", "/bin"),
            ("frapto_child_mark", "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"),
        ]);
        let marks: Vec<_> = got
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case(CHILD_MARK_VAR))
            .collect();
        assert_eq!(marks.len(), 1);
        assert_eq!(marks[0].1, MARK);
        assert_eq!(got.last().unwrap().0, CHILD_MARK_VAR);
    }

    #[test]
    fn mark_format_is_32_lowercase_hex_and_errors_never_panic() {
        let bad = [
            "",
            "0",
            "0123456789abcdef0123456789abcde",      // 31
            "0123456789abcdef0123456789abcdef0",    // 33
            "0123456789ABCDEF0123456789ABCDEF",     // upper
            "0123456789abcdef0123456789abcdeg",     // g
            "0123456789abcdef0123456789abcde ",     // space
            "0123456789abcdef0123456789abcde\n",    // newline
            "0123456789abcdef0123456789abcde\0",    // NUL
            "０123456789abcdef0123456789abcdef",    // fullwidth digit (3 bytes)
            "0123456789abcdef0123456789abcd\u{e9}", // multibyte, 32 bytes
            "../../../../../../../../../../../",
        ];
        for m in bad {
            assert_eq!(
                build_env(vars(&[("PATH", "/bin")]).into_iter(), m),
                Err(EnvError::BadMark),
                "{m:?}"
            );
        }
        assert!(build_env(std::iter::empty(), MARK).is_ok());
    }

    #[test]
    fn unrepresentable_entries_are_dropped_not_fatal() {
        let got = build(&[
            ("", "v"),
            ("A=B", "v"),
            ("PATH\0", "v"),
            ("HOME", "a\0b"),
            ("LANG", "C"),
        ]);
        assert_eq!(
            got,
            vec![
                ("LANG".to_string(), "C".to_string()),
                (CHILD_MARK_VAR.to_string(), MARK.to_string())
            ]
        );
    }

    #[test]
    fn a_later_duplicate_replaces_an_earlier_one() {
        let got = build(&[("PATH", "/first"), ("LANG", "C"), ("PATH", "/second")]);
        let paths: Vec<_> = got.iter().filter(|(k, _)| k == "PATH").collect();
        assert_eq!(paths.len(), 1);
        assert_eq!(paths[0].1, "/second");
    }

    #[test]
    fn no_secret_value_survives_even_under_an_allowed_looking_name() {
        // the relay token under names a sloppy filter might let through
        let got = build(&[
            ("FRAPTO_RELAY_TOKEN", "tok-123"),
            ("FRAPTO_RELAY_TOKEN ", "tok-123"),
            ("XFRAPTO_RELAY_TOKEN", "tok-123"),
            ("PATH", "/bin"),
        ]);
        assert!(got.iter().all(|(_, v)| !v.contains("tok-123")), "{got:?}");
    }

    #[test]
    fn the_allow_list_itself_contains_no_denied_name() {
        for n in ALLOWED_NAMES {
            assert!(!is_denied(n), "{n} is both allowed and denied");
            assert!(is_allowed(n), "{n} must be allowed");
        }
        for n in [
            "NODE_OPTIONS",
            "NODE_PATH",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "FRAPTO_RELAY_TOKEN",
            "FRAPTO_RELAY_URL",
            "FRAPTO_CHILD_MARK",
        ] {
            assert!(is_denied(n), "{n} must be denied by name");
            assert!(!is_allowed(n));
        }
        assert!(!is_denied("FRAPTO_HOME"));
    }

    #[test]
    fn order_is_input_order_with_the_mark_last() {
        let got = names(&[("LANG", "C"), ("PATH", "/b"), ("HOME", "/h")]);
        assert_eq!(got, ["LANG", "PATH", "HOME", CHILD_MARK_VAR]);
    }

    fn build_on(pairs: &[(&str, &str)], case_insensitive: bool) -> Vec<(String, String)> {
        build_env_on(vars(pairs).into_iter(), MARK, case_insensitive)
            .expect("valid mark")
            .into_iter()
            .map(|(k, v)| (k.into_string().unwrap(), v.into_string().unwrap()))
            .collect()
    }

    #[test]
    fn names_that_differ_only_in_case_are_one_variable_where_the_system_folds_case() {
        let pairs = [("Path", "C:\\a"), ("PATH", "C:\\b"), ("path", "C:\\c")];
        let win = build_on(&pairs, true);
        let paths: Vec<_> = win
            .iter()
            .filter(|(k, _)| k.eq_ignore_ascii_case("path"))
            .collect();
        assert_eq!(paths.len(), 1, "{win:?}");
        assert_eq!(paths[0].1, "C:\\c", "the last one wins");
        // Unix keeps them apart (they are different variables there)
        let unix = build_on(&pairs, false);
        assert_eq!(
            unix.iter()
                .filter(|(k, _)| k.eq_ignore_ascii_case("path"))
                .count(),
            3
        );
    }

    #[test]
    fn a_proxy_address_with_credentials_is_not_passed_on() {
        for bad in [
            "http://user:secret@proxy.corp:8080",
            "http://user@proxy.corp:8080/",
            "user:secret@proxy.corp:8080",
            "https://u:p%40ss@proxy.corp",
            "http://:token@proxy.corp",
        ] {
            for name in ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"] {
                assert_eq!(
                    names(&[(name, bad)]),
                    vec![CHILD_MARK_VAR.to_string()],
                    "{name}={bad}"
                );
            }
        }
        for good in [
            "http://proxy.corp:8080",
            "proxy.corp:8080",
            "http://proxy.corp:8080/path@notuserinfo",
            "http://proxy.corp:8080?x=a@b",
        ] {
            assert_eq!(
                names(&[("HTTPS_PROXY", good)]),
                vec!["HTTPS_PROXY".to_string(), CHILD_MARK_VAR.to_string()],
                "{good}"
            );
        }
        // NO_PROXY is a list of hosts, not an address with credentials
        assert_eq!(
            names(&[("NO_PROXY", "a@b")]),
            vec!["NO_PROXY".to_string(), CHILD_MARK_VAR.to_string()]
        );
    }
}
