// SPDX-License-Identifier: Apache-2.0
//! Which folders may be a workspace (plan D8). The folder comes from the native picker, so the person
//! chose it, but the person can still choose badly (the home folder, `/etc`, Frapto's own data). Only
//! the filesystem is touched (`canonicalize`, `metadata`); nothing is started.
//!
//! Every rule is applied to the CANONICAL path: a `..` route or a symlink to `/etc` is `/etc` by then.
//! The rules themselves also normalise `.`/`..` lexically and compare case-insensitively where the
//! system does (`WorkspaceEnv::case_insensitive`), so they hold on a path that was not resolved.

use std::path::{Component, Path, PathBuf};

/// The longest cwd the protocol takes, in characters (`MAX_CWD_CHARS`).
pub const MAX_CWD_CHARS: usize = 1024;

/// Why a folder is refused. The page gets a plain sentence for each (the host maps them).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    /// The path is empty or relative.
    NotAbsolute,
    /// The top of a drive or of the file system.
    Root,
    /// The person's home folder, or a folder that holds it.
    Home,
    /// A system folder (`/etc`, `/usr`, `C:\Windows`, ...), or a folder inside one.
    SystemLocation,
    /// Frapto's own folders, a folder inside one, or a folder that holds one.
    FraptoOwn,
    /// The path is not valid UTF-8, so it cannot be named in a message.
    NotUtf8,
    /// The path holds a control, line-separator or direction-changing character: it could be shown as
    /// another path.
    BadName,
    /// Longer than the protocol takes.
    TooLong,
    /// The system would not say what the path is (permission, a link loop, ...).
    Unreadable,
}

/// Why a path is not a workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceError {
    Refused(Reason),
    NotFound,
    NotDir,
}

/// The facts the rules need besides the path. Tests build it by hand; the host builds it once with
/// [`WorkspaceEnv::from_vars`].
#[derive(Debug, Clone, Default)]
pub struct WorkspaceEnv {
    /// The person's home folder.
    pub home: Option<PathBuf>,
    /// Frapto's own folders (`FRAPTO_HOME`, the default config/data places, Desktop's data folder).
    pub frapto_dirs: Vec<PathBuf>,
    /// Compare names without regard to ASCII case (macOS, Windows).
    pub case_insensitive: bool,
}

/// The platform whose default folders are wanted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Linux,
    MacOs,
    Windows,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(target_os = "windows") {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::MacOs
        } else {
            Platform::Linux
        }
    }
}

impl WorkspaceEnv {
    /// Frapto's folders as `relay-client/src/dirs.ts` (`resolveDirs`, the Go rules) computes them, plus
    /// Desktop's own data folder (`dev.frapto.desktop`). `get` reads one environment variable; an empty
    /// value is unset, as in Go. A relative `FRAPTO_HOME` cannot be placed and is left out.
    pub fn from_vars(
        platform: Platform,
        home: Option<PathBuf>,
        get: impl Fn(&str) -> Option<String>,
    ) -> Self {
        let var = |k: &str| get(k).filter(|v| !v.is_empty());
        let home_s = home.as_ref().map(|h| h.to_string_lossy().into_owned());
        let sep = if platform == Platform::Windows {
            '\\'
        } else {
            '/'
        };
        let join = |parts: &[&str]| parts.join(&sep.to_string());
        let mut dirs: Vec<String> = Vec::new();
        let h = home_s.as_deref();
        if let Some(f) = var("FRAPTO_HOME") {
            dirs.push(f);
        }
        match platform {
            Platform::Windows => {
                let appdata =
                    var("APPDATA").or_else(|| h.map(|h| join(&[h, "AppData", "Roaming"])));
                let local =
                    var("LOCALAPPDATA").or_else(|| h.map(|h| join(&[h, "AppData", "Local"])));
                for (base, name) in [
                    (&appdata, "Frapto"),
                    (&local, "Frapto"),
                    (&appdata, "dev.frapto.desktop"),
                    (&local, "dev.frapto.desktop"),
                ] {
                    if let Some(b) = base {
                        dirs.push(join(&[b, name]));
                    }
                }
            }
            Platform::MacOs => {
                if let Some(h) = h {
                    for name in ["Frapto", "dev.frapto.desktop"] {
                        dirs.push(join(&[h, "Library", "Application Support", name]));
                    }
                }
            }
            Platform::Linux => {
                let cfg = var("XDG_CONFIG_HOME").or_else(|| h.map(|h| join(&[h, ".config"])));
                let data =
                    var("XDG_DATA_HOME").or_else(|| h.map(|h| join(&[h, ".local", "share"])));
                for (base, name) in [
                    (&cfg, "frapto"),
                    (&data, "frapto"),
                    (&data, "dev.frapto.desktop"),
                    (&cfg, "dev.frapto.desktop"),
                ] {
                    if let Some(b) = base {
                        dirs.push(join(&[b, name]));
                    }
                }
                if let Some(rt) = var("XDG_RUNTIME_DIR") {
                    dirs.push(join(&[&rt, "frapto"]));
                }
            }
        }
        WorkspaceEnv {
            home,
            frapto_dirs: dirs
                .into_iter()
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .collect(),
            case_insensitive: platform != Platform::Linux,
        }
    }
}

// ---- lexical helpers (no I/O) ----

/// The named parts of a path with `.` dropped and `..` applied, or `None` if the path is not absolute.
/// The prefix (`C:`, `\\?\C:`) is kept as the first part, lower-cased when `ci`.
fn parts(path: &Path, ci: bool) -> Option<Vec<String>> {
    if !path.is_absolute() && !path.to_string_lossy().starts_with('/') {
        return None;
    }
    let mut out: Vec<String> = Vec::new();
    for c in path.components() {
        match c {
            Component::Prefix(p) => {
                // marked with a NUL, which no real name holds, so a folder called `x:` is no prefix
                out.push(format!(
                    "\0{}",
                    fold(&p.as_os_str().to_string_lossy(), true)
                ));
            }
            Component::RootDir | Component::CurDir => {}
            Component::ParentDir => {
                if out.last().is_some_and(|l| !is_prefix(l)) {
                    out.pop();
                }
            }
            Component::Normal(n) => out.push(fold(&n.to_string_lossy(), ci)),
        }
    }
    Some(out)
}

fn is_prefix(part: &str) -> bool {
    part.starts_with('\0')
}

fn fold(s: &str, ci: bool) -> String {
    if ci {
        s.to_ascii_lowercase()
    } else {
        s.to_string()
    }
}

/// `child` is `parent` or inside it (whole parts, never a string prefix: `/etcetera` is not in `/etc`).
fn same_or_inside(child: &[String], parent: &[String]) -> bool {
    child.len() >= parent.len() && child[..parent.len()] == *parent
}

/// A `C:\Windows`-style path, looked at as text so that it is checked on every platform: the path
/// with `\` as `/`, lower-cased, without a `//?/` prefix, or `None` if it does not start with a drive.
fn windows_form(path: &Path) -> Option<Vec<String>> {
    let s = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    let s = s.strip_prefix("//?/").unwrap_or(&s);
    let b = s.as_bytes();
    if b.len() < 2 || !b[0].is_ascii_lowercase() || b[1] != b':' {
        return None;
    }
    let mut out = vec![s[..2].to_string()];
    for seg in s[2..].split('/').filter(|p| !p.is_empty() && *p != ".") {
        if seg == ".." {
            if out.len() > 1 {
                out.pop();
            }
        } else {
            out.push(seg.to_string());
        }
    }
    Some(out)
}

const WINDOWS_SYSTEM: &[&str] = &[
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
];

/// Folders that are refused, and everything inside them (lower-case, whole parts).
const UNIX_SYSTEM_TREES: &[&[&str]] = &[
    &["etc"],
    &["usr"],
    &["bin"],
    &["sbin"],
    &["lib"],
    &["lib32"],
    &["lib64"],
    &["libx32"],
    &["boot"],
    &["dev"],
    &["proc"],
    &["sys"],
    &["run"],
    &["system"],
    &["library"],
    &["private", "etc"],
    &["private", "var", "db"],
];

/// Folders that are refused themselves but may hold a project inside (`/var/www`, `/tmp/x`, `/home/u`).
const UNIX_SYSTEM_EXACT: &[&[&str]] = &[
    &["var"],
    &["opt"],
    &["srv"],
    &["mnt"],
    &["media"],
    &["tmp"],
    &["home"],
    &["users"],
    &["volumes"],
    &["applications"],
    &["private"],
    &["private", "var"],
    &["private", "tmp"],
];

fn lists_match(p: &[String], trees: &[&[&str]], exact: &[&[&str]]) -> bool {
    let eq = |a: &[String], b: &[&str]| a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x == y);
    trees
        .iter()
        .any(|t| p.len() >= t.len() && eq(&p[..t.len()], t))
        || exact.iter().any(|e| eq(p, e))
}

fn is_bad_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}'
                | '\u{200B}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{2028}'..='\u{202E}'
                | '\u{2060}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
                | '\u{FFF9}'..='\u{FFFB}'
        )
}

/// The rules, applied to a path that is already canonical (or is treated as if it were). No I/O
/// besides resolving the environment's own folders through the filesystem where they exist.
pub fn rule_violation(canon: &Path, env: &WorkspaceEnv) -> Option<Reason> {
    let ci = env.case_insensitive;
    // a drive path is judged as text, so the Windows rules hold (and are tested) on every platform
    if let Some(w) = windows_form(canon) {
        if w.len() <= 1 {
            return Some(Reason::Root);
        }
        if WINDOWS_SYSTEM.contains(&w[1].as_str()) {
            return Some(Reason::SystemLocation);
        }
        if !canon.is_absolute() {
            // a drive path on a host that has no drives (only the tests get here): the fixed rules are all
            // that can be judged; `check_workspace` never passes such a path in
            return None;
        }
    }
    let Some(p) = parts(canon, ci) else {
        return Some(Reason::NotAbsolute);
    };
    // the top of a file system or drive: nothing but a prefix is left
    if p.iter().all(|s| is_prefix(s)) {
        return Some(Reason::Root);
    }
    // the system lists compare without case everywhere: `/ETC` on a case-insensitive volume is `/etc`
    let lower: Vec<String> = p.iter().map(|s| s.to_ascii_lowercase()).collect();
    if lists_match(&lower, UNIX_SYSTEM_TREES, UNIX_SYSTEM_EXACT) {
        return Some(Reason::SystemLocation);
    }
    // the home folder and anything that holds it
    if let Some(home) = &env.home {
        if let Some(h) = parts(&resolve_lenient(home), ci) {
            if same_or_inside(&h, &p) {
                return Some(Reason::Home);
            }
        }
    }
    // Frapto's own folders: inside one, or one of its parents (`~/.config` would expose `~/.config/frapto`)
    for d in &env.frapto_dirs {
        if let Some(f) = parts(&resolve_lenient(d), ci) {
            if same_or_inside(&p, &f) || same_or_inside(&f, &p) {
                return Some(Reason::FraptoOwn);
            }
        }
    }
    None
}

/// `canonicalize`, or for a path that does not exist (yet) the canonical form of its nearest existing
/// parent plus the rest, so a Frapto folder that has not been created is still protected.
fn resolve_lenient(path: &Path) -> PathBuf {
    if let Ok(c) = path.canonicalize() {
        return c;
    }
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = path.to_path_buf();
    loop {
        match (cur.file_name(), cur.parent()) {
            (Some(name), Some(parent)) => {
                rest.push(name.to_os_string());
                cur = parent.to_path_buf();
                if let Ok(mut c) = cur.canonicalize() {
                    for r in rest.iter().rev() {
                        c.push(r);
                    }
                    return c;
                }
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// Check a folder the person picked. Returns its canonical path, which is what the guard later
/// compares a `cwd` to, byte for byte.
pub fn check_workspace(path: &Path, env: &WorkspaceEnv) -> Result<PathBuf, WorkspaceError> {
    let raw = path
        .to_str()
        .ok_or(WorkspaceError::Refused(Reason::NotUtf8))?;
    if raw.is_empty() {
        return Err(WorkspaceError::Refused(Reason::NotAbsolute));
    }
    if raw.contains('\0') {
        return Err(WorkspaceError::Refused(Reason::BadName));
    }
    if !path.is_absolute() {
        return Err(WorkspaceError::Refused(Reason::NotAbsolute));
    }
    let canon = match path.canonicalize() {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(WorkspaceError::NotFound),
        Err(e) if e.kind() == std::io::ErrorKind::NotADirectory => {
            return Err(WorkspaceError::NotDir)
        }
        Err(_) => return Err(WorkspaceError::Refused(Reason::Unreadable)),
    };
    let meta =
        std::fs::metadata(&canon).map_err(|_| WorkspaceError::Refused(Reason::Unreadable))?;
    if !meta.is_dir() {
        return Err(WorkspaceError::NotDir);
    }
    let s = canon
        .to_str()
        .ok_or(WorkspaceError::Refused(Reason::NotUtf8))?;
    if s.chars().any(is_bad_char) {
        return Err(WorkspaceError::Refused(Reason::BadName));
    }
    if s.chars().count() > MAX_CWD_CHARS {
        return Err(WorkspaceError::Refused(Reason::TooLong));
    }
    match rule_violation(&canon, env) {
        Some(r) => Err(WorkspaceError::Refused(r)),
        None => Ok(canon),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct TmpDir(PathBuf);
    impl TmpDir {
        fn new(tag: &str) -> Self {
            use std::sync::atomic::{AtomicU32, Ordering};
            static N: AtomicU32 = AtomicU32::new(0);
            let p = std::env::temp_dir().join(format!(
                "frapto-ws-{tag}-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&p).unwrap();
            TmpDir(p.canonicalize().unwrap())
        }
        fn path(&self) -> &Path {
            &self.0
        }
        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(&p).unwrap();
            p
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn env(home: &str, frapto: &[&str], ci: bool) -> WorkspaceEnv {
        WorkspaceEnv {
            home: Some(PathBuf::from(home)),
            frapto_dirs: frapto.iter().map(PathBuf::from).collect(),
            case_insensitive: ci,
        }
    }

    fn lex(p: &str, e: &WorkspaceEnv) -> Option<Reason> {
        rule_violation(Path::new(p), e)
    }

    #[test]
    fn roots_are_refused() {
        let e = env("/home/u", &[], false);
        for p in [
            "/",
            "//",
            "/.",
            "/..",
            "/../..",
            "/./",
            "/etc/..",
            "/tmp/../..",
        ] {
            assert_eq!(lex(p, &e), Some(Reason::Root), "{p}");
        }
        for p in [
            "C:\\",
            "c:/",
            "C:",
            "d:\\",
            "\\\\?\\C:\\",
            "\\\\?\\c:\\",
            "C:\\.",
            "C:\\x\\..",
        ] {
            assert_eq!(lex(p, &e), Some(Reason::Root), "{p}");
        }
    }

    #[test]
    fn the_home_folder_and_its_parents_are_refused_but_folders_inside_are_fine() {
        let e = env("/home/u", &[], false);
        for p in [
            "/home/u",
            "/home/u/",
            "/home/u/.",
            "/home/u/proj/..",
            "/home/u/a/../.",
            "/home",
            "/home/",
        ] {
            assert!(lex(p, &e).is_some(), "{p} must be refused");
        }
        assert_eq!(lex("/home/u", &e), Some(Reason::Home));
        for p in [
            "/home/u/proj",
            "/home/u/Documents/site",
            "/home/u2", // a string prefix of home is not home
            "/home/u2/proj",
            "/home/uu",
            "/home/other/proj",
            "/home/u/.hidden/proj",
        ] {
            assert_eq!(lex(p, &e), None, "{p} must pass");
        }
        assert_eq!(
            lex("/home/u/proj/../../../etc", &e),
            Some(Reason::SystemLocation)
        );
        assert_eq!(lex("/home/u/proj/../..", &e), Some(Reason::SystemLocation));
        // /home
    }

    #[test]
    fn system_folders_are_refused_with_their_contents() {
        let e = env("/home/u", &[], false);
        for p in [
            "/etc",
            "/etc/",
            "/etc/ssh",
            "/etc/ssh/ssh_config.d",
            "/usr",
            "/usr/local/src",
            "/usr/bin",
            "/bin",
            "/sbin",
            "/lib",
            "/lib64",
            "/boot",
            "/dev",
            "/dev/shm",
            "/proc",
            "/proc/1",
            "/sys",
            "/sys/kernel",
            "/run",
            "/run/user/1000",
            "/System",
            "/System/Library",
            "/Library",
            "/Library/Preferences",
            "/private/etc",
            "/private/etc/ssh",
            "/private/var/db",
            "/private/var/db/x",
            // the same, spelled to confuse
            "/etc/.",
            "/etc/./ssh",
            "/home/u/../../etc",
            "/tmp/../etc",
            "/usr/../etc/x",
            "//etc",
            "/etc//ssh",
            "/./etc",
            "/ETC",
            "/Etc/ssh",
            "/USR/local",
            "/sYsTeM",
            "/Library/../Library",
        ] {
            assert_eq!(lex(p, &e), Some(Reason::SystemLocation), "{p}");
        }
        // folders that may only be refused themselves
        for p in [
            "/var",
            "/opt",
            "/srv",
            "/mnt",
            "/media",
            "/tmp",
            "/Users",
            "/Volumes",
            "/Applications",
            "/private",
            "/private/var",
            "/private/tmp",
        ] {
            assert_eq!(lex(p, &e), Some(Reason::SystemLocation), "{p}");
        }
        // ...and a project inside is fine; and look-alike names are not system folders
        for p in [
            "/var/www",
            "/var/www/site",
            "/opt/app",
            "/srv/app",
            "/mnt/disk/proj",
            "/media/u/usb",
            "/tmp/x",
            "/tmp/x/y",
            "/etcetera",
            "/etc2",
            "/usr2/x",
            "/usrlocal",
            "/binx",
            "/library2",
            "/systemd",
            "/runner/work",
            "/proc2",
            "/devs/x",
            "/private/tmp/x",
            "/Users/bob/proj",
            "/Volumes/Disk/proj",
            "/Applications/Tool/x",
        ] {
            assert_eq!(
                lex(p, &env("/nowhere/u", &[], false)),
                None,
                "{p} must pass"
            );
        }
    }

    #[test]
    fn windows_system_folders_are_refused_on_every_platform() {
        let e = env("/home/u", &[], false);
        for p in [
            "C:\\Windows",
            "C:\\Windows\\System32",
            "c:\\windows",
            "C:\\WINDOWS\\",
            "C:/Windows/x",
            "D:\\Windows",
            "\\\\?\\C:\\Windows\\System32",
            "\\\\?\\c:\\WINDOWS",
            "C:\\Program Files",
            "C:\\Program Files\\App",
            "C:\\PROGRAM FILES (X86)\\App",
            "C:\\ProgramData\\x",
            "C:\\Users\\..\\Windows",
            "C:\\x\\..\\Windows\\y",
            "C:\\.\\Windows",
            "C:\\Windows\\.",
        ] {
            assert_eq!(lex(p, &e), Some(Reason::SystemLocation), "{p}");
        }
        for p in [
            "C:\\WindowsApps",
            "C:\\Windows2\\x",
            "C:\\Program Files2",
            "C:\\Users\\bob\\proj",
            "D:\\work\\Windows",
            "C:\\src\\windows",
        ] {
            assert_eq!(lex(p, &e), None, "{p} must pass");
        }
    }

    #[test]
    fn frapto_own_folders_their_contents_and_their_parents_are_refused() {
        let e = env(
            "/home/u",
            &[
                "/home/u/.config/frapto",
                "/data/fh",
                "/home/u/.local/share/dev.frapto.desktop",
            ],
            false,
        );
        for p in [
            "/home/u/.config/frapto",
            "/home/u/.config/frapto/",
            "/home/u/.config/frapto/config",
            "/home/u/.config/frapto/run/x",
            "/home/u/.config/frapto/../frapto",
            "/data/fh",
            "/data/fh/config",
            "/data/fh/run/relay",
            "/home/u/.local/share/dev.frapto.desktop/data",
            // a parent of one of them exposes it
            "/home/u/.config",
            "/home/u/.local",
            "/home/u/.local/share",
            "/data",
        ] {
            assert_eq!(lex(p, &e), Some(Reason::FraptoOwn), "{p}");
        }
        for p in [
            "/home/u/.config/frapto2",
            "/home/u/.config/other",
            "/data/fh2",
            "/data2",
            "/home/u/.local/share/other",
            "/home/u/frapto",
            "/home/u/proj",
        ] {
            assert_eq!(lex(p, &e), None, "{p} must pass");
        }
    }

    #[test]
    fn case_folding_applies_only_where_the_system_does() {
        let ci = env(
            "/Users/Bob",
            &["/Users/Bob/Library/Application Support/Frapto"],
            true,
        );
        assert_eq!(lex("/users/bob", &ci), Some(Reason::Home));
        assert_eq!(
            lex("/users/bob/library/application support/frapto/x", &ci),
            Some(Reason::FraptoOwn)
        );
        let cs = env("/home/Bob", &["/home/Bob/.config/frapto"], false);
        // case-sensitive: /home/bob is another folder, /home/Bob/.Config is not Frapto's
        assert_eq!(lex("/home/bob/proj", &cs), None);
        assert_eq!(lex("/home/Bob/.Config/frapto", &cs), None);
        assert_eq!(
            lex("/home/Bob/.config/frapto", &cs),
            Some(Reason::FraptoOwn)
        );
        let ci2 = env("/home/Bob", &["/home/Bob/.config/frapto"], true);
        assert_eq!(lex("/home/bob", &ci2), Some(Reason::Home));
        assert_eq!(lex("/HOME/BOB", &ci2), Some(Reason::Home));
        assert_eq!(lex("/HOME", &ci2), Some(Reason::SystemLocation));
        assert_eq!(
            lex("/home/Bob/.CONFIG/FRAPTO/x", &ci2),
            Some(Reason::FraptoOwn)
        );
        assert_eq!(lex("/home/bob/proj", &ci2), None);
    }

    #[test]
    fn a_relative_or_empty_path_is_not_absolute() {
        let e = env("/home/u", &[], false);
        for p in ["", "proj", "./proj", "../x", "~", "~/proj", "a/b"] {
            assert_eq!(lex(p, &e), Some(Reason::NotAbsolute), "{p:?}");
        }
    }

    #[test]
    fn with_nothing_known_about_home_or_frapto_only_the_fixed_rules_apply() {
        let e = WorkspaceEnv::default();
        assert_eq!(lex("/home/u/proj", &e), None);
        assert_eq!(lex("/etc", &e), Some(Reason::SystemLocation));
    }

    // ---- against a real filesystem ----

    #[test]
    fn an_ordinary_folder_returns_its_canonical_path() {
        let t = TmpDir::new("ok");
        let proj = t.dir("proj");
        let e = env("/nowhere/u", &[], false);
        assert_eq!(check_workspace(&proj, &e), Ok(proj.clone()));
        // a trailing slash and a `.` come back canonical
        let messy = PathBuf::from(format!("{}/./", proj.display()));
        assert_eq!(check_workspace(&messy, &e), Ok(proj.clone()));
        let dots = proj.join("..").join("proj");
        assert_eq!(check_workspace(&dots, &e), Ok(proj));
    }

    #[test]
    fn a_missing_path_a_file_and_a_path_through_a_file_are_told_apart() {
        let t = TmpDir::new("kinds");
        let e = env("/nowhere/u", &[], false);
        assert_eq!(
            check_workspace(&t.path().join("nope"), &e),
            Err(WorkspaceError::NotFound)
        );
        assert_eq!(
            check_workspace(&t.path().join("a/b/c"), &e),
            Err(WorkspaceError::NotFound)
        );
        let file = t.path().join("f.txt");
        fs::write(&file, "x").unwrap();
        assert_eq!(check_workspace(&file, &e), Err(WorkspaceError::NotDir));
        assert_eq!(
            check_workspace(&file.join("sub"), &e),
            Err(WorkspaceError::NotDir)
        );
    }

    #[test]
    fn empty_relative_and_nul_paths_never_touch_the_filesystem() {
        let e = env("/nowhere/u", &[], false);
        assert_eq!(
            check_workspace(Path::new(""), &e),
            Err(WorkspaceError::Refused(Reason::NotAbsolute))
        );
        assert_eq!(
            check_workspace(Path::new("."), &e),
            Err(WorkspaceError::Refused(Reason::NotAbsolute))
        );
        assert_eq!(
            check_workspace(Path::new("proj"), &e),
            Err(WorkspaceError::Refused(Reason::NotAbsolute))
        );
        assert_eq!(
            check_workspace(Path::new("~"), &e),
            Err(WorkspaceError::Refused(Reason::NotAbsolute))
        );
        assert_eq!(
            check_workspace(Path::new("/tmp/x\0y"), &e),
            Err(WorkspaceError::Refused(Reason::BadName))
        );
    }

    #[test]
    fn real_system_folders_and_the_root_are_refused() {
        let e = env("/nowhere/u", &[], false);
        assert_eq!(
            check_workspace(Path::new("/"), &e),
            Err(WorkspaceError::Refused(Reason::Root))
        );
        for p in [
            "/etc",
            "/usr",
            "/proc",
            "/sys",
            "/dev",
            "/bin",
            "/usr/bin",
            "/etc/../etc",
            "/tmp/../etc",
            "//etc",
            "/etc/.",
        ] {
            if Path::new(p).exists() {
                assert_eq!(
                    check_workspace(Path::new(p), &e),
                    Err(WorkspaceError::Refused(Reason::SystemLocation)),
                    "{p}"
                );
            }
        }
    }

    #[test]
    fn the_home_folder_is_refused_and_a_folder_in_it_is_not() {
        let t = TmpDir::new("home");
        let home = t.dir("home/u");
        let proj = t.dir("home/u/proj");
        let e = env(home.to_str().unwrap(), &[], false);
        assert_eq!(
            check_workspace(&home, &e),
            Err(WorkspaceError::Refused(Reason::Home))
        );
        assert_eq!(
            check_workspace(&t.path().join("home"), &e),
            Err(WorkspaceError::Refused(Reason::Home))
        );
        assert_eq!(
            check_workspace(&proj.join(".."), &e),
            Err(WorkspaceError::Refused(Reason::Home))
        );
        assert_eq!(check_workspace(&proj, &e), Ok(proj.clone()));
        // a home given through a symlink is the same home
        #[cfg(unix)]
        {
            let link = t.path().join("homelink");
            std::os::unix::fs::symlink(&home, &link).unwrap();
            let e2 = env(link.to_str().unwrap(), &[], false);
            assert_eq!(
                check_workspace(&home, &e2),
                Err(WorkspaceError::Refused(Reason::Home))
            );
            assert_eq!(
                check_workspace(&link, &e),
                Err(WorkspaceError::Refused(Reason::Home))
            );
        }
    }

    #[test]
    fn frapto_home_and_the_default_places_are_refused_even_when_they_do_not_exist_yet() {
        let t = TmpDir::new("fh");
        let fh = t.dir("fh");
        let inside = t.dir("fh/config/sub");
        let later = t.path().join("later/frapto"); // not created
        let e = env(
            "/nowhere/u",
            &[fh.to_str().unwrap(), later.to_str().unwrap()],
            false,
        );
        assert_eq!(
            check_workspace(&fh, &e),
            Err(WorkspaceError::Refused(Reason::FraptoOwn))
        );
        assert_eq!(
            check_workspace(&inside, &e),
            Err(WorkspaceError::Refused(Reason::FraptoOwn))
        );
        assert_eq!(
            check_workspace(&fh.join("config/../config"), &e),
            Err(WorkspaceError::Refused(Reason::FraptoOwn))
        );
        fs::create_dir_all(later.join("data")).unwrap();
        assert_eq!(
            check_workspace(&later.join("data"), &e),
            Err(WorkspaceError::Refused(Reason::FraptoOwn))
        );
        assert_eq!(
            check_workspace(&t.path().join("later"), &e),
            Err(WorkspaceError::Refused(Reason::FraptoOwn))
        );
        let other = t.dir("other");
        assert_eq!(check_workspace(&other, &e), Ok(other));
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_smuggle_a_forbidden_folder_in() {
        use std::os::unix::fs::symlink;
        let t = TmpDir::new("sym");
        let fh = t.dir("fh");
        let home = t.dir("home/u");
        let e = env(home.to_str().unwrap(), &[fh.to_str().unwrap()], false);
        // a link to /etc
        let to_etc = t.path().join("to_etc");
        symlink("/etc", &to_etc).unwrap();
        assert_eq!(
            check_workspace(&to_etc, &e),
            Err(WorkspaceError::Refused(Reason::SystemLocation))
        );
        assert_eq!(
            check_workspace(&to_etc.join("ssh"), &e).map_err(|x| matches!(
                x,
                WorkspaceError::Refused(Reason::SystemLocation) | WorkspaceError::NotFound
            )),
            Err(true)
        );
        // a link to root, to home, to Frapto's folder, to a folder inside it
        let to_root = t.path().join("to_root");
        symlink("/", &to_root).unwrap();
        assert_eq!(
            check_workspace(&to_root, &e),
            Err(WorkspaceError::Refused(Reason::Root))
        );
        let to_home = t.path().join("to_home");
        symlink(&home, &to_home).unwrap();
        assert_eq!(
            check_workspace(&to_home, &e),
            Err(WorkspaceError::Refused(Reason::Home))
        );
        let to_fh = t.path().join("to_fh");
        symlink(&fh, &to_fh).unwrap();
        assert_eq!(
            check_workspace(&to_fh, &e),
            Err(WorkspaceError::Refused(Reason::FraptoOwn))
        );
        fs::create_dir_all(fh.join("data")).unwrap();
        let to_fh_in = t.path().join("to_fh_in");
        symlink(fh.join("data"), &to_fh_in).unwrap();
        assert_eq!(
            check_workspace(&to_fh_in, &e),
            Err(WorkspaceError::Refused(Reason::FraptoOwn))
        );
        // a chain of links and a link in the middle of the path
        let hop1 = t.path().join("hop1");
        let hop2 = t.path().join("hop2");
        symlink(&hop1, &hop2).unwrap();
        symlink("/usr", &hop1).unwrap();
        assert_eq!(
            check_workspace(&hop2, &e),
            Err(WorkspaceError::Refused(Reason::SystemLocation))
        );
        assert_eq!(
            check_workspace(&hop2.join("bin"), &e),
            Err(WorkspaceError::Refused(Reason::SystemLocation))
        );
        // a link to an ordinary folder is fine and comes back as the real path
        let proj = t.dir("proj");
        let ok = t.path().join("okl");
        symlink(&proj, &ok).unwrap();
        assert_eq!(check_workspace(&ok, &e), Ok(proj));
        // a loop and a dangling link are refused or missing, never accepted
        let a = t.path().join("a");
        let b = t.path().join("b");
        symlink(&b, &a).unwrap();
        symlink(&a, &b).unwrap();
        assert!(check_workspace(&a, &e).is_err());
        let dangling = t.path().join("dangling");
        symlink(t.path().join("gone"), &dangling).unwrap();
        assert_eq!(
            check_workspace(&dangling, &e),
            Err(WorkspaceError::NotFound)
        );
        // a link to a file
        let f = t.path().join("f");
        fs::write(&f, "x").unwrap();
        let to_f = t.path().join("to_f");
        symlink(&f, &to_f).unwrap();
        assert_eq!(check_workspace(&to_f, &e), Err(WorkspaceError::NotDir));
    }

    #[cfg(unix)]
    #[test]
    fn names_that_could_pose_as_another_path_are_refused() {
        let t = TmpDir::new("names");
        let e = env("/nowhere/u", &[], false);
        for (name, ok) in [
            ("new\nline", false),
            ("tab\tname", false),
            ("bell\u{7}", false),
            ("esc\u{1b}[31m", false),
            ("c1\u{85}", false),
            ("del\u{7f}", false),
            ("rtl\u{202e}txt.exe", false),
            ("lri\u{2066}x\u{2069}", false),
            ("zw\u{200b}space", false),
            ("lrm\u{200e}x", false),
            ("bom\u{feff}x", false),
            ("ls\u{2028}x", false),
            ("word\u{2060}joiner", false),
            // legitimate names pass
            ("日本語のフォルダ", true),
            ("emoji-\u{1f600}", true),
            ("space in name", true),
            ("ユーザー テスト", true),
            ("نص\u{200c}عربي", true), // zero width non-joiner is part of Persian spelling
            ("a'b\"c", true),
        ] {
            let p = t.path().join(name);
            if fs::create_dir_all(&p).is_err() {
                continue; // a filesystem that cannot hold the name
            }
            let got = check_workspace(&p, &e);
            if ok {
                assert_eq!(got, Ok(p.clone()), "{name:?} must pass");
            } else {
                assert_eq!(
                    got,
                    Err(WorkspaceError::Refused(Reason::BadName)),
                    "{name:?}"
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_path_that_is_not_utf8_is_refused() {
        use std::os::unix::ffi::OsStrExt;
        let t = TmpDir::new("utf8");
        let e = env("/nowhere/u", &[], false);
        let bad = t.path().join(std::ffi::OsStr::from_bytes(b"caf\xe9"));
        if fs::create_dir_all(&bad).is_ok() {
            assert_eq!(
                check_workspace(&bad, &e),
                Err(WorkspaceError::Refused(Reason::NotUtf8))
            );
        }
    }

    #[test]
    fn a_path_longer_than_the_protocol_takes_is_refused() {
        let t = TmpDir::new("long");
        let e = env("/nowhere/u", &[], false);
        let mut p = t.path().to_path_buf();
        // build nested folders (each name under the per-name limit) until the path passes MAX_CWD_CHARS
        let seg = "d".repeat(100);
        while p.to_string_lossy().chars().count() <= MAX_CWD_CHARS {
            p.push(&seg);
        }
        if fs::create_dir_all(&p).is_ok() {
            assert_eq!(
                check_workspace(&p, &e),
                Err(WorkspaceError::Refused(Reason::TooLong))
            );
        }
    }

    #[test]
    fn default_frapto_places_follow_the_go_rules() {
        let vars = |pairs: Vec<(&'static str, &'static str)>| {
            move |k: &str| {
                pairs
                    .iter()
                    .find(|(n, _)| *n == k)
                    .map(|(_, v)| v.to_string())
            }
        };
        let d = |e: &WorkspaceEnv| -> Vec<String> {
            e.frapto_dirs
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect()
        };
        let home = Some(PathBuf::from("/home/u"));
        // Linux defaults
        let e = WorkspaceEnv::from_vars(Platform::Linux, home.clone(), vars(vec![]));
        assert_eq!(
            d(&e),
            [
                "/home/u/.config/frapto",
                "/home/u/.local/share/frapto",
                "/home/u/.local/share/dev.frapto.desktop",
                "/home/u/.config/dev.frapto.desktop"
            ]
        );
        assert!(!e.case_insensitive);
        // XDG overrides and the runtime dir, an empty value counts as unset
        let e = WorkspaceEnv::from_vars(
            Platform::Linux,
            home.clone(),
            vars(vec![
                ("XDG_CONFIG_HOME", "/xc"),
                ("XDG_DATA_HOME", ""),
                ("XDG_RUNTIME_DIR", "/run/user/1"),
            ]),
        );
        let got = d(&e);
        assert!(got.contains(&"/xc/frapto".to_string()));
        assert!(got.contains(&"/home/u/.local/share/frapto".to_string()));
        assert!(got.contains(&"/run/user/1/frapto".to_string()));
        // FRAPTO_HOME wins the list's first place; a relative one is left out
        let e = WorkspaceEnv::from_vars(
            Platform::Linux,
            home.clone(),
            vars(vec![("FRAPTO_HOME", "/fh")]),
        );
        assert_eq!(d(&e)[0], "/fh");
        let e = WorkspaceEnv::from_vars(
            Platform::Linux,
            home.clone(),
            vars(vec![("FRAPTO_HOME", "rel/fh")]),
        );
        assert!(!d(&e).iter().any(|p| p.contains("rel/fh")));
        // macOS and Windows
        let e = WorkspaceEnv::from_vars(Platform::MacOs, home.clone(), vars(vec![]));
        assert_eq!(d(&e)[0], "/home/u/Library/Application Support/Frapto");
        assert!(e.case_insensitive);
        let e = WorkspaceEnv::from_vars(
            Platform::Windows,
            Some(PathBuf::from("C:\\Users\\u")),
            vars(vec![("APPDATA", "C:\\Users\\u\\AppData\\Roaming")]),
        );
        assert!(e.case_insensitive);
        // (on a Unix host these drive paths are not absolute and so are dropped: the strings are what is built)
        let e2 =
            WorkspaceEnv::from_vars(Platform::Windows, None, vars(vec![("FRAPTO_HOME", "/fh")]));
        assert_eq!(d(&e2), ["/fh"]);
    }
}
