// SPDX-License-Identifier: Apache-2.0
//! Is there a Node.js the app-server can run on (plan D5)? The bundled `frapto.mjs` needs Node 22.12 or
//! newer. This module finds `node` on `PATH`, asks it for its version with a fixed argument list, and says
//! yes or no. It never starts the app-server, and a missing, old or silent Node is a plain `ok: false`
//! (the page shows the gate screen; nothing is tried).
//!
//! Hygiene: the probe runs `node --version` with no shell, a cleared environment filtered through the same
//! allowlist as the app-server child (no `NODE_OPTIONS`, no `LD_PRELOAD`, no relay variable), stdin and
//! stderr closed, at most 64 bytes of output read and at most 3 seconds waited. Only absolute `PATH`
//! entries count: a relative entry (or an empty one, which means "here") would run a program out of the
//! folder the app happens to be in. The version text itself never leaves this module: the page gets
//! `{ ok, major? }`.

use std::ffi::OsStr;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::appserver_env::is_allowed;

/// The oldest Node the bundled CLI supports: 22.12.
pub const MIN_MAJOR: u32 = 22;
pub const MIN_MINOR: u32 = 12;
/// `node --version` prints a few bytes; anything longer than this is not a version.
pub const MAX_VERSION_BYTES: usize = 64;
/// How long `node --version` may take.
pub const VERSION_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeVersion {
    pub major: u32,
    pub minor: u32,
    pub patch: u32,
}

/// `v<major>.<minor>.<patch>` and nothing else (one trailing line break is allowed): digits only, no leading
/// zeros, at most six digits a part, at most 64 bytes. A pre-release tag (`-rc.1`) is not a release: `None`.
pub fn parse_node_version(out: &[u8]) -> Option<NodeVersion> {
    if out.len() > MAX_VERSION_BYTES {
        return None;
    }
    let body = out
        .strip_suffix(b"\r\n")
        .or_else(|| out.strip_suffix(b"\n"))
        .unwrap_or(out);
    let rest = body.strip_prefix(b"v")?;
    let mut parts = rest.split(|b| *b == b'.');
    let mut num = || -> Option<u32> {
        let d = parts.next()?;
        let plain = !d.is_empty()
            && d.len() <= 6
            && d.iter().all(u8::is_ascii_digit)
            && (d.len() == 1 || d[0] != b'0');
        if !plain {
            return None;
        }
        std::str::from_utf8(d).ok()?.parse().ok()
    };
    let (major, minor, patch) = (num()?, num()?, num()?);
    if parts.next().is_some() {
        return None;
    }
    Some(NodeVersion {
        major,
        minor,
        patch,
    })
}

pub fn meets_minimum(v: NodeVersion) -> bool {
    (v.major, v.minor) >= (MIN_MAJOR, MIN_MINOR)
}

/// What `node_check` returns: `{ ok }` or `{ ok, major }` (the major is given once a version was read, so
/// the page can say "you have 20, 22.12 is needed").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeCheck {
    pub ok: bool,
    pub major: Option<u32>,
}

impl NodeCheck {
    pub fn to_json(self) -> Value {
        match self.major {
            Some(m) => json!({ "ok": self.ok, "major": m }),
            None => json!({ "ok": self.ok }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeError {
    TimedOut,
    Failed,
}

/// The outside world of the check (the real one is [`SystemNodeProbe`]).
pub trait NodeProbe: Send + Sync {
    /// The absolute path of the `node` on `PATH`.
    fn find(&self) -> Option<PathBuf>;
    /// What `<node> --version` printed: the first `MAX_VERSION_BYTES + 1` bytes at most.
    fn version(&self, node: &Path) -> Result<Vec<u8>, ProbeError>;
}

/// The check: the result for the page, and the `node` to run when (and only when) it is new enough.
pub fn check_node(probe: &dyn NodeProbe) -> (NodeCheck, Option<PathBuf>) {
    let no = NodeCheck {
        ok: false,
        major: None,
    };
    let Some(node) = probe.find() else {
        return (no, None);
    };
    let Some(v) = probe
        .version(&node)
        .ok()
        .and_then(|out| parse_node_version(&out))
    else {
        return (no, None);
    };
    if meets_minimum(v) {
        (
            NodeCheck {
                ok: true,
                major: Some(v.major),
            },
            Some(node),
        )
    } else {
        (
            NodeCheck {
                ok: false,
                major: Some(v.major),
            },
            None,
        )
    }
}

/// The first entry of `path_var` that is an absolute folder holding one of `names` that `is_exec` accepts.
pub fn find_in_path(
    path_var: &OsStr,
    names: &[&str],
    is_exec: &dyn Fn(&Path) -> bool,
) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_var) {
        // an empty entry means "the current folder" and a relative one depends on it: neither is a place
        // to look for the program
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        for name in names {
            let candidate = dir.join(name);
            if is_exec(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

/// The real probe.
pub struct SystemNodeProbe {
    path_var: Option<std::ffi::OsString>,
    vars: Vec<(String, String)>,
    timeout: Duration,
}

impl SystemNodeProbe {
    /// `PATH` and the environment of this process, the documented timeout.
    pub fn new() -> Self {
        SystemNodeProbe {
            path_var: std::env::var_os("PATH"),
            vars: std::env::vars().collect(),
            timeout: VERSION_TIMEOUT,
        }
    }

    #[cfg(test)]
    pub(super) fn with(
        path_var: Option<std::ffi::OsString>,
        vars: Vec<(String, String)>,
        t: Duration,
    ) -> Self {
        SystemNodeProbe {
            path_var,
            vars,
            timeout: t,
        }
    }
}

impl Default for SystemNodeProbe {
    fn default() -> Self {
        Self::new()
    }
}

fn node_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["node.exe"]
    } else {
        &["node"]
    }
}

fn is_executable_file(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    if !m.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

impl NodeProbe for SystemNodeProbe {
    fn find(&self) -> Option<PathBuf> {
        find_in_path(self.path_var.as_deref()?, node_names(), &is_executable_file)
    }

    fn version(&self, node: &Path) -> Result<Vec<u8>, ProbeError> {
        let mut cmd = Command::new(node);
        cmd.arg("--version")
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for (k, v) in &self.vars {
            if is_allowed(k) && !k.is_empty() && !k.contains(['=', '\0']) && !v.contains('\0') {
                cmd.env(k, v);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().map_err(|_| ProbeError::Failed)?;
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ProbeError::Failed);
        };
        // One more byte than a version can have is read, so that "too long" is visible; then the pipe is
        // dropped (a program that prints forever gets a broken pipe, and is killed at the deadline anyway).
        let (tx, rx) = mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout
                .take(MAX_VERSION_BYTES as u64 + 1)
                .read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
        let deadline = Instant::now() + self.timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break Some(s),
                Ok(None) if Instant::now() >= deadline => break None,
                Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                Err(_) => break None,
            }
        };
        let Some(status) = status else {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader.join();
            return Err(ProbeError::TimedOut);
        };
        let out = rx.recv_timeout(Duration::from_secs(1)).unwrap_or_default();
        let _ = reader.join();
        // A program that printed more than a version can hold is answered (too long), whatever its exit
        // status: flooding the pipe ends in a broken pipe for it.
        if status.success() || out.len() > MAX_VERSION_BYTES {
            Ok(out)
        } else {
            Err(ProbeError::Failed)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn v(major: u32, minor: u32, patch: u32) -> NodeVersion {
        NodeVersion {
            major,
            minor,
            patch,
        }
    }

    #[test]
    fn versions_are_read_strictly() {
        let ok: &[(&str, NodeVersion)] = &[
            ("v22.12.0", v(22, 12, 0)),
            ("v22.12.0\n", v(22, 12, 0)),
            ("v22.12.0\r\n", v(22, 12, 0)),
            ("v22.11.9", v(22, 11, 9)),
            ("v24.0.0", v(24, 0, 0)),
            ("v0.0.0", v(0, 0, 0)),
            ("v999999.999999.999999", v(999999, 999999, 999999)),
        ];
        for (s, want) in ok {
            assert_eq!(parse_node_version(s.as_bytes()), Some(*want), "{s:?}");
        }
    }

    #[test]
    fn anything_else_is_no_version() {
        let bad: &[&[u8]] = &[
            b"",
            b"\n",
            b"v22",
            b"v22.12",
            b"22.12.0",
            b"V22.12.0",
            b"v22.12.0.1",
            b"v22.12.x",
            b"v22..0",
            b"v.12.0",
            b"v22.12.",
            b"v 22.12.0",
            b"v22.12.0 ",
            b" v22.12.0",
            b"v22.12.0\n\n",
            b"v22.12.0\r",
            b"v22.12.0\nextra",
            b"v22.12.0-rc.1",
            b"v22.12.0+build",
            b"v022.12.0",
            b"v22.012.0",
            b"v22.12.00",
            b"v1000000.0.0",
            b"v-22.12.0",
            b"v+22.12.0",
            b"v22.12.0\0",
            b"v22.12.0\x1b[0m",
            b"v22.12.0\x07",
            b"\x1bv22.12.0",
            b"v22.12.\xff",
            b"v\xef\xbc\x92\xef\xbc\x92.12.0",
            b"error: not a node",
        ];
        for s in bad {
            assert_eq!(
                parse_node_version(s),
                None,
                "{:?}",
                String::from_utf8_lossy(s)
            );
        }
    }

    #[test]
    fn output_over_64_bytes_is_no_version_even_if_it_starts_like_one() {
        let mut ok64 = b"v22.12.0".to_vec();
        ok64.resize(64, b'0'); // not a version either, but the length rule is what is tested below
        let mut long = b"v22.12.0\n".to_vec();
        long.extend(std::iter::repeat_n(b' ', 100));
        assert_eq!(parse_node_version(&long), None);
        // exactly at the limit: 64 bytes of a valid shape (a 6-digit patch plus padding is not possible,
        // so use the longest valid text, 22 bytes, and then check that 65 bytes are refused regardless)
        assert_eq!(
            parse_node_version(b"v999999.999999.999999\n"),
            Some(v(999999, 999999, 999999))
        );
        let sixty_five = vec![b'v'; MAX_VERSION_BYTES + 1];
        assert_eq!(parse_node_version(&sixty_five), None);
        assert_eq!(parse_node_version(&ok64), None);
    }

    #[test]
    fn the_minimum_is_22_12() {
        assert!(meets_minimum(v(22, 12, 0)));
        assert!(meets_minimum(v(22, 12, 5)));
        assert!(meets_minimum(v(22, 13, 0)));
        assert!(meets_minimum(v(23, 0, 0)));
        assert!(meets_minimum(v(24, 0, 0)));
        assert!(meets_minimum(v(100, 0, 0)));
        assert!(!meets_minimum(v(22, 11, 9)));
        assert!(!meets_minimum(v(22, 0, 0)));
        assert!(!meets_minimum(v(21, 99, 99)));
        assert!(!meets_minimum(v(20, 18, 0)));
        assert!(!meets_minimum(v(0, 99, 0)));
    }

    // ---- check_node with a fake probe

    struct Fake {
        node: Option<PathBuf>,
        out: Result<Vec<u8>, ProbeError>,
        asked: std::sync::Mutex<Vec<PathBuf>>,
    }

    impl Fake {
        fn new(node: Option<&str>, out: Result<&[u8], ProbeError>) -> Fake {
            Fake {
                node: node.map(PathBuf::from),
                out: out.map(<[u8]>::to_vec),
                asked: Default::default(),
            }
        }
    }

    impl NodeProbe for Fake {
        fn find(&self) -> Option<PathBuf> {
            self.node.clone()
        }
        fn version(&self, node: &Path) -> Result<Vec<u8>, ProbeError> {
            self.asked.lock().unwrap().push(node.to_path_buf());
            self.out.clone()
        }
    }

    #[test]
    fn a_new_enough_node_is_ok_and_its_path_is_returned() {
        let f = Fake::new(Some("/opt/node/bin/node"), Ok(b"v22.12.0\n"));
        let (c, p) = check_node(&f);
        assert_eq!(c.to_json(), json!({ "ok": true, "major": 22 }));
        assert_eq!(p, Some(PathBuf::from("/opt/node/bin/node")));
        assert_eq!(f.asked.lock().unwrap().len(), 1);
    }

    #[test]
    fn an_old_node_is_not_ok_says_its_major_and_is_not_returned() {
        let f = Fake::new(Some("/usr/bin/node"), Ok(b"v20.18.0\n"));
        let (c, p) = check_node(&f);
        assert_eq!(c.to_json(), json!({ "ok": false, "major": 20 }));
        assert_eq!(p, None);
        let f = Fake::new(Some("/usr/bin/node"), Ok(b"v22.11.9\n"));
        let (c, p) = check_node(&f);
        assert_eq!(c.to_json(), json!({ "ok": false, "major": 22 }));
        assert_eq!(p, None);
    }

    #[test]
    fn no_node_means_no_question_is_asked() {
        let f = Fake::new(None, Ok(b"v22.12.0\n"));
        let (c, p) = check_node(&f);
        assert_eq!(c.to_json(), json!({ "ok": false }));
        assert_eq!(p, None);
        assert!(f.asked.lock().unwrap().is_empty());
    }

    #[test]
    fn a_node_that_times_out_fails_or_prints_rubbish_is_not_ok_and_has_no_major() {
        for out in [
            Err(ProbeError::TimedOut),
            Err(ProbeError::Failed),
            Ok(&b""[..]),
            Ok(&b"v22"[..]),
            Ok(&b"v22.12.0-rc.1"[..]),
            Ok(&[b'v'; 200][..]),
            Ok(&b"v22.12.0\x1b[31m"[..]),
        ] {
            let f = Fake::new(Some("/usr/bin/node"), out);
            let (c, p) = check_node(&f);
            assert_eq!(c.to_json(), json!({ "ok": false }), "{:?}", f.out);
            assert_eq!(p, None);
        }
    }

    // ---- find_in_path

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> TempDir {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            loop {
                let n = NEXT.fetch_add(1, Ordering::SeqCst);
                let p = std::env::temp_dir()
                    .join(format!("frapto-node-check-{}-{n}", std::process::id()));
                if fs::create_dir(&p).is_ok() {
                    return TempDir(p);
                }
            }
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn join_paths(parts: &[&Path]) -> std::ffi::OsString {
        std::env::join_paths(parts.iter().copied()).unwrap()
    }

    #[test]
    fn the_first_absolute_entry_with_an_accepted_node_wins() {
        let t = TempDir::new();
        let (a, b, c) = (t.0.join("a"), t.0.join("b"), t.0.join("c"));
        for d in [&a, &b, &c] {
            fs::create_dir(d).unwrap();
        }
        fs::write(b.join("node"), "").unwrap();
        fs::write(c.join("node"), "").unwrap();
        let yes = |p: &Path| p.is_file();
        let got = find_in_path(&join_paths(&[&a, &b, &c]), &["node"], &yes);
        assert_eq!(got, Some(b.join("node")));
        // the ones `is_exec` refuses are skipped
        let only_c = |p: &Path| p.starts_with(&c);
        assert_eq!(
            find_in_path(&join_paths(&[&a, &b, &c]), &["node"], &only_c),
            Some(c.join("node"))
        );
        let never = |_: &Path| false;
        assert_eq!(
            find_in_path(&join_paths(&[&a, &b, &c]), &["node"], &never),
            None
        );
    }

    #[test]
    fn relative_and_empty_entries_are_never_used() {
        // `.` or an empty entry would run a `node` out of whatever folder the app is in
        let yes = |_: &Path| true;
        for path in ["", ":", ".", "./bin", "bin:.:../x", "relative/dir"] {
            assert_eq!(
                find_in_path(OsStr::new(path), &["node"], &yes),
                None,
                "{path:?}"
            );
        }
        assert_eq!(
            find_in_path(OsStr::new("/nope/a:/nope/b"), &["node"], &yes),
            Some(PathBuf::from("/nope/a/node"))
        );
    }

    #[test]
    fn names_are_tried_in_order_and_only_as_plain_names() {
        let seen = std::sync::Mutex::new(Vec::new());
        let rec = |p: &Path| {
            seen.lock().unwrap().push(p.to_path_buf());
            false
        };
        assert_eq!(
            find_in_path(OsStr::new("/x"), &["node", "node.exe"], &rec),
            None
        );
        assert_eq!(
            *seen.lock().unwrap(),
            vec![PathBuf::from("/x/node"), PathBuf::from("/x/node.exe")]
        );
    }

    // ---- the real probe (Unix: small scripts stand in for node)

    #[cfg(unix)]
    fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join(name);
        fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[cfg(unix)]
    fn probe(t: Duration, vars: Vec<(String, String)>) -> SystemNodeProbe {
        SystemNodeProbe::with(None, vars, t)
    }

    #[cfg(unix)]
    #[test]
    fn the_real_probe_reads_what_the_program_prints() {
        let t = TempDir::new();
        let n = script(&t.0, "ok", "echo v22.12.0");
        let out = probe(Duration::from_secs(20), vec![]).version(&n).unwrap();
        assert_eq!(out, b"v22.12.0\n");
    }

    #[cfg(unix)]
    #[test]
    fn the_real_probe_passes_exactly_the_fixed_argument() {
        let t = TempDir::new();
        let n = script(&t.0, "args", r#"echo "$#:$1""#);
        let out = probe(Duration::from_secs(20), vec![]).version(&n).unwrap();
        assert_eq!(out, b"1:--version\n");
    }

    #[cfg(unix)]
    #[test]
    fn the_real_probe_reads_at_most_65_bytes() {
        let t = TempDir::new();
        let n = script(&t.0, "flood", "yes v22.12.0");
        let out = probe(Duration::from_secs(20), vec![]).version(&n).unwrap();
        assert_eq!(out.len(), MAX_VERSION_BYTES + 1);
        assert_eq!(parse_node_version(&out), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_real_probe_gives_the_program_no_node_options_no_preload_no_relay_token() {
        let t = TempDir::new();
        let n = script(
            &t.0,
            "env",
            r#"echo "[$NODE_OPTIONS][$NODE_PATH][$LD_PRELOAD][$FRAPTO_RELAY_TOKEN][$FRAPTO_RELAY_URL][$HOME]""#,
        );
        let vars = [
            ("NODE_OPTIONS", "--require /tmp/evil.js"),
            ("NODE_PATH", "/tmp/evil"),
            ("LD_PRELOAD", "/tmp/evil.so"),
            ("FRAPTO_RELAY_TOKEN", "SECRET-TOKEN"),
            ("FRAPTO_RELAY_URL", "http://127.0.0.1:1"),
            ("HOME", "/home/someone"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .to_vec();
        let out = probe(Duration::from_secs(20), vars).version(&n).unwrap();
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "[][][][][][/home/someone]\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_never_answers_times_out_and_is_gone() {
        let t = TempDir::new();
        let pidfile = t.0.join("pid");
        let n = script(
            &t.0,
            "hang",
            &format!("echo $$ > '{}'\nexec sleep 30", pidfile.display()),
        );
        let r = probe(Duration::from_millis(400), vec![]).version(&n);
        assert_eq!(r, Err(ProbeError::TimedOut));
        let pid: u32 = fs::read_to_string(&pidfile)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        // the probe waited for it: there is no such process left (it was killed and reaped)
        assert!(!Path::new(&format!("/proc/{pid}")).exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_fails_or_is_missing_is_a_failure() {
        let t = TempDir::new();
        let n = script(&t.0, "bad", "echo v22.12.0\nexit 3");
        assert_eq!(
            probe(Duration::from_secs(20), vec![]).version(&n),
            Err(ProbeError::Failed)
        );
        let missing = t.0.join("nothing");
        assert_eq!(
            probe(Duration::from_secs(20), vec![]).version(&missing),
            Err(ProbeError::Failed)
        );
    }

    #[cfg(unix)]
    #[test]
    fn find_uses_the_probes_own_path_and_needs_an_executable_file() {
        let t = TempDir::new();
        let d = t.0.join("bin");
        fs::create_dir(&d).unwrap();
        // a non-executable `node`, then a folder called node, then nothing
        fs::write(d.join("node"), "x").unwrap();
        let p = SystemNodeProbe::with(Some(d.clone().into_os_string()), vec![], VERSION_TIMEOUT);
        assert_eq!(p.find(), None);
        let n = script(&d, "node", "echo v22.12.0");
        assert_eq!(p.find(), Some(n));
        let none = SystemNodeProbe::with(None, vec![], VERSION_TIMEOUT);
        assert_eq!(none.find(), None);
        let dir_named_node = t.0.join("d2");
        fs::create_dir_all(dir_named_node.join("node")).unwrap();
        let p2 = SystemNodeProbe::with(
            Some(dir_named_node.into_os_string()),
            vec![],
            VERSION_TIMEOUT,
        );
        assert_eq!(p2.find(), None);
    }
}
