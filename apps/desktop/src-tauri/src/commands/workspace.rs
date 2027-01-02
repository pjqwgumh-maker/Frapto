// SPDX-License-Identifier: Apache-2.0
//! The `workspace_*` and `node_check` commands (phase 4b, plan D6, D8, D9): how a folder becomes a
//! workspace, and the Node check that gates the coding screen.
//!
//! The rule that matters: **the page never names a folder.** `workspace_pick` opens the native folder
//! dialog from Rust (the page holds no dialog permission), canonicalises the answer and applies the
//! folder rules (`workspace_rules`: not `/`, not home, not a system folder, not Frapto's own). The folders
//! that passed are the *allowed set* ([`AllowedCwds`]); the write guard (`appserver_guard`) lets a `cwd`
//! through only if it is byte for byte one of them. Everything else here takes a path from the page and
//! accepts it only when it is already in that set (`workspace_check`, `workspace_touch`) or only to
//! remove it (`workspace_forget`).
//!
//! A folder saved in `desktop.db` (`workspace_list`) is not trusted either: it is checked again, at once,
//! and only if it passes and is still the same canonical path is it put back in the allowed set. One that
//! fails is listed as `usable: false` (so it can be forgotten) and never reaches the guard.
//!
//! Delete-all: `store_remove_all` removes conversations and deliberately keeps this list (task 5). A
//! "delete all my data" action of the page must also call `workspace_forget` for every entry of
//! `workspace_list` (folder paths can name projects).
//!
//! The decisions are methods of [`WorkspaceService`] over small traits, so `cargo test` covers them without
//! a window. The Tauri glue at the bottom (the dialog) is UNVERIFIED here.
//!
//! Errors are [`Code`]s only. Nothing here prints or logs.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use desktop_store::caps::workspace_label;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use super::cmd_error::{blocking, CmdResult, Code};
use super::node_check::{check_node, SystemNodeProbe};
use super::store::{now_ms, StoreState};
use super::workspace_rules::{check_workspace, Platform, WorkspaceEnv};

/// The most folders the allowed set holds at once. A person picks a few; the oldest go first.
pub const MAX_ALLOWED: usize = 64;

/// The folders the person picked (or that passed the check again after being saved): canonical, as the
/// rules returned them. Shared with the write guard.
#[derive(Debug, Default)]
pub struct AllowedCwds(Mutex<Vec<PathBuf>>);

impl AllowedCwds {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<PathBuf>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Adds the path (once); beyond [`MAX_ALLOWED`] the oldest entry is dropped.
    pub fn add(&self, path: PathBuf) {
        let mut set = self.lock();
        if set.contains(&path) {
            return;
        }
        set.push(path);
        if set.len() > MAX_ALLOWED {
            set.remove(0);
        }
    }

    /// Byte-for-byte: `/a/b/` and `/a/b` are different strings, and only one of them was ever admitted.
    pub fn contains(&self, path: &str) -> bool {
        self.lock().iter().any(|p| p.to_str() == Some(path))
    }

    pub fn remove(&self, path: &str) {
        self.lock().retain(|p| p.to_str() != Some(path));
    }

    pub fn snapshot(&self) -> Vec<PathBuf> {
        self.lock().clone()
    }
}

/// `\\?\C:\x` is `C:\x` and `\\?\UNC\srv\share` is `\\srv\share` (what Windows' `canonicalize` returns
/// is not the form the protocol's `cwd` takes). Any other text is returned as it is.
pub fn strip_verbatim(s: &str) -> String {
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        if !rest.is_empty() {
            return format!(r"\\{rest}");
        }
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        let b = rest.as_bytes();
        if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\' {
            return rest.to_string();
        }
    }
    s.to_string()
}

/// A saved folder as `desktop-store` keeps it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredWorkspace {
    pub path: String,
    pub label: String,
    pub last_used: u64,
    pub created_at: u64,
}

/// The saved list. The real one is `StoreState`; the error is the store's own code word.
pub trait WorkspaceStore: Send + Sync {
    fn list(&self) -> Result<Vec<StoredWorkspace>, String>;
    fn touch(&self, path: &str, now: u64) -> Result<StoredWorkspace, String>;
    fn forget(&self, path: &str) -> Result<(), String>;
}

/// The native folder dialog (blocking). `Ok(None)` is "the person closed it".
pub trait Picker {
    fn pick(&self) -> Result<Option<PathBuf>, ()>;
}

pub struct WorkspaceService {
    env: WorkspaceEnv,
    allowed: Arc<AllowedCwds>,
    store: Arc<dyn WorkspaceStore>,
}

impl WorkspaceService {
    pub fn new(
        env: WorkspaceEnv,
        allowed: Arc<AllowedCwds>,
        store: Arc<dyn WorkspaceStore>,
    ) -> Self {
        WorkspaceService {
            env,
            allowed,
            store,
        }
    }

    /// The folder rules applied to `path`: its canonical form (without a Windows verbatim prefix) as the
    /// text the guard will compare a `cwd` to.
    fn vet(&self, path: &Path) -> Result<String, Code> {
        let canon = check_workspace(path, &self.env)?;
        let text = canon.to_str().ok_or(Code::Refused)?;
        Ok(strip_verbatim(text))
    }

    /// Opens the picker, checks the folder, admits it. `Ok(None)`: the dialog was closed.
    pub fn pick(&self, picker: &dyn Picker) -> Result<Option<Value>, Code> {
        let Some(picked) = picker.pick().map_err(|_| Code::Io)? else {
            return Ok(None);
        };
        let path = self.vet(&picked)?;
        self.allowed.add(PathBuf::from(&path));
        Ok(Some(
            json!({ "path": path, "label": workspace_label(&path) }),
        ))
    }

    /// `{ isGit }` for a folder that is in the allowed set.
    pub fn check(&self, path: &str) -> Result<Value, Code> {
        if !self.allowed.contains(path) {
            return Err(Code::Refused);
        }
        // `.git` is a folder in a clone and a file in a worktree; only its presence is looked at
        let is_git = std::fs::symlink_metadata(Path::new(path).join(".git")).is_ok();
        Ok(json!({ "isGit": is_git }))
    }

    /// The saved folders, each re-checked: `{ path, label, lastUsed, createdAt, usable }`.
    pub fn list(&self) -> Result<Value, Code> {
        let rows = self.store.list().map_err(|c| Code::from_store(&c))?;
        let mut out = Vec::with_capacity(rows.len());
        for w in rows {
            let usable = self
                .vet(Path::new(&w.path))
                .is_ok_and(|canonical| canonical == w.path);
            if usable {
                self.allowed.add(PathBuf::from(&w.path));
            } else {
                self.allowed.remove(&w.path);
            }
            out.push(listed(&w, usable));
        }
        Ok(Value::Array(out))
    }

    /// Marks a folder of the allowed set as just used (saves it).
    pub fn touch(&self, path: &str, now: u64) -> Result<Value, Code> {
        if !self.allowed.contains(path) {
            return Err(Code::Refused);
        }
        // the rules again, now: a folder that has gone or changed since it was admitted is not saved
        match self.vet(Path::new(path)) {
            Ok(canonical) if canonical == path => {}
            Ok(_) => {
                self.allowed.remove(path);
                return Err(Code::Refused);
            }
            Err(e) => {
                self.allowed.remove(path);
                return Err(e);
            }
        }
        let w = self
            .store
            .touch(path, now)
            .map_err(|c| Code::from_store(&c))?;
        Ok(listed(&w, true))
    }

    /// Removes a folder from the saved list and from the allowed set. Any path: removing is always safe.
    pub fn forget(&self, path: &str) -> Result<(), Code> {
        self.store.forget(path).map_err(|c| Code::from_store(&c))?;
        self.allowed.remove(path);
        Ok(())
    }
}

fn listed(w: &StoredWorkspace, usable: bool) -> Value {
    json!({
        "path": w.path,
        "label": w.label,
        "lastUsed": w.last_used,
        "createdAt": w.created_at,
        "usable": usable,
    })
}

// ---- the saved list over the real store

/// `WorkspaceStore` over the app's `StoreState` (the `workspaceList|Touch|Forget` operations).
pub struct StoreWorkspaces(pub StoreState);

impl WorkspaceStore for StoreWorkspaces {
    fn list(&self) -> Result<Vec<StoredWorkspace>, String> {
        let v = self
            .0
            .run("workspaceList", Some(&json!({})))
            .map_err(str::to_string)?;
        let arr = v.as_array().ok_or_else(|| "io".to_string())?;
        arr.iter()
            .map(|w| stored_of(w).ok_or_else(|| "io".to_string()))
            .collect()
    }

    fn touch(&self, path: &str, now: u64) -> Result<StoredWorkspace, String> {
        let v = self
            .0
            .run("workspaceTouch", Some(&json!({ "path": path, "now": now })))
            .map_err(str::to_string)?;
        stored_of(&v).ok_or_else(|| "io".to_string())
    }

    fn forget(&self, path: &str) -> Result<(), String> {
        self.0
            .run("workspaceForget", Some(&json!({ "path": path })))
            .map(|_| ())
            .map_err(str::to_string)
    }
}

fn stored_of(v: &Value) -> Option<StoredWorkspace> {
    Some(StoredWorkspace {
        path: v.get("path")?.as_str()?.to_string(),
        label: v.get("label")?.as_str()?.to_string(),
        last_used: v.get("lastUsed")?.as_u64()?,
        created_at: v.get("createdAt")?.as_u64()?,
    })
}

// ---- the Tauri glue (UNVERIFIED: needs a window)

/// The managed state of the `workspace_*` commands.
#[derive(Clone)]
pub struct WorkspaceState(pub Arc<WorkspaceService>);

impl WorkspaceState {
    pub fn new(
        env: WorkspaceEnv,
        allowed: Arc<AllowedCwds>,
        store: Arc<dyn WorkspaceStore>,
    ) -> Self {
        WorkspaceState(Arc::new(WorkspaceService::new(env, allowed, store)))
    }
}

/// The folder rules' environment from the real one: home, and the variables Frapto's own folders follow.
pub fn workspace_env(app: &AppHandle) -> WorkspaceEnv {
    let home = app.path().home_dir().ok();
    WorkspaceEnv::from_vars(Platform::current(), home, |k| std::env::var(k).ok())
}

struct DialogPicker(AppHandle);

impl Picker for DialogPicker {
    fn pick(&self) -> Result<Option<PathBuf>, ()> {
        // Blocks until the person answers: only ever called from a blocking thread.
        match self.0.dialog().file().blocking_pick_folder() {
            None => Ok(None),
            Some(p) => p.into_path().map(Some).map_err(|_| ()),
        }
    }
}

/// The native folder dialog, opened from Rust. `null` when the person closes it.
#[tauri::command]
pub async fn workspace_pick(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
) -> CmdResult<Option<Value>> {
    let svc = state.0.clone();
    blocking(move || svc.pick(&DialogPicker(app))).await
}

#[tauri::command]
pub async fn workspace_check(state: State<'_, WorkspaceState>, path: String) -> CmdResult<Value> {
    let svc = state.0.clone();
    blocking(move || svc.check(&path)).await
}

/// `{ ok, major? }` (see `node_check`). Never starts the app-server.
#[tauri::command]
pub async fn node_check() -> CmdResult<Value> {
    blocking(|| Ok(check_node(&SystemNodeProbe::new()).0.to_json())).await
}

#[tauri::command]
pub async fn workspace_list(state: State<'_, WorkspaceState>) -> CmdResult<Value> {
    let svc = state.0.clone();
    blocking(move || svc.list()).await
}

#[tauri::command]
pub async fn workspace_touch(state: State<'_, WorkspaceState>, path: String) -> CmdResult<Value> {
    let svc = state.0.clone();
    blocking(move || svc.touch(&path, now_ms())).await
}

#[tauri::command]
pub async fn workspace_forget(state: State<'_, WorkspaceState>, path: String) -> CmdResult<()> {
    let svc = state.0.clone();
    blocking(move || svc.forget(&path)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::workspace_rules::Reason;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> TempDir {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            loop {
                let n = NEXT.fetch_add(1, Ordering::SeqCst);
                let p = std::env::temp_dir()
                    .join(format!("frapto-workspace-cmd-{}-{n}", std::process::id()));
                if fs::create_dir(&p).is_ok() {
                    return TempDir(p.canonicalize().unwrap());
                }
            }
        }
        fn dir(&self, name: &str) -> PathBuf {
            let p = self.0.join(name);
            fs::create_dir_all(&p).unwrap();
            p
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct MemStore {
        rows: Mutex<Vec<StoredWorkspace>>,
        calls: Mutex<Vec<String>>,
        fail_with: Mutex<Option<String>>,
    }

    impl MemStore {
        fn with(paths: &[&str]) -> Arc<MemStore> {
            let s = MemStore::default();
            for (i, p) in paths.iter().enumerate() {
                s.rows.lock().unwrap().push(StoredWorkspace {
                    path: p.to_string(),
                    label: workspace_label(p),
                    last_used: 100 - i as u64,
                    created_at: 1,
                });
            }
            Arc::new(s)
        }
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
        fn paths(&self) -> Vec<String> {
            self.rows
                .lock()
                .unwrap()
                .iter()
                .map(|r| r.path.clone())
                .collect()
        }
    }

    impl WorkspaceStore for MemStore {
        fn list(&self) -> Result<Vec<StoredWorkspace>, String> {
            self.calls.lock().unwrap().push("list".into());
            if let Some(c) = self.fail_with.lock().unwrap().clone() {
                return Err(c);
            }
            Ok(self.rows.lock().unwrap().clone())
        }
        fn touch(&self, path: &str, now: u64) -> Result<StoredWorkspace, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("touch {path} {now}"));
            if let Some(c) = self.fail_with.lock().unwrap().clone() {
                return Err(c);
            }
            let mut rows = self.rows.lock().unwrap();
            rows.retain(|r| r.path != path);
            let w = StoredWorkspace {
                path: path.to_string(),
                label: workspace_label(path),
                last_used: now,
                created_at: now,
            };
            rows.insert(0, w.clone());
            Ok(w)
        }
        fn forget(&self, path: &str) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("forget {path}"));
            if let Some(c) = self.fail_with.lock().unwrap().clone() {
                return Err(c);
            }
            self.rows.lock().unwrap().retain(|r| r.path != path);
            Ok(())
        }
    }

    struct Fixed(Result<Option<PathBuf>, ()>);
    impl Picker for Fixed {
        fn pick(&self) -> Result<Option<PathBuf>, ()> {
            self.0.clone()
        }
    }

    struct Rig {
        t: TempDir,
        svc: WorkspaceService,
        allowed: Arc<AllowedCwds>,
        store: Arc<MemStore>,
    }

    fn rig_with(paths: impl FnOnce(&TempDir) -> Vec<String>) -> Rig {
        let t = TempDir::new();
        let env = WorkspaceEnv {
            home: Some(t.dir("home")),
            frapto_dirs: vec![t.0.join("frapto-data")],
            case_insensitive: false,
        };
        fs::create_dir_all(t.0.join("frapto-data")).unwrap();
        let saved = paths(&t);
        let store = MemStore::with(&saved.iter().map(String::as_str).collect::<Vec<_>>());
        let allowed = Arc::new(AllowedCwds::default());
        let svc = WorkspaceService::new(env, allowed.clone(), store.clone());
        Rig {
            t,
            svc,
            allowed,
            store,
        }
    }

    fn rig() -> Rig {
        rig_with(|_| vec![])
    }

    fn s(p: &Path) -> String {
        p.to_str().unwrap().to_string()
    }

    // ---- AllowedCwds

    #[test]
    fn the_allowed_set_matches_byte_for_byte() {
        let a = AllowedCwds::default();
        a.add(PathBuf::from("/work/proj"));
        assert!(a.contains("/work/proj"));
        for no in [
            "/work/proj/",
            "/work/proj/.",
            "/work/./proj",
            "/work/x/../proj",
            "/WORK/proj",
            "/work/pro",
            "/work/proj2",
            "work/proj",
            "",
            "/work/proj\0",
        ] {
            assert!(!a.contains(no), "{no:?}");
        }
        a.remove("/work/proj/");
        assert!(
            a.contains("/work/proj"),
            "removing another string removes nothing"
        );
        a.remove("/work/proj");
        assert!(!a.contains("/work/proj"));
    }

    #[test]
    fn the_allowed_set_has_each_folder_once_and_a_size_limit() {
        let a = AllowedCwds::default();
        a.add(PathBuf::from("/a"));
        a.add(PathBuf::from("/a"));
        assert_eq!(a.snapshot(), vec![PathBuf::from("/a")]);
        for i in 0..MAX_ALLOWED + 10 {
            a.add(PathBuf::from(format!("/w/{i}")));
        }
        let snap = a.snapshot();
        assert_eq!(snap.len(), MAX_ALLOWED);
        assert!(!a.contains("/a"), "the oldest went first");
        assert!(
            a.contains(&format!("/w/{}", MAX_ALLOWED + 9)),
            "the newest stays"
        );
    }

    #[test]
    fn verbatim_prefixes_are_stripped_and_nothing_else_is_touched() {
        assert_eq!(strip_verbatim(r"\\?\C:\Users\me\proj"), r"C:\Users\me\proj");
        assert_eq!(
            strip_verbatim(r"\\?\UNC\srv\share\proj"),
            r"\\srv\share\proj"
        );
        for same in [
            r"C:\Users\me",
            r"\\srv\share\x",
            "/home/me/proj",
            "/home/me/\\\\?\\x",
            "",
            r"\\?\",
            r"\\?\relative",
            r"\\.\C:\x",
        ] {
            assert_eq!(strip_verbatim(same), same, "{same:?}");
        }
    }

    // ---- pick

    #[test]
    fn a_closed_dialog_is_none_and_a_broken_one_is_io() {
        let r = rig();
        assert_eq!(r.svc.pick(&Fixed(Ok(None))), Ok(None));
        assert_eq!(r.svc.pick(&Fixed(Err(()))), Err(Code::Io));
        assert!(r.allowed.snapshot().is_empty());
    }

    #[test]
    fn a_picked_folder_is_admitted_with_its_canonical_path_and_label() {
        let r = rig();
        let proj = r.t.dir("work/my project");
        // reach it by a `..` route: the canonical form is what is admitted and returned
        let via =
            r.t.0
                .join("work")
                .join("other")
                .join("..")
                .join("my project");
        fs::create_dir_all(r.t.0.join("work").join("other")).unwrap();
        let got = r.svc.pick(&Fixed(Ok(Some(via)))).unwrap().unwrap();
        assert_eq!(got, json!({ "path": s(&proj), "label": "my project" }));
        assert!(r.allowed.contains(&s(&proj)));
        assert_eq!(r.allowed.snapshot().len(), 1);
        assert!(
            r.store.calls().is_empty(),
            "picking saves nothing (touch does)"
        );
    }

    #[test]
    fn a_folder_the_rules_refuse_is_refused_and_not_admitted() {
        let r = rig();
        let home = r.t.0.join("home");
        let frapto = r.t.0.join("frapto-data");
        for p in [PathBuf::from("/"), home, frapto, PathBuf::from("/etc")] {
            if !p.exists() {
                continue;
            }
            assert_eq!(
                r.svc.pick(&Fixed(Ok(Some(p.clone())))),
                Err(Code::Refused),
                "{p:?}"
            );
        }
        assert!(r.allowed.snapshot().is_empty());
        let _ = Reason::Root;
    }

    #[test]
    fn a_missing_folder_is_not_found_and_a_file_is_invalid_and_none_is_admitted() {
        let r = rig();
        let gone = r.t.0.join("gone");
        assert_eq!(r.svc.pick(&Fixed(Ok(Some(gone)))), Err(Code::NotFound));
        let f = r.t.0.join("afile");
        fs::write(&f, "x").unwrap();
        assert_eq!(r.svc.pick(&Fixed(Ok(Some(f)))), Err(Code::Invalid));
        assert_eq!(
            r.svc.pick(&Fixed(Ok(Some(PathBuf::from("relative/dir"))))),
            Err(Code::Refused)
        );
        assert!(r.allowed.snapshot().is_empty());
    }

    // ---- check

    #[test]
    fn check_answers_only_for_a_folder_that_was_admitted() {
        let r = rig();
        let proj = r.t.dir("proj");
        fs::create_dir(proj.join(".git")).unwrap();
        // not picked yet: refused, even though it exists and is a git folder
        assert_eq!(r.svc.check(&s(&proj)), Err(Code::Refused));
        r.svc.pick(&Fixed(Ok(Some(proj.clone())))).unwrap();
        assert_eq!(r.svc.check(&s(&proj)), Ok(json!({ "isGit": true })));
        // the same folder named another way is another string: refused
        for other in [
            format!("{}/", s(&proj)),
            format!("{}/.", s(&proj)),
            format!("{}/../proj", s(&proj)),
            "relative".to_string(),
            String::new(),
            "/".to_string(),
            "/etc".to_string(),
        ] {
            assert_eq!(r.svc.check(&other), Err(Code::Refused), "{other:?}");
        }
    }

    #[test]
    fn check_sees_a_git_directory_and_a_git_file_and_nothing_else() {
        let r = rig();
        let plain = r.t.dir("plain");
        let dir_git = r.t.dir("dirgit");
        fs::create_dir(dir_git.join(".git")).unwrap();
        let file_git = r.t.dir("filegit"); // a worktree has a `.git` file
        fs::write(file_git.join(".git"), "gitdir: ../x").unwrap();
        let sub = r.t.dir("parent");
        fs::create_dir(sub.join(".git")).unwrap();
        let child = r.t.dir("parent/child"); // a `.git` above does not count
        for p in [&plain, &dir_git, &file_git, &child] {
            r.svc.pick(&Fixed(Ok(Some(p.clone())))).unwrap();
        }
        let is_git = |p: &Path| r.svc.check(&s(p)).unwrap()["isGit"].as_bool().unwrap();
        assert!(!is_git(&plain));
        assert!(is_git(&dir_git));
        assert!(is_git(&file_git));
        assert!(!is_git(&child));
    }

    // ---- list

    #[test]
    fn a_saved_folder_that_still_passes_is_usable_and_allowed_again() {
        let mut saved = String::new();
        let r = rig_with(|t| {
            saved = s(&t.dir("proj"));
            vec![saved.clone()]
        });
        assert!(
            !r.allowed.contains(&saved),
            "a saved path is not trusted by itself"
        );
        let v = r.svc.list().unwrap();
        assert_eq!(
            v,
            json!([{ "path": saved, "label": "proj", "lastUsed": 100, "createdAt": 1, "usable": true }])
        );
        assert!(r.allowed.contains(&saved));
    }

    #[test]
    fn a_saved_folder_that_no_longer_passes_is_listed_unusable_and_never_allowed() {
        let mut paths = Vec::new();
        let r = rig_with(|t| {
            let ok = s(&t.dir("ok"));
            let gone = s(&t.0.join("gone"));
            let home = s(&t.0.join("home"));
            let frapto = s(&t.0.join("frapto-data"));
            let file = t.0.join("afile");
            fs::write(&file, "x").unwrap();
            // a symlink: its canonical path is another string than the saved one
            let target = t.dir("target");
            #[cfg(unix)]
            std::os::unix::fs::symlink(&target, t.0.join("link")).unwrap();
            paths = vec![
                ok.clone(),
                gone,
                home,
                frapto,
                s(&file),
                s(&t.0.join("link")),
                "/".to_string(),
                "/etc".to_string(),
                "not/absolute".to_string(),
                String::new(),
            ];
            paths.clone()
        });
        let v = r.svc.list().unwrap();
        let arr = v.as_array().unwrap();
        assert_eq!(
            arr.len(),
            paths.len(),
            "every saved folder is listed, so it can be forgotten"
        );
        let usable: Vec<&str> = arr
            .iter()
            .filter(|w| w["usable"] == json!(true))
            .map(|w| w["path"].as_str().unwrap())
            .collect();
        assert_eq!(usable, vec![paths[0].as_str()]);
        assert_eq!(r.allowed.snapshot(), vec![PathBuf::from(&paths[0])]);
    }

    #[test]
    fn listing_again_drops_a_folder_that_has_gone_away_from_the_allowed_set() {
        let mut p = String::new();
        let r = rig_with(|t| {
            p = s(&t.dir("proj"));
            vec![p.clone()]
        });
        r.svc.list().unwrap();
        assert!(r.allowed.contains(&p));
        fs::remove_dir(&p).unwrap();
        let v = r.svc.list().unwrap();
        assert_eq!(v[0]["usable"], json!(false));
        assert!(!r.allowed.contains(&p));
    }

    #[test]
    fn list_passes_the_stores_error_as_a_fixed_word() {
        let r = rig();
        *r.store.fail_with.lock().unwrap() = Some("store_full".into());
        assert_eq!(r.svc.list(), Err(Code::Io));
        *r.store.fail_with.lock().unwrap() = Some("invalid".into());
        assert_eq!(r.svc.list(), Err(Code::Invalid));
    }

    // ---- touch

    #[test]
    fn touch_saves_only_a_folder_that_was_picked_or_listed_and_still_passes() {
        let r = rig();
        let proj = r.t.dir("proj");
        // never picked: refused and the store is not asked
        assert_eq!(r.svc.touch(&s(&proj), 500), Err(Code::Refused));
        assert!(r.store.calls().is_empty());
        r.svc.pick(&Fixed(Ok(Some(proj.clone())))).unwrap();
        let v = r.svc.touch(&s(&proj), 500).unwrap();
        assert_eq!(
            v,
            json!({ "path": s(&proj), "label": "proj", "lastUsed": 500, "createdAt": 500, "usable": true })
        );
        assert_eq!(r.store.calls(), vec![format!("touch {} 500", s(&proj))]);
    }

    #[test]
    fn touch_checks_the_rules_again_at_the_moment_of_saving() {
        let r = rig();
        let proj = r.t.dir("proj");
        r.svc.pick(&Fixed(Ok(Some(proj.clone())))).unwrap();
        fs::remove_dir(&proj).unwrap();
        assert_eq!(r.svc.touch(&s(&proj), 1), Err(Code::NotFound));
        assert!(r.store.calls().is_empty());
        // and the folder that is gone can no longer be named in a line written to the child
        assert!(!r.allowed.contains(&s(&proj)));
    }

    #[test]
    fn touch_cannot_save_a_path_spelled_differently() {
        let r = rig();
        let proj = r.t.dir("proj");
        r.svc.pick(&Fixed(Ok(Some(proj.clone())))).unwrap();
        assert_eq!(
            r.svc.touch(&format!("{}/", s(&proj)), 1),
            Err(Code::Refused)
        );
        assert_eq!(r.svc.touch("/etc", 1), Err(Code::Refused));
        assert!(r.store.calls().is_empty());
    }

    #[test]
    fn touch_reports_the_stores_failure_as_a_fixed_word() {
        let r = rig();
        let proj = r.t.dir("proj");
        r.svc.pick(&Fixed(Ok(Some(proj.clone())))).unwrap();
        *r.store.fail_with.lock().unwrap() = Some("store_full".into());
        assert_eq!(r.svc.touch(&s(&proj), 1), Err(Code::Io));
    }

    // ---- forget

    #[test]
    fn forget_removes_the_folder_from_the_list_and_from_the_allowed_set() {
        let mut p = String::new();
        let r = rig_with(|t| {
            p = s(&t.dir("proj"));
            vec![p.clone()]
        });
        r.svc.list().unwrap();
        assert!(r.allowed.contains(&p));
        assert_eq!(r.svc.forget(&p), Ok(()));
        assert!(!r.allowed.contains(&p));
        assert!(r.store.paths().is_empty());
        // a path that is not there is not an error
        assert_eq!(r.svc.forget(&p), Ok(()));
    }

    #[test]
    fn forget_works_for_a_folder_that_is_gone_and_reports_a_store_refusal_as_invalid() {
        let mut gone = String::new();
        let r = rig_with(|t| {
            gone = s(&t.0.join("gone"));
            vec![gone.clone()]
        });
        assert_eq!(r.svc.forget(&gone), Ok(()));
        assert!(r.store.paths().is_empty());
        *r.store.fail_with.lock().unwrap() = Some("invalid".into());
        assert_eq!(r.svc.forget("\u{202e}evil"), Err(Code::Invalid));
    }

    #[test]
    fn forget_leaves_the_allowed_set_alone_when_the_store_failed() {
        let r = rig();
        let proj = r.t.dir("proj");
        r.svc.pick(&Fixed(Ok(Some(proj.clone())))).unwrap();
        *r.store.fail_with.lock().unwrap() = Some("io".into());
        assert_eq!(r.svc.forget(&s(&proj)), Err(Code::Io));
        assert!(r.allowed.contains(&s(&proj)));
    }

    // ---- the real store behind the trait

    #[test]
    fn the_real_store_round_trips_through_the_trait() {
        let t = TempDir::new();
        let state = StoreState::open(Some(&t.0), 1_000);
        let ws = StoreWorkspaces(state);
        let a = ws.touch("/work/a", 10).unwrap();
        assert_eq!(
            a,
            StoredWorkspace {
                path: "/work/a".into(),
                label: "a".into(),
                last_used: 10,
                created_at: 10
            }
        );
        ws.touch("/work/b", 20).unwrap();
        let paths: Vec<String> = ws.list().unwrap().into_iter().map(|w| w.path).collect();
        assert_eq!(paths, vec!["/work/b", "/work/a"]);
        assert_eq!(ws.forget("/work/a"), Ok(()));
        assert_eq!(ws.list().unwrap().len(), 1);
        assert_eq!(ws.touch("relative", 1).unwrap_err(), "invalid");
        assert_eq!(ws.forget("relative").unwrap_err(), "invalid");
    }

    #[test]
    fn an_unavailable_store_is_io() {
        let ws = StoreWorkspaces(StoreState::unavailable());
        assert_eq!(ws.list().unwrap_err(), "io");
        assert_eq!(ws.touch("/a", 1).unwrap_err(), "io");
        assert_eq!(ws.forget("/a").unwrap_err(), "io");
    }
}
