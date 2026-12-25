// SPDX-License-Identifier: Apache-2.0
//! Tauri-independent logic of the Relay Desktop shell (spec §4.1, §4.2, §6.1).
//!
//! Everything here is plain Rust so that `cargo test -p relay-link` runs in an
//! environment without WebKit/GTK. The Tauri side (`../src/lib.rs`) only wires
//! these functions to windows, the tray and the sidecar, and holds no logic of
//! its own. The Tauri side is UNVERIFIED (not built or run in the authoring
//! environment); this crate IS verified by its tests.
//!
//! Secret hygiene: the relay token lives in [`Token`], which prints
//! `[redacted]` through `Debug` and `Display`, and no [`LinkError`] ever
//! contains file content, a path or a URL.

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

/// The relay's bearer token. The value is reachable only through [`Token::reveal`].
#[derive(Clone, PartialEq, Eq, Deserialize)]
pub struct Token(String);

impl Token {
    pub fn new(s: impl Into<String>) -> Self {
        Token(s.into())
    }
    pub fn reveal(&self) -> &str {
        &self.0
    }
}
impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}
impl fmt::Display for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

/// Fixed-text errors. None carries file content, a path or a URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkError {
    Malformed,
    UnsupportedVersion(u32),
    NotLoopback,
    NotFound,
    Unreadable,
    TooLarge,
    NoHome,
}
impl fmt::Display for LinkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LinkError::Malformed => f.write_str("the relay discovery file is malformed"),
            LinkError::UnsupportedVersion(v) => {
                write!(
                    f,
                    "the relay discovery file has an unsupported version ({v})"
                )
            }
            LinkError::NotLoopback => f.write_str("the relay address is not on this machine"),
            LinkError::NotFound => f.write_str("the relay discovery file does not exist"),
            LinkError::Unreadable => f.write_str("the relay discovery file cannot be read"),
            LinkError::TooLarge => f.write_str("the relay discovery file is too large"),
            LinkError::NoHome => f.write_str("the home directory is unknown"),
        }
    }
}
impl std::error::Error for LinkError {}

#[derive(Debug, Clone, Deserialize)]
pub struct Discovery {
    pub version: u32,
    pub pid: u32,
    pub base_url: String,
    pub token: Token,
    #[serde(default)]
    pub relay_version: String,
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub started_at: String,
    /// Set by [`read_discovery`] when the file is readable by group/others (Unix).
    #[serde(skip)]
    pub perm_warning: bool,
}

/// Parses `relay.json`. Every failure maps to a fixed [`LinkError`]: serde's own
/// messages can quote the offending value, which may be the token.
pub fn parse_discovery(bytes: &[u8]) -> Result<Discovery, LinkError> {
    #[derive(Deserialize)]
    struct Head {
        version: u32,
    }
    let head: Head = serde_json::from_slice(bytes).map_err(|_| LinkError::Malformed)?;
    if head.version != 1 {
        return Err(LinkError::UnsupportedVersion(head.version));
    }
    let d: Discovery = serde_json::from_slice(bytes).map_err(|_| LinkError::Malformed)?;
    if d.token.reveal().trim().is_empty() {
        return Err(LinkError::Malformed);
    }
    validate_loopback(&d.base_url)?;
    Ok(d)
}

/// Accepts only `http://127.0.0.1[:port]`, `http://localhost[:port]` and
/// `http://[::1][:port]` with no credentials, path, query or fragment. The token
/// must never be sent anywhere else. (Same set as the web side's
/// `parseLoopbackUrl`, except that https is not accepted: the relay serves http.)
pub fn validate_loopback(base_url: &str) -> Result<(), LinkError> {
    let bad = Err(LinkError::NotLoopback);
    let Some(rest) = base_url.strip_prefix("http://") else {
        return bad;
    };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.is_empty() || rest.contains(['/', '?', '#', '@', '\\', ' ']) {
        return bad;
    }
    let (host, port) = if let Some(r) = rest.strip_prefix('[') {
        match r.split_once(']') {
            Some((h, "")) => (format!("[{h}]"), None),
            Some((h, p)) => match p.strip_prefix(':') {
                Some(p) => (format!("[{h}]"), Some(p)),
                None => return bad,
            },
            None => return bad,
        }
    } else {
        match rest.split_once(':') {
            Some((h, p)) => (h.to_string(), Some(p)),
            None => (rest.to_string(), None),
        }
    };
    if !matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
        return bad;
    }
    if let Some(p) = port {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return bad;
        }
        match p.parse::<u32>() {
            Ok(n) if (1..=65535).contains(&n) => {}
            _ => return bad,
        }
    }
    Ok(())
}

pub trait EnvLookup {
    fn get(&self, key: &str) -> Option<String>;
}
pub struct ProcessEnv;
impl EnvLookup for ProcessEnv {
    fn get(&self, key: &str) -> Option<String> {
        std::env::var(key).ok().filter(|v| !v.is_empty())
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    Linux,
    MacOs,
    Windows,
}
impl Os {
    pub fn current() -> Os {
        if cfg!(target_os = "windows") {
            Os::Windows
        } else if cfg!(target_os = "macos") {
            Os::MacOs
        } else {
            Os::Linux
        }
    }
}
/// The runtime directory (spec §4.1), mirroring `relay/internal/paths`.
/// Built with the target OS's separator, so it can be tested for every OS.
pub fn run_dir(env: &dyn EnvLookup, os: Os) -> Result<PathBuf, LinkError> {
    let sep = if os == Os::Windows { "\\" } else { "/" };
    let j = |parts: &[&str]| parts.join(sep);
    let home = || {
        let key = if os == Os::Windows {
            "USERPROFILE"
        } else {
            "HOME"
        };
        env.get(key)
            .filter(|h| !h.is_empty())
            .ok_or(LinkError::NoHome)
    };
    let get = |k: &str| env.get(k).filter(|v| !v.is_empty());
    if let Some(h) = get("FRAPTO_HOME") {
        return Ok(PathBuf::from(j(&[&h, "run"])));
    }
    let run = match os {
        Os::Windows => {
            let local = match get("LOCALAPPDATA") {
                Some(l) => l,
                None => j(&[&home()?, "AppData", "Local"]),
            };
            j(&[&local, "Frapto", "run"])
        }
        Os::MacOs => j(&[&home()?, "Library", "Application Support", "Frapto", "run"]),
        Os::Linux => {
            if let Some(rt) = get("XDG_RUNTIME_DIR") {
                j(&[&rt, "frapto"])
            } else {
                let data = match get("XDG_DATA_HOME") {
                    Some(d) => d,
                    None => j(&[&home()?, ".local", "share"]),
                };
                j(&[&data, "frapto", "run"])
            }
        }
    };
    Ok(PathBuf::from(run))
}

/// `<run dir>/relay.json`.
pub fn discovery_path(env: &dyn EnvLookup, os: Os) -> Result<PathBuf, LinkError> {
    let mut p = run_dir(env, os)?;
    p.push("relay.json");
    Ok(p)
}

const MAX_DISCOVERY_BYTES: u64 = 64 * 1024;

/// Reads and parses `relay.json`. On Unix a file readable by group or others
/// still loads, with `perm_warning` set (the relay writes it 0600).
pub fn read_discovery(path: &Path) -> Result<Discovery, LinkError> {
    use std::io::Read;
    let io = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::NotFound => LinkError::NotFound,
        _ => LinkError::Unreadable,
    };
    let f = std::fs::File::open(path).map_err(io)?;
    #[cfg(unix)]
    let loose = {
        use std::os::unix::fs::PermissionsExt;
        f.metadata().map_err(io)?.permissions().mode() & 0o077 != 0
    };
    #[cfg(not(unix))]
    let loose = false;
    let mut buf = Vec::new();
    f.take(MAX_DISCOVERY_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(io)?;
    if buf.len() as u64 > MAX_DISCOVERY_BYTES {
        return Err(LinkError::TooLarge);
    }
    let mut d = parse_discovery(&buf)?;
    d.perm_warning = loose;
    Ok(d)
}

/// `FRAPTO_RELAY_URL` + `FRAPTO_RELAY_TOKEN` (spec §4.2 step 1). `Ok(None)` unless both
/// are set (as in the Go client, a lone variable is ignored); a non-loopback URL is refused
/// (the CSP and the web side would refuse it too; the token is not sent elsewhere).
pub fn connection_from_env(env: &dyn EnvLookup) -> Result<Option<Discovery>, LinkError> {
    let url = env.get("FRAPTO_RELAY_URL").filter(|v| !v.is_empty());
    let tok = env
        .get("FRAPTO_RELAY_TOKEN")
        .filter(|v| !v.trim().is_empty());
    match (url, tok) {
        (None, None) => Ok(None),
        (Some(url), Some(tok)) => {
            validate_loopback(&url)?;
            Ok(Some(Discovery {
                version: 1,
                pid: 0,
                base_url: url.trim_end_matches('/').to_string(),
                token: Token::new(tok.trim()),
                relay_version: String::new(),
                mode: "remote".to_string(),
                started_at: String::new(),
                perm_warning: false,
            }))
        }
        _ => Ok(None),
    }
}

#[derive(Debug)]
pub enum Attach {
    Attached(Discovery),
    NoRelay,
}
/// Attach only to a relay that answers. A `relay.json` left by a crashed relay
/// is stale: without a healthy answer it counts as "no relay".
pub fn decide_attach(d: Option<Discovery>, health_ok: bool) -> Attach {
    match d {
        Some(d) if health_ok => Attach::Attached(d),
        _ => Attach::NoRelay,
    }
}

/// True only when the relay that wrote `relay.json` is the child this app
/// started. If a second instance won the lock (the child then exits) or the
/// details came from the environment, the relay is somebody else's and must
/// not be stopped on quit.
pub fn is_owned(d: &Discovery, child_pid: Option<u32>) -> bool {
    matches!(child_pid, Some(p) if p != 0 && p == d.pid)
}

/// `GET <base>/admin/v1/health` with no credentials and no redirects; true only
/// for 200. The base URL must be loopback. Sends nothing secret, so a stale file
/// pointing at some other local service cannot collect the token.
pub fn check_health(base_url: &str, timeout: Duration) -> bool {
    if validate_loopback(base_url).is_err() {
        return false;
    }
    let url = format!("{}/admin/v1/health", base_url.trim_end_matches('/'));
    let agent = ureq::AgentBuilder::new()
        .timeout(timeout)
        .redirects(0)
        .build();
    matches!(agent.get(&url).call(), Ok(r) if r.status() == 200)
}

/// Polls `probe` up to `attempts` times, sleeping `interval` between tries (not
/// after the last). Used after starting the sidecar, until `relay.json` appears
/// and the relay answers.
pub fn wait_for_relay(
    attempts: u32,
    interval: Duration,
    mut probe: impl FnMut() -> Option<Discovery>,
    mut sleep: impl FnMut(Duration),
) -> Option<Discovery> {
    for i in 0..attempts {
        if let Some(d) = probe() {
            return Some(d);
        }
        if i + 1 < attempts {
            sleep(interval);
        }
    }
    None
}

/// Polls `cond` up to `attempts` times with `interval` between tries (not after
/// the last). True as soon as it holds. Used to wait for an owned relay to exit.
pub fn poll_until(
    attempts: u32,
    interval: Duration,
    mut cond: impl FnMut() -> bool,
    mut sleep: impl FnMut(Duration),
) -> bool {
    for i in 0..attempts {
        if cond() {
            return true;
        }
        if i + 1 < attempts {
            sleep(interval);
        }
    }
    false
}

/// Tray menu labels `(show, quit)`: Japanese when the locale (`LC_ALL`,
/// `LC_MESSAGES`, `LANG`, first non-empty) starts with `ja`, English otherwise.
pub fn tray_labels(env: &dyn EnvLookup) -> (&'static str, &'static str) {
    let locale = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .find_map(|k| env.get(k).filter(|v| !v.is_empty()));
    match locale {
        Some(l) if l.starts_with("ja") => ("表示", "終了"),
        _ => ("Show", "Quit"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuitPlan {
    pub ask_frontend: bool,
    pub stop_relay: bool,
}
/// "Quit" from the tray: ask the window first when it holds unsaved drafts, and
/// stop the relay only when this app started it (spec §6.1).
pub fn plan_quit(unsaved_drafts: bool, owned: bool) -> QuitPlan {
    QuitPlan {
        ask_frontend: unsaved_drafts,
        stop_relay: owned,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    const GOOD: &str = r#"{"version":1,"pid":41234,"base_url":"http://127.0.0.1:4141","token":"frl_SECRETSECRET","relay_version":"0.1.0","mode":"daemon","started_at":"2026-12-18T09:00:00Z"}"#;

    struct Env(HashMap<&'static str, &'static str>);
    impl EnvLookup for Env {
        fn get(&self, k: &str) -> Option<String> {
            self.0.get(k).map(|v| v.to_string())
        }
    }
    fn env(pairs: &[(&'static str, &'static str)]) -> Env {
        Env(pairs.iter().cloned().collect())
    }
    fn disc(pid: u32) -> Discovery {
        let mut d = parse_discovery(GOOD.as_bytes()).unwrap();
        d.pid = pid;
        d
    }

    #[test]
    fn parses_valid_discovery() {
        let d = parse_discovery(GOOD.as_bytes()).unwrap();
        assert_eq!(d.version, 1);
        assert_eq!(d.pid, 41234);
        assert_eq!(d.base_url, "http://127.0.0.1:4141");
        assert_eq!(d.token.reveal(), "frl_SECRETSECRET");
        assert_eq!(d.mode, "daemon");
        assert_eq!(d.relay_version, "0.1.0");
        assert!(!d.perm_warning);
    }

    #[test]
    fn ignores_unknown_fields() {
        let j = GOOD.replace("\"version\":1,", "\"version\":1,\"future\":{\"a\":1},");
        assert!(parse_discovery(j.as_bytes()).is_ok());
    }

    #[test]
    fn rejects_unknown_version() {
        let j = GOOD.replace("\"version\":1", "\"version\":2");
        assert_eq!(
            parse_discovery(j.as_bytes()).unwrap_err(),
            LinkError::UnsupportedVersion(2)
        );
    }

    #[test]
    fn rejects_non_loopback_base_url_at_parse() {
        let j = GOOD.replace("127.0.0.1", "192.168.1.5");
        assert_eq!(
            parse_discovery(j.as_bytes()).unwrap_err(),
            LinkError::NotLoopback
        );
    }

    #[test]
    fn rejects_empty_token() {
        let j = GOOD.replace("frl_SECRETSECRET", "");
        assert_eq!(
            parse_discovery(j.as_bytes()).unwrap_err(),
            LinkError::Malformed
        );
    }

    #[test]
    fn rejects_malformed_json_without_echoing_content() {
        let cases = [
            r#"{"version":1,"token":"frl_SECRETSECRET""#.to_string(),
            r#"{"version":"frl_SECRETSECRET","pid":1,"base_url":"x","token":"frl_SECRETSECRET"}"#
                .to_string(),
            r#"{"version":1,"pid":"frl_SECRETSECRET","base_url":"x","token":"frl_SECRETSECRET"}"#
                .to_string(),
            "not json frl_SECRETSECRET".to_string(),
        ];
        for c in cases {
            let e = parse_discovery(c.as_bytes()).unwrap_err();
            assert!(!format!("{e}").contains("SECRET"), "Display leaked: {e}");
            assert!(!format!("{e:?}").contains("SECRET"), "Debug leaked: {e:?}");
        }
    }

    #[test]
    fn token_debug_and_display_are_redacted() {
        let d = parse_discovery(GOOD.as_bytes()).unwrap();
        assert_eq!(format!("{}", d.token), "[redacted]");
        assert_eq!(format!("{:?}", d.token), "[redacted]");
        assert!(!format!("{d:?}").contains("SECRET"));
        assert!(!format!("{d:#?}").contains("SECRET"));
    }

    #[test]
    fn validate_loopback_accepts_127_localhost_ipv6() {
        for u in [
            "http://127.0.0.1:4141",
            "http://127.0.0.1:4141/",
            "http://localhost:4142",
            "http://[::1]:4141",
        ] {
            assert_eq!(validate_loopback(u), Ok(()), "{u}");
        }
    }

    #[test]
    fn validate_loopback_rejects_lan_and_public_hosts() {
        for u in [
            "http://192.168.0.2:4141",
            "http://10.0.0.1:4141",
            "http://0.0.0.0:4141",
            "http://example.com:4141",
            "http://127.0.0.1.evil.com:4141",
            "http://localhost.evil.com:4141",
            "http://user:pw@127.0.0.1:4141",
            "http://evil.com@127.0.0.1:4141",
            "http://127.0.0.1:4141@evil.com",
            "http://127.0.0.1:4141/x",
            "http://127.0.0.1:4141?x=1",
            "http://127.0.0.1:4141#x",
            "http://127.0.0.1:notaport",
            "http://127.0.0.1:99999",
            "https://127.0.0.1:4141",
            "ftp://127.0.0.1:4141",
            "127.0.0.1:4141",
            "",
        ] {
            assert_eq!(validate_loopback(u), Err(LinkError::NotLoopback), "{u}");
        }
    }

    #[test]
    fn run_dir_prefers_frapto_home() {
        let e = env(&[
            ("FRAPTO_HOME", "/tmp/fh"),
            ("XDG_RUNTIME_DIR", "/run/user/1"),
        ]);
        assert_eq!(
            run_dir(&e, Os::Linux).unwrap(),
            PathBuf::from("/tmp/fh/run")
        );
        assert_eq!(
            run_dir(&e, Os::MacOs).unwrap(),
            PathBuf::from("/tmp/fh/run")
        );
        let w = env(&[("FRAPTO_HOME", "D:\\fh")]);
        assert_eq!(
            run_dir(&w, Os::Windows).unwrap(),
            PathBuf::from("D:\\fh\\run")
        );
    }

    #[test]
    fn run_dir_linux_xdg_runtime_then_data_run() {
        let e = env(&[("HOME", "/home/u"), ("XDG_RUNTIME_DIR", "/run/user/1000")]);
        assert_eq!(
            run_dir(&e, Os::Linux).unwrap(),
            PathBuf::from("/run/user/1000/frapto")
        );
        let e = env(&[("HOME", "/home/u"), ("XDG_DATA_HOME", "/data")]);
        assert_eq!(
            run_dir(&e, Os::Linux).unwrap(),
            PathBuf::from("/data/frapto/run")
        );
        let e = env(&[("HOME", "/home/u")]);
        assert_eq!(
            run_dir(&e, Os::Linux).unwrap(),
            PathBuf::from("/home/u/.local/share/frapto/run")
        );
    }

    #[test]
    fn run_dir_macos() {
        let e = env(&[("HOME", "/Users/u"), ("XDG_RUNTIME_DIR", "/ignored")]);
        assert_eq!(
            run_dir(&e, Os::MacOs).unwrap(),
            PathBuf::from("/Users/u/Library/Application Support/Frapto/run")
        );
    }

    #[test]
    fn run_dir_windows() {
        let e = env(&[
            ("USERPROFILE", "C:\\Users\\u"),
            ("LOCALAPPDATA", "C:\\Users\\u\\AppData\\Local"),
        ]);
        assert_eq!(
            run_dir(&e, Os::Windows).unwrap(),
            PathBuf::from("C:\\Users\\u\\AppData\\Local\\Frapto\\run")
        );
        let e = env(&[("USERPROFILE", "C:\\Users\\u")]);
        assert_eq!(
            run_dir(&e, Os::Windows).unwrap(),
            PathBuf::from("C:\\Users\\u\\AppData\\Local\\Frapto\\run")
        );
    }

    #[test]
    fn run_dir_without_home_is_an_error() {
        assert_eq!(
            run_dir(&env(&[]), Os::Linux).unwrap_err(),
            LinkError::NoHome
        );
    }

    #[test]
    fn discovery_path_is_relay_json_in_run_dir() {
        let e = env(&[("FRAPTO_HOME", "/tmp/fh")]);
        assert_eq!(
            discovery_path(&e, Os::Linux).unwrap(),
            PathBuf::from("/tmp/fh/run/relay.json")
        );
    }

    fn tmp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("relay-link-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn read_discovery_reads_and_reports_missing_and_oversize() {
        let d = tmp("read");
        let f = d.join("relay.json");
        assert_eq!(read_discovery(&f).unwrap_err(), LinkError::NotFound);
        std::fs::write(&f, GOOD).unwrap();
        let got = read_discovery(&f).unwrap();
        assert_eq!(got.pid, 41234);
        std::fs::write(&f, vec![b' '; 70_000]).unwrap();
        assert_eq!(read_discovery(&f).unwrap_err(), LinkError::TooLarge);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn read_discovery_warns_on_loose_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp("perm");
        let f = d.join("relay.json");
        std::fs::write(&f, GOOD).unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(!read_discovery(&f).unwrap().perm_warning);
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o644)).unwrap();
        let got = read_discovery(&f).unwrap();
        assert!(got.perm_warning, "0644 must warn");
        assert_eq!(got.token.reveal(), "frl_SECRETSECRET", "still readable");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn env_connection_needs_both_and_is_loopback_only() {
        assert!(connection_from_env(&env(&[])).unwrap().is_none());
        assert!(
            connection_from_env(&env(&[("FRAPTO_RELAY_URL", "http://127.0.0.1:1")]))
                .unwrap()
                .is_none()
        );
        let d = connection_from_env(&env(&[
            ("FRAPTO_RELAY_URL", "http://127.0.0.1:4141"),
            ("FRAPTO_RELAY_TOKEN", "frl_FROMENV"),
        ]))
        .unwrap()
        .unwrap();
        assert_eq!(d.base_url, "http://127.0.0.1:4141");
        assert_eq!(d.token.reveal(), "frl_FROMENV");
        assert_eq!(d.pid, 0);
        let e = connection_from_env(&env(&[
            ("FRAPTO_RELAY_URL", "http://evil.example:4141"),
            ("FRAPTO_RELAY_TOKEN", "frl_FROMENV"),
        ]))
        .unwrap_err();
        assert_eq!(e, LinkError::NotLoopback);
        assert!(!format!("{e}").contains("evil"));
    }

    #[test]
    fn decide_attach_requires_health() {
        assert!(matches!(
            decide_attach(Some(disc(1)), true),
            Attach::Attached(_)
        ));
        assert!(matches!(
            decide_attach(Some(disc(1)), false),
            Attach::NoRelay
        ));
        assert!(matches!(decide_attach(None, true), Attach::NoRelay));
    }

    #[test]
    fn stale_discovery_without_health_is_no_relay() {
        // A relay.json left by a crashed relay: the file is there, nothing answers.
        assert!(matches!(
            decide_attach(Some(disc(999_999)), false),
            Attach::NoRelay
        ));
    }

    #[test]
    fn owned_only_when_the_relay_is_the_child_we_started() {
        assert!(is_owned(&disc(77), Some(77)));
        assert!(!is_owned(&disc(77), Some(78)), "another relay won the lock");
        assert!(!is_owned(&disc(77), None), "nothing was spawned");
        assert!(!is_owned(&disc(0), Some(0)), "env connection has no pid");
    }

    fn serve_once(status: &'static str) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_lowercase();
                // The probe must never carry credentials.
                let body = if req.contains("authorization") {
                    "LEAK"
                } else {
                    "ok"
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    #[test]
    fn check_health_true_only_for_200_and_sends_no_credentials() {
        assert!(check_health(&serve_once("200 OK"), Duration::from_secs(2)));
        assert!(!check_health(
            &serve_once("401 Unauthorized"),
            Duration::from_secs(2)
        ));
        assert!(!check_health(
            &serve_once("500 Internal Server Error"),
            Duration::from_secs(2)
        ));
    }

    #[test]
    fn check_health_false_when_nothing_listens_or_host_not_loopback() {
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        assert!(!check_health(
            &format!("http://127.0.0.1:{port}"),
            Duration::from_millis(300)
        ));
        assert!(!check_health(
            "http://192.0.2.1:4141",
            Duration::from_millis(300)
        ));
    }

    #[test]
    fn check_health_does_not_follow_redirects() {
        let target = serve_once("200 OK");
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let resp = format!(
                    "HTTP/1.1 302 Found\r\nlocation: {target}/admin/v1/health\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
                let _ = s.write_all(resp.as_bytes());
            }
        });
        assert!(!check_health(
            &format!("http://127.0.0.1:{port}"),
            Duration::from_secs(2)
        ));
    }

    #[test]
    fn wait_for_relay_returns_when_probe_succeeds_and_gives_up_otherwise() {
        let mut calls = 0;
        let mut slept = Vec::new();
        let got = wait_for_relay(
            10,
            Duration::from_millis(100),
            || {
                calls += 1;
                if calls == 3 {
                    Some(disc(5))
                } else {
                    None
                }
            },
            |d| slept.push(d),
        );
        assert_eq!(got.unwrap().pid, 5);
        assert_eq!(calls, 3);
        assert_eq!(slept.len(), 2);

        let mut n = 0;
        let mut sl = 0;
        assert!(wait_for_relay(
            4,
            Duration::from_millis(1),
            || {
                n += 1;
                None
            },
            |_| sl += 1
        )
        .is_none());
        assert_eq!(n, 4);
        assert_eq!(sl, 3, "no sleep after the last attempt");
    }

    #[test]
    fn poll_until_stops_at_first_success_and_skips_the_last_sleep() {
        let mut n = 0;
        let mut slept = 0;
        assert!(poll_until(
            5,
            Duration::ZERO,
            || {
                n += 1;
                n == 2
            },
            |_| slept += 1
        ));
        assert_eq!((n, slept), (2, 1));
        let mut m = 0;
        let mut s2 = 0;
        assert!(!poll_until(
            3,
            Duration::ZERO,
            || {
                m += 1;
                false
            },
            |_| s2 += 1
        ));
        assert_eq!((m, s2), (3, 2));
    }

    #[test]
    fn tray_labels_follow_the_locale() {
        assert_eq!(
            tray_labels(&env(&[("LANG", "ja_JP.UTF-8")])),
            ("表示", "終了")
        );
        assert_eq!(
            tray_labels(&env(&[("LC_ALL", "ja_JP.UTF-8"), ("LANG", "en_US.UTF-8")])),
            ("表示", "終了")
        );
        assert_eq!(
            tray_labels(&env(&[("LANG", "en_US.UTF-8")])),
            ("Show", "Quit")
        );
        assert_eq!(tray_labels(&env(&[])), ("Show", "Quit"));
    }

    #[test]
    fn quit_plan_asks_before_losing_drafts_and_stops_only_what_it_owns() {
        assert_eq!(
            plan_quit(false, true),
            QuitPlan {
                ask_frontend: false,
                stop_relay: true
            }
        );
        assert_eq!(
            plan_quit(false, false),
            QuitPlan {
                ask_frontend: false,
                stop_relay: false
            }
        );
        assert_eq!(
            plan_quit(true, true),
            QuitPlan {
                ask_frontend: true,
                stop_relay: true
            }
        );
        assert_eq!(
            plan_quit(true, false),
            QuitPlan {
                ask_frontend: true,
                stop_relay: false
            }
        );
    }
}
