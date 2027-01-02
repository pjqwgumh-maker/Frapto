// SPDX-License-Identifier: Apache-2.0
//! Orphan sweep for the app-server child (plan D4). Linux only.
//!
//! When the child had to be killed with SIGKILL it could not clean up, and the commands it started
//! may live on. Every process of the child's tree carries `FRAPTO_CHILD_MARK=<mark>` in its
//! environment (the mark is set by `appserver_env::build_env`), so the survivors are found by
//! reading `/proc/<pid>/environ`. The rules are those of `sweepOrphans` in
//! `packages/agent-core/src/shell/marker.ts`, re-implemented here:
//!
//! - only directory names that are plain decimal pids (no sign, no leading zero, no suffix);
//! - never this process or one of its parents;
//! - only a process whose `environ` file is owned by the same uid;
//! - the entry must equal `FRAPTO_CHILD_MARK=<mark>` exactly (a prefix or a longer value is no match);
//! - the entry is checked a second time right before the signal (a recycled pid carries another environment);
//! - the mark itself must be 16 to 64 lower-case hex digits, otherwise nothing matches;
//! - a process whose `environ` is over 1 MiB and does not show the mark in the first MiB is reported as
//!   `skipped` (unknown), never as clean;
//! - after the signals the table is read again for a short grace period: what still carries the mark is
//!   `remaining`. SIGTERM delivered is not the same as the process gone.
//!
//! The signal is SIGTERM, sent with `libc::kill` (an absolute call; no `kill` program from `PATH`).
//! No process group is signalled: a group kill could reach processes that are not ours.

use std::fs::File;
use std::io::Read;
use std::path::Path;

/// The environment variable that carries the mark.
const MARK_VAR: &str = "FRAPTO_CHILD_MARK";
/// The most of one `environ` that is read. A longer one is cut; an entry beyond the cut is not found.
const MAX_ENVIRON_BYTES: u64 = 1024 * 1024;
/// The pause between two reads of the process table after the signals.
#[cfg(target_os = "linux")]
const PAUSE: std::time::Duration = std::time::Duration::from_millis(50);
/// How far up the parents of the caller are followed.
const MAX_ANCESTORS: usize = 64;

/// What a sweep did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SweepReport {
    /// This platform cannot be swept (macOS, Windows, or no readable process table). The screen says so.
    Unsupported,
    /// `signalled` got SIGTERM; `failed` carried the mark but the signal did not go through; `skipped`
    /// have an environment over the read cap (whether they carry the mark is unknown); `remaining` still
    /// carried the mark when the grace period after the signal ran out (a process that ignores SIGTERM).
    Done {
        signalled: Vec<u32>,
        failed: Vec<u32>,
        skipped: Vec<u32>,
        remaining: Vec<u32>,
    },
    /// The waiting for the child's own end used up the time there was (an exit in a hurry): nothing is known.
    NotFinished,
}

/// True for 16 to 64 lower-case hex digits and nothing else.
pub fn is_mark(mark: &str) -> bool {
    (16..=64).contains(&mark.len()) && mark.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A decimal pid directory name: non-empty, digits only, first digit not 0.
fn pid_of(name: &str) -> Option<u32> {
    let b = name.as_bytes();
    if b.is_empty() || b[0] == b'0' || !b.iter().all(u8::is_ascii_digit) {
        return None;
    }
    name.parse::<u32>().ok()
}

/// What reading one process's `environ` showed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Carry {
    Yes,
    No,
    /// The environment is longer than [`MAX_ENVIRON_BYTES`] and the mark is not in the part that was read.
    TooBig,
}

/// Whether `proc_root/<pid>/environ` holds exactly `wanted` as one entry and belongs to `uid`.
#[cfg(unix)]
fn carries(proc_root: &Path, pid: u32, wanted: &[u8], uid: u32) -> Carry {
    use std::os::unix::fs::MetadataExt;
    let file = proc_root.join(pid.to_string()).join("environ");
    let Ok(meta) = std::fs::metadata(&file) else {
        return Carry::No;
    };
    if meta.uid() != uid {
        return Carry::No; // another user's process
    }
    let Ok(f) = File::open(&file) else {
        return Carry::No;
    };
    let mut buf = Vec::new();
    // one byte more than the cap: that is how a longer environment is told from one of exactly the cap
    if f.take(MAX_ENVIRON_BYTES + 1).read_to_end(&mut buf).is_err() {
        return Carry::No;
    }
    let too_big = buf.len() as u64 > MAX_ENVIRON_BYTES;
    if too_big {
        buf.truncate(MAX_ENVIRON_BYTES as usize);
    }
    let mut parts: Vec<&[u8]> = buf.split(|b| *b == 0).collect();
    // Cut at the cap: the last piece may be the front of a longer entry. It is not used.
    if too_big {
        parts.pop();
    }
    if parts.contains(&wanted) {
        Carry::Yes
    } else if too_big {
        Carry::TooBig
    } else {
        Carry::No
    }
}

#[cfg(not(unix))]
fn carries(_: &Path, _: u32, _: &[u8], _: u32) -> Carry {
    Carry::No
}

/// The caller and its parents, from the `stat` file of each (field 4, after the parenthesised name).
fn lineage(proc_root: &Path, self_pid: u32) -> Vec<u32> {
    let mut out = vec![self_pid];
    let mut pid = self_pid;
    for _ in 0..MAX_ANCESTORS {
        let Ok(stat) = std::fs::read(proc_root.join(pid.to_string()).join("stat")) else {
            break;
        };
        let Some(close) = stat.iter().rposition(|b| *b == b')') else {
            break;
        };
        let rest = String::from_utf8_lossy(&stat[close + 1..]).into_owned();
        // after ")": " S ppid ..." -> state, ppid
        let Some(ppid) = rest
            .split_whitespace()
            .nth(1)
            .and_then(|p| p.parse::<u32>().ok())
        else {
            break;
        };
        if ppid == 0 || out.contains(&ppid) {
            break;
        }
        out.push(ppid);
        pid = ppid;
    }
    out
}

/// Who carries the mark right now: `(carriers, too_big)`. `None` when the process table cannot be read.
fn scan(wanted: &[u8], proc_root: &Path, spared: &[u32], uid: u32) -> Option<(Vec<u32>, Vec<u32>)> {
    let dir = std::fs::read_dir(proc_root).ok()?;
    let mut pids: Vec<u32> = dir
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().to_str().and_then(pid_of))
        .collect();
    pids.sort_unstable();
    let (mut yes, mut big) = (Vec::new(), Vec::new());
    for pid in pids {
        if spared.contains(&pid) {
            continue;
        }
        match carries(proc_root, pid, wanted, uid) {
            Carry::Yes => yes.push(pid),
            Carry::TooBig => big.push(pid),
            Carry::No => {}
        }
    }
    Some((yes, big))
}

/// The sweep with the signal injected (a test seam). `signal(pid)` returns whether it went through.
/// After the signals the table is read again: `wait()` is called between the reads (it pauses and says
/// whether there is more time), so what ignored the signal is reported as `remaining`, not as swept.
/// Not Linux-gated so that it can be tested against a fake tree anywhere; `sweep` is.
pub fn sweep_with(
    mark: &str,
    proc_root: &Path,
    self_pid: u32,
    uid: u32,
    signal: &mut dyn FnMut(u32) -> bool,
    wait: &mut dyn FnMut() -> bool,
) -> SweepReport {
    // A mark that is not one matches nothing (an empty value must never match every process).
    if !is_mark(mark) {
        return SweepReport::Done {
            signalled: vec![],
            failed: vec![],
            skipped: vec![],
            remaining: vec![],
        };
    }
    let wanted = format!("{MARK_VAR}={mark}").into_bytes();
    let spared = lineage(proc_root, self_pid);
    let Some((carriers, mut skipped)) = scan(&wanted, proc_root, &spared, uid) else {
        return SweepReport::Unsupported;
    };
    let mut signalled = Vec::new();
    let mut failed = Vec::new();
    for pid in carriers {
        // Once more, right before the signal: a pid recycled meanwhile carries something else.
        if carries(proc_root, pid, &wanted, uid) != Carry::Yes {
            continue;
        }
        if signal(pid) {
            signalled.push(pid);
        } else {
            failed.push(pid);
        }
    }
    let mut remaining = Vec::new();
    if !signalled.is_empty() {
        while let Some((still, big)) = scan(&wanted, proc_root, &spared, uid) {
            skipped.extend(big);
            remaining = still
                .into_iter()
                .filter(|p| signalled.contains(p))
                .collect();
            if remaining.is_empty() || !wait() {
                break;
            }
        }
    }
    skipped.sort_unstable();
    skipped.dedup();
    SweepReport::Done {
        signalled,
        failed,
        skipped,
        remaining,
    }
}

/// SIGTERM by an absolute `libc::kill`. Never a `kill` program, never a negative pid (no group).
#[cfg(unix)]
fn term(pid: u32) -> bool {
    let Ok(p) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if p <= 0 {
        return false;
    }
    // SAFETY: plain system call with a positive pid and a valid signal number.
    unsafe { libc::kill(p, libc::SIGTERM) == 0 }
}

/// Sweeps the processes that carry `mark`. Linux only; `Unsupported` elsewhere.
#[cfg(target_os = "linux")]
pub fn sweep(
    mark: &str,
    proc_root: &Path,
    self_pid: u32,
    uid: u32,
    grace: std::time::Duration,
) -> SweepReport {
    let start = std::time::Instant::now();
    let mut wait = || {
        if start.elapsed() >= grace {
            return false;
        }
        std::thread::sleep(PAUSE.min(grace.saturating_sub(start.elapsed())));
        true
    };
    sweep_with(mark, proc_root, self_pid, uid, &mut term, &mut wait)
}

#[cfg(not(target_os = "linux"))]
pub fn sweep(
    _mark: &str,
    _proc_root: &Path,
    _self_pid: u32,
    _uid: u32,
    _grace: std::time::Duration,
) -> SweepReport {
    SweepReport::Unsupported
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    const MARK: &str = "0123456789abcdef0123456789abcdef";

    struct Tree(PathBuf);
    impl Tree {
        fn new() -> Self {
            static N: AtomicU32 = AtomicU32::new(0);
            loop {
                let nanos = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.subsec_nanos())
                    .unwrap_or(0);
                let p = std::env::temp_dir().join(format!(
                    "frapto-sweep-{}-{}-{nanos}",
                    std::process::id(),
                    N.fetch_add(1, Ordering::SeqCst)
                ));
                if fs::create_dir(&p).is_ok() {
                    return Tree(p);
                }
            }
        }
        fn proc(&self, name: &str, environ: &[u8], ppid: Option<u32>) {
            let d = self.0.join(name);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("environ"), environ).unwrap();
            if let Some(pp) = ppid {
                fs::write(d.join("stat"), format!("{name} (a) b) S {pp} 1 1 0\n")).unwrap();
            }
        }
        fn uid(&self) -> u32 {
            fs::metadata(&self.0).unwrap().uid()
        }
        fn run(&self, mark: &str, self_pid: u32, uid: u32) -> (SweepReport, Vec<u32>) {
            let mut seen = Vec::new();
            let r = sweep_with(
                mark,
                &self.0,
                self_pid,
                uid,
                &mut |p| {
                    seen.push(p);
                    true
                },
                &mut || false,
            );
            (r, seen)
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn env(entries: &[&str]) -> Vec<u8> {
        let mut v = Vec::new();
        for e in entries {
            v.extend_from_slice(e.as_bytes());
            v.push(0);
        }
        v
    }

    #[test]
    fn selects_only_exact_mark_same_uid_not_self() {
        let t = Tree::new();
        let good = env(&["A=1", &format!("FRAPTO_CHILD_MARK={MARK}"), "B=2"]);
        t.proc("100", &good, None);
        t.proc("200", &good, None); // self
        t.proc("300", &env(&["A=1"]), None);
        t.proc("400", &good, None);
        let (r, seen) = t.run(MARK, 200, t.uid());
        assert_eq!(seen, vec![100, 400]);
        assert_eq!(
            r,
            SweepReport::Done {
                signalled: vec![100, 400],
                failed: vec![],
                skipped: vec![],
                // the fake tree does not end a process on a signal: both are still there
                remaining: vec![100, 400],
            }
        );
    }

    #[test]
    fn other_uid_is_never_touched() {
        let t = Tree::new();
        t.proc("100", &env(&[&format!("FRAPTO_CHILD_MARK={MARK}")]), None);
        let (_, seen) = t.run(MARK, 999, t.uid().wrapping_add(1));
        assert!(seen.is_empty());
    }

    #[test]
    fn partial_and_longer_marks_do_not_match() {
        let t = Tree::new();
        let longer = format!("FRAPTO_CHILD_MARK={MARK}0");
        let shorter = format!("FRAPTO_CHILD_MARK={}", &MARK[..31]);
        let prefixed = format!("XFRAPTO_CHILD_MARK={MARK}");
        let upper = format!("FRAPTO_CHILD_MARK={}", MARK.to_uppercase());
        t.proc("101", &env(&[&longer]), None);
        t.proc("102", &env(&[&shorter]), None);
        t.proc("103", &env(&[&prefixed]), None);
        t.proc("104", &env(&[&upper]), None);
        // the mark inside another value is not an entry
        t.proc("105", &env(&[&format!("X=FRAPTO_CHILD_MARK={MARK}")]), None);
        // one entry run together with the next (no NUL between): not an entry
        t.proc(
            "106",
            format!("FRAPTO_CHILD_MARK={MARK}Z=1\0").as_bytes(),
            None,
        );
        let (_, seen) = t.run(MARK, 999, t.uid());
        assert!(seen.is_empty(), "matched {seen:?}");
    }

    #[test]
    fn only_plain_decimal_pid_directories_count() {
        let t = Tree::new();
        let good = env(&[&format!("FRAPTO_CHILD_MARK={MARK}")]);
        for n in [
            "0100",
            "+100",
            "-5",
            "1e3",
            "10a",
            "self",
            "thread-self",
            " 7",
            "0",
            "99999999999",
        ] {
            t.proc(n, &good, None);
        }
        let (_, seen) = t.run(MARK, 999, t.uid());
        assert!(seen.is_empty(), "matched {seen:?}");
        t.proc("4242", &good, None);
        let (_, seen) = t.run(MARK, 999, t.uid());
        assert_eq!(seen, vec![4242]);
    }

    #[test]
    fn parents_of_the_caller_are_spared() {
        let t = Tree::new();
        let good = env(&[&format!("FRAPTO_CHILD_MARK={MARK}")]);
        t.proc("300", &good, Some(200)); // self, parent 200
        t.proc("200", &good, Some(100)); // parent, grandparent 100
        t.proc("100", &good, Some(1));
        t.proc("500", &good, Some(1)); // unrelated
        let (_, seen) = t.run(MARK, 300, t.uid());
        assert_eq!(seen, vec![500]);
    }

    #[test]
    fn a_bad_mark_matches_nothing() {
        let t = Tree::new();
        t.proc("100", &env(&["FRAPTO_CHILD_MARK="]), None);
        t.proc("101", &env(&["FRAPTO_CHILD_MARK=abc"]), None);
        for bad in [
            "",
            "abc",
            "ABCDEF0123456789ABCDEF",
            "0123456789abcdeg",
            &"a".repeat(65),
        ] {
            let (r, seen) = t.run(bad, 999, t.uid());
            assert!(seen.is_empty(), "{bad:?}");
            assert_eq!(
                r,
                SweepReport::Done {
                    signalled: vec![],
                    failed: vec![],
                    skipped: vec![],
                    remaining: vec![],
                }
            );
        }
    }

    #[test]
    fn an_unreadable_process_table_is_unsupported() {
        let t = Tree::new();
        let missing = t.0.join("nope");
        let r = sweep_with(MARK, &missing, 1, 0, &mut |_| true, &mut || false);
        assert_eq!(r, SweepReport::Unsupported);
    }

    #[test]
    fn failed_signals_are_reported_apart() {
        let t = Tree::new();
        let good = env(&[&format!("FRAPTO_CHILD_MARK={MARK}")]);
        t.proc("100", &good, None);
        t.proc("101", &good, None);
        let r = sweep_with(MARK, &t.0, 999, t.uid(), &mut |p| p == 101, &mut || false);
        assert_eq!(
            r,
            SweepReport::Done {
                signalled: vec![101],
                failed: vec![100],
                skipped: vec![],
                remaining: vec![101],
            }
        );
    }

    #[test]
    fn an_environment_over_the_cap_is_skipped_and_said_so() {
        let t = Tree::new();
        // the mark is past the first MiB: not found, but not "clean" either
        let mut big = vec![b'A'; MAX_ENVIRON_BYTES as usize];
        big.push(0);
        big.extend_from_slice(format!("FRAPTO_CHILD_MARK={MARK}\0").as_bytes());
        t.proc("100", &big, None);
        // exactly the cap, mark inside: found
        let mut exact = format!("FRAPTO_CHILD_MARK={MARK}\0").into_bytes();
        exact.resize(MAX_ENVIRON_BYTES as usize, b'B');
        t.proc("101", &exact, None);
        // over the cap but the mark is in the first MiB: found
        let mut early = format!("FRAPTO_CHILD_MARK={MARK}\0").into_bytes();
        early.resize(MAX_ENVIRON_BYTES as usize + 10, b'C');
        t.proc("102", &early, None);
        let (r, seen) = t.run(MARK, 999, t.uid());
        assert_eq!(seen, vec![101, 102]);
        match r {
            SweepReport::Done { skipped, .. } => assert_eq!(skipped, vec![100]),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn what_ignores_the_signal_is_remaining_and_what_ends_in_the_grace_is_not() {
        let t = Tree::new();
        let good = env(&[&format!("FRAPTO_CHILD_MARK={MARK}")]);
        t.proc("100", &good, None); // ends after the second pause
        t.proc("101", &good, None); // ignores SIGTERM
        let root = t.0.clone();
        let mut pauses = 0;
        let r = sweep_with(MARK, &t.0, 999, t.uid(), &mut |_| true, &mut || {
            pauses += 1;
            if pauses == 2 {
                fs::remove_dir_all(root.join("100")).unwrap();
            }
            pauses < 4
        });
        assert_eq!(
            pauses, 4,
            "it waits while something remains and there is time"
        );
        assert_eq!(
            r,
            SweepReport::Done {
                signalled: vec![100, 101],
                failed: vec![],
                skipped: vec![],
                remaining: vec![101],
            }
        );
    }

    #[test]
    fn nothing_signalled_means_no_grace_is_spent() {
        let t = Tree::new();
        t.proc("100", &env(&["A=1"]), None);
        let mut waited = false;
        let r = sweep_with(MARK, &t.0, 999, t.uid(), &mut |_| true, &mut || {
            waited = true;
            true
        });
        assert!(!waited);
        assert!(matches!(r, SweepReport::Done { ref signalled, .. } if signalled.is_empty()));
    }

    #[test]
    fn when_everything_ends_at_once_the_wait_is_not_used() {
        let t = Tree::new();
        let good = env(&[&format!("FRAPTO_CHILD_MARK={MARK}")]);
        t.proc("100", &good, None);
        let root = t.0.clone();
        let mut waited = false;
        let r = sweep_with(
            MARK,
            &t.0,
            999,
            t.uid(),
            &mut |p| {
                fs::remove_dir_all(root.join(p.to_string())).unwrap();
                true
            },
            &mut || {
                waited = true;
                true
            },
        );
        assert!(!waited);
        assert_eq!(
            r,
            SweepReport::Done {
                signalled: vec![100],
                failed: vec![],
                skipped: vec![],
                remaining: vec![],
            }
        );
    }

    #[test]
    fn a_process_without_an_environ_is_skipped() {
        let t = Tree::new();
        fs::create_dir_all(t.0.join("100")).unwrap(); // zombie: no readable environ
        let (_, seen) = t.run(MARK, 999, t.uid());
        assert!(seen.is_empty());
    }
}
