// SPDX-License-Identifier: Apache-2.0
//! The `store_*` commands: the only way the WebView reaches the conversation database (D2, D11, D12).
//!
//! What a command is:
//! - One command per operation of `ConversationStore` (`src/store/types.ts`), each taking one JSON object
//!   `args` (camelCase, the shape of `src/store/tauriStore.ts`) and returning the operation's JSON result.
//!   The arguments are read by hand in `desktop_store::Store::apply` (a wrong type is `invalid`, never a
//!   deserialiser message that could quote the value). There is no command that takes SQL, a path or a
//!   file name: the database path is fixed in [`data_path`] and is never sent to the page.
//! - Before the store sees anything, [`guard`] refuses a payload with a string longer than the largest
//!   limit of D11 (an answer: 256 KiB), so the page cannot make the shell hold or scan a huge value. Every
//!   exact limit is then checked again, in code points or bytes, by the store itself.
//! - A failure crosses IPC as one of the six fixed codes of `StoreError` (`invalid`, `too_large`, `limit`,
//!   `not_found`, `store_full`, `io`) and as nothing else: no path, SQL, SQLite message or text the user or
//!   the model wrote. Nothing in this file prints or logs.
//! - If the database cannot be opened (a damaged file, a full disk, no permission) the app keeps running:
//!   every command answers `io`, and `store_status` says `available: false` so the page can show the gate
//!   (`store_unavailable`, Task 12) instead of a blank chat. The file is left as it was.
//! - At start-up `pending` entries left by a crash become `unknown` (D10); `store_status` reports how many.
//!   The page must not call `store_recover_pending` while a turn is running: it would turn the live
//!   `pending` entry into `unknown`.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use desktop_store::{caps, Store, StoreError};
use serde_json::{json, Value};
use tauri::State;

/// The longest string any argument may hold: the answer limit of D11 (the largest text the store takes).
pub const MAX_STRING_BYTES: usize = caps::ANSWER_BYTES;

/// `<app data dir>/data/desktop.db` (D2). The page never sees it.
pub fn data_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("data").join("desktop.db")
}

/// Milliseconds since the Unix epoch (0 if the clock is before it).
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Refuses an oversized string anywhere in the arguments (keys included).
pub fn guard(v: &Value) -> Result<(), StoreError> {
    let too_long = |s: &str| s.len() > MAX_STRING_BYTES;
    match v {
        Value::String(s) if too_long(s) => Err(StoreError::TooLarge),
        Value::Array(a) => a.iter().try_for_each(guard),
        Value::Object(o) => o.iter().try_for_each(|(k, x)| {
            if too_long(k) {
                Err(StoreError::TooLarge)
            } else {
                guard(x)
            }
        }),
        _ => Ok(()),
    }
}

struct Slot {
    /// `None` when the database could not be opened (or recovered).
    store: Option<Store>,
    recovered: u64,
}

/// The one store of the app (one connection behind a mutex), in Tauri's managed state.
#[derive(Clone)]
pub struct StoreState(Arc<Slot>);

impl StoreState {
    /// No database: every command answers `io`.
    pub fn unavailable() -> StoreState {
        StoreState(Arc::new(Slot {
            store: None,
            recovered: 0,
        }))
    }

    /// Opens (or creates) `<app_data_dir>/data/desktop.db` and turns the `pending` entries of a previous run
    /// into `unknown`. Never fails: a database that cannot be used makes the state [`unavailable`](Self::unavailable).
    pub fn open(app_data_dir: Option<&Path>, now: u64) -> StoreState {
        let Some(dir) = app_data_dir else {
            return StoreState::unavailable();
        };
        let Ok(store) = Store::open(&data_path(dir)) else {
            return StoreState::unavailable();
        };
        match store.recover_pending(now) {
            Ok(recovered) => StoreState(Arc::new(Slot {
                store: Some(store),
                recovered,
            })),
            Err(_) => StoreState::unavailable(),
        }
    }

    /// `{ available, recovered }`: what `store_status` returns.
    pub fn status(&self) -> Value {
        json!({ "available": self.0.store.is_some(), "recovered": self.0.recovered })
    }

    /// Runs one operation; the error is one of the fixed codes.
    pub fn run(&self, op: &str, args: Option<&Value>) -> Result<Value, &'static str> {
        let Some(args) = args else {
            return Err(StoreError::Invalid.code());
        };
        guard(args).map_err(|e| e.code())?;
        let Some(store) = &self.0.store else {
            return Err(StoreError::Io.code());
        };
        store.apply(op, args).map_err(|e| e.code())
    }
}

/// Runs the operation on a blocking thread (a VACUUM must not stall the window) and turns the outcome into
/// what crosses IPC: the result, or the code as a string.
async fn call(
    state: State<'_, StoreState>,
    op: &'static str,
    args: Option<Value>,
) -> Result<Value, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.run(op, args.as_ref()))
        .await
        .map_err(|_| StoreError::Io.code().to_string())?
        .map_err(str::to_string)
}

/// `{ available, recovered }` (see the module comment).
#[tauri::command]
pub fn store_status(state: State<'_, StoreState>) -> Value {
    state.status()
}

#[tauri::command]
pub async fn store_list(state: State<'_, StoreState>) -> Result<Value, String> {
    call(state, "list", Some(json!({}))).await
}

#[tauri::command]
pub async fn store_create(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "create", args).await
}

#[tauri::command]
pub async fn store_rename(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "rename", args).await
}

#[tauri::command]
pub async fn store_set_route(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "setRoute", args).await
}

#[tauri::command]
pub async fn store_remove(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "remove", args).await
}

#[tauri::command]
pub async fn store_remove_all(state: State<'_, StoreState>) -> Result<Value, String> {
    call(state, "removeAll", Some(json!({}))).await
}

#[tauri::command]
pub async fn store_entries(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "entries", args).await
}

#[tauri::command]
pub async fn store_append(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "append", args).await
}

#[tauri::command]
pub async fn store_finish(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "finish", args).await
}

#[tauri::command]
pub async fn store_recover_pending(
    state: State<'_, StoreState>,
    args: Option<Value>,
) -> Result<Value, String> {
    call(state, "recoverPending", args).await
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    use desktop_store::Store;
    use serde_json::{json, Value};

    use super::{data_path, guard, StoreState, MAX_STRING_BYTES};

    /// A directory under the system temp dir that is removed when the guard drops (also on a panic).
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> TempDir {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            loop {
                let n = NEXT.fetch_add(1, Ordering::SeqCst);
                let p = std::env::temp_dir()
                    .join(format!("frapto-desktop-cmd-{}-{n}", std::process::id()));
                if fs::create_dir(&p).is_ok() {
                    return TempDir(p);
                }
            }
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const C1: &str = "a0000000-0000-4000-8000-000000000001";
    const MARK: &str = "SECRET MARK 4711";

    fn eid(n: u32) -> String {
        format!("e0000000-0000-4000-8000-{n:012x}")
    }

    fn open(dir: &TempDir) -> StoreState {
        StoreState::open(Some(dir.path()), 1_000)
    }

    fn run(s: &StoreState, op: &str, args: Value) -> Result<Value, &'static str> {
        s.run(op, Some(&args))
    }

    fn make_conversation(s: &StoreState) {
        run(
            s,
            "create",
            json!({ "id": C1, "title": "t", "route": "frapto/auto", "now": 1 }),
        )
        .expect("create");
    }

    fn entry(n: u32, role: &str, text: &str, status: &str) -> Value {
        json!({ "entry": { "id": eid(n), "conversationId": C1, "role": role, "text": text, "status": status, "createdAt": 2 }, "now": 2 })
    }

    #[test]
    fn the_data_file_is_app_data_dir_slash_data_slash_desktop_db() {
        assert_eq!(
            data_path(Path::new("/x/app")),
            Path::new("/x/app").join("data").join("desktop.db")
        );
    }

    #[test]
    fn opening_creates_the_database_under_the_data_directory() {
        let dir = TempDir::new();
        let s = open(&dir);
        assert_eq!(s.status(), json!({ "available": true, "recovered": 0 }));
        assert!(dir.path().join("data").join("desktop.db").is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| fs::metadata(p).expect("meta").permissions().mode() & 0o777;
            assert_eq!(mode(&dir.path().join("data").join("desktop.db")), 0o600);
            assert_eq!(mode(&dir.path().join("data")), 0o700);
        }
    }

    #[test]
    fn every_operation_round_trips_in_the_json_of_the_wire_format() {
        let dir = TempDir::new();
        let s = open(&dir);
        assert_eq!(run(&s, "list", json!({})), Ok(json!([])));
        make_conversation(&s);
        assert_eq!(
            run(
                &s,
                "rename",
                json!({ "id": C1, "title": "  new  ", "now": 3 })
            ),
            Ok(Value::Null)
        );
        assert_eq!(
            run(
                &s,
                "setRoute",
                json!({ "id": C1, "route": "route:fast", "now": 4 })
            ),
            Ok(Value::Null)
        );
        let listed = run(&s, "list", json!({})).expect("list");
        assert_eq!(
            listed,
            json!([{ "id": C1, "title": "new", "route": "route:fast", "createdAt": 1, "updatedAt": 4 }])
        );
        let appended = run(&s, "append", entry(1, "user", "hello", "pending")).expect("append");
        assert_eq!(appended["seq"], json!(1));
        assert_eq!(
            run(
                &s,
                "finish",
                json!({ "id": eid(1), "patch": { "text": "hello!", "status": "complete", "stamp": { "route": "frapto/auto", "attempts": 1 } }, "now": 5 })
            ),
            Ok(Value::Null)
        );
        let entries = run(&s, "entries", json!({ "conversationId": C1 })).expect("entries");
        assert_eq!(entries[0]["text"], json!("hello!"));
        assert_eq!(entries[0]["status"], json!("complete"));
        assert_eq!(
            entries[0]["stamp"],
            json!({ "route": "frapto/auto", "attempts": 1 })
        );
        run(&s, "append", entry(2, "answer", "partial", "pending")).expect("second");
        assert_eq!(run(&s, "recoverPending", json!({ "now": 9 })), Ok(json!(1)));
        assert_eq!(run(&s, "remove", json!({ "id": C1 })), Ok(Value::Null));
        make_conversation(&s);
        assert_eq!(run(&s, "removeAll", json!({})), Ok(Value::Null));
        assert_eq!(run(&s, "list", json!({})), Ok(json!([])));
    }

    #[test]
    fn a_failure_is_only_ever_one_of_the_six_codes() {
        let dir = TempDir::new();
        let s = open(&dir);
        let codes = [
            "invalid",
            "too_large",
            "limit",
            "not_found",
            "store_full",
            "io",
        ];
        // missing arguments, wrong types, unknown operations, a missing conversation
        assert_eq!(s.run("create", None), Err("invalid"));
        assert_eq!(s.run("remove", Some(&json!(7))), Err("invalid"));
        assert_eq!(s.run("remove", Some(&json!({ "id": 7 }))), Err("invalid"));
        assert_eq!(s.run("drop_table", Some(&json!({}))), Err("invalid"));
        assert_eq!(run(&s, "remove", json!({ "id": C1 })), Err("not_found"));
        // text the caller wrote is never part of an error, whichever way it is refused
        let title = format!("bad\u{0007}{MARK}");
        let e = run(
            &s,
            "create",
            json!({ "id": C1, "title": title, "route": MARK, "now": 1 }),
        )
        .expect_err("refused");
        assert!(codes.contains(&e));
        assert!(!e.contains(MARK));
        // the database is untouched by a refused call
        assert_eq!(run(&s, "list", json!({})), Ok(json!([])));
    }

    #[test]
    fn commands_reject_an_oversized_input_before_touching_the_database() {
        // No database at all: a call that reaches the store would answer `io`, so `too_large` proves that
        // the command layer refused it on its own.
        let none = StoreState::unavailable();
        let huge = "x".repeat(MAX_STRING_BYTES + 1);
        for (op, args) in [
            ("append", entry_with(&huge)),
            (
                "finish",
                json!({ "id": eid(1), "patch": { "text": huge, "status": "complete" }, "now": 1 }),
            ),
            (
                "create",
                json!({ "id": C1, "title": huge, "route": "frapto/auto", "now": 1 }),
            ),
        ] {
            assert_eq!(none.run(op, Some(&args)), Err("too_large"), "{op}");
        }
        // a normal call on the same state does reach the (missing) store
        assert_eq!(
            none.run("list", Some(&json!({}))),
            Err("io"),
            "unavailable store answers io"
        );

        // with a database: too_large, and nothing was written
        let dir = TempDir::new();
        let s = open(&dir);
        make_conversation(&s);
        assert_eq!(run(&s, "append", entry_with(&huge)), Err("too_large"));
        // over the limit of the store itself (32,001 characters) is refused by the crate, also unwritten
        assert_eq!(
            run(
                &s,
                "append",
                entry(1, "user", &"あ".repeat(32_001), "pending")
            ),
            Err("too_large")
        );
        assert_eq!(
            run(&s, "entries", json!({ "conversationId": C1 })),
            Ok(json!([]))
        );
    }

    fn entry_with(text: &str) -> Value {
        entry(1, "answer", text, "pending")
    }

    #[test]
    fn the_guard_finds_an_oversized_string_wherever_it_is() {
        let ok = "y".repeat(MAX_STRING_BYTES);
        assert!(guard(&json!({ "a": ok })).is_ok());
        let big = "y".repeat(MAX_STRING_BYTES + 1);
        assert!(guard(&json!({ "a": { "b": [1, { "c": big }] } })).is_err());
        assert!(guard(&json!([big])).is_err());
        assert!(guard(&json!(big)).is_err());
        // three-byte characters are counted in bytes, not characters
        let wide = "あ".repeat(MAX_STRING_BYTES / 3 + 1);
        assert!(guard(&json!({ "t": wide })).is_err());
        // keys count too
        let mut o = serde_json::Map::new();
        o.insert("k".repeat(MAX_STRING_BYTES + 1), json!(1));
        assert!(guard(&Value::Object(o)).is_err());
        assert!(guard(&json!({ "n": 1, "b": true, "z": null })).is_ok());
    }

    #[test]
    fn the_guard_limit_is_the_store_s_own_answer_limit() {
        assert_eq!(MAX_STRING_BYTES, desktop_store::caps::ANSWER_BYTES);
    }

    #[test]
    fn pending_entries_left_by_a_crash_become_unknown_when_the_app_opens_the_store() {
        let dir = TempDir::new();
        {
            let store = Store::open(&data_path(dir.path())).expect("open");
            store
                .apply(
                    "create",
                    &json!({ "id": C1, "title": "t", "route": "frapto/auto", "now": 1 }),
                )
                .expect("create");
            for n in 1..=2 {
                store
                    .apply(
                        "append",
                        &json!({ "entry": { "id": eid(n), "conversationId": C1, "role": "user", "text": "x", "status": "pending", "createdAt": 2 }, "now": 2 }),
                    )
                    .expect("append");
            }
            store
                .apply(
                    "finish",
                    &json!({ "id": eid(2), "patch": { "text": "x", "status": "complete" }, "now": 3 }),
                )
                .expect("finish");
        }
        let s = StoreState::open(Some(dir.path()), 500);
        assert_eq!(s.status(), json!({ "available": true, "recovered": 1 }));
        let entries = run(&s, "entries", json!({ "conversationId": C1 })).expect("entries");
        assert_eq!(entries[0]["status"], json!("unknown"));
        assert_eq!(entries[1]["status"], json!("complete"));
        // and a second start has nothing left to recover
        drop(s);
        let again = StoreState::open(Some(dir.path()), 600);
        assert_eq!(again.status(), json!({ "available": true, "recovered": 0 }));
    }

    #[test]
    fn a_database_that_cannot_be_opened_leaves_the_app_running_and_says_so() {
        // `<file>/data/desktop.db` cannot exist under a regular file.
        let dir = TempDir::new();
        let blocker = dir.path().join("not-a-dir");
        fs::write(&blocker, b"x").expect("blocker");
        let s = StoreState::open(Some(&blocker), 1);
        assert_eq!(s.status(), json!({ "available": false, "recovered": 0 }));
        assert_eq!(run(&s, "list", json!({})), Err("io"));
        assert_eq!(run(&s, "create", json!({ "id": C1 })), Err("io"));
        // no app data directory at all
        let none = StoreState::open(None, 1);
        assert_eq!(none.status(), json!({ "available": false, "recovered": 0 }));
        assert_eq!(run(&none, "removeAll", json!({})), Err("io"));
        // a file that is not a database is also "unavailable", and is left as it was
        let dir2 = TempDir::new();
        fs::create_dir(dir2.path().join("data")).expect("data dir");
        let bogus = dir2.path().join("data").join("desktop.db");
        fs::write(
            &bogus,
            b"this is not sqlite at all, and must not be overwritten",
        )
        .expect("bogus");
        let s2 = open(&dir2);
        assert_eq!(s2.status(), json!({ "available": false, "recovered": 0 }));
        assert_eq!(
            fs::read(&bogus).expect("read"),
            b"this is not sqlite at all, and must not be overwritten"
        );
    }

    #[test]
    fn the_state_can_be_shared_between_threads() {
        fn assert_send_sync<T: Send + Sync + 'static>() {}
        assert_send_sync::<StoreState>();
    }

    #[test]
    fn this_source_has_no_sql_no_path_argument_and_no_printing() {
        let src = include_str!("store.rs");
        // Only the part above the tests: the tests themselves name these words.
        let code = src.split("#[cfg(test)]").next().expect("code part");
        for word in [
            "rusqlite",
            "execute(",
            "prepare(",
            "SELECT ",
            "INSERT ",
            "DELETE ",
            "println!",
            "eprintln!",
            "dbg!",
            "format!(\"{",
            "log::",
            "tracing::",
        ] {
            assert!(
                !code.contains(word),
                "the command layer must not contain {word}"
            );
        }
        // No command takes a path or a url from the page.
        assert!(!code.contains("PathBuf,"), "no path parameter");
    }
}
