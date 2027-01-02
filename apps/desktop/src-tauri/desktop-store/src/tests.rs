// SPDX-License-Identifier: Apache-2.0
//! Unit tests of the store that the shared vectors cannot express: the file, its permissions, the
//! pragmas, migrations, the transaction boundaries and the shape of the source. The behaviour of the
//! operations themselves is pinned by `tests/contract.rs` (the shared vectors).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::schema::CURRENT_VERSION;
use crate::{Store, StoreError};

/// A directory under the system temp dir that is removed when the guard drops (also on a panic).
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> TempDir {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        loop {
            let n = NEXT.fetch_add(1, Ordering::SeqCst);
            let p =
                std::env::temp_dir().join(format!("desktop-store-unit-{}-{n}", std::process::id()));
            if fs::create_dir(&p).is_ok() {
                return TempDir(p);
            }
        }
    }
    fn db(&self) -> PathBuf {
        self.0.join("data").join("desktop.db")
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

const C1: &str = "a0000000-0000-4000-8000-000000000001";
const C2: &str = "a0000000-0000-4000-8000-000000000002";

fn eid(n: u32) -> String {
    format!("e0000000-0000-4000-8000-{n:012x}")
}

fn make(store: &Store, id: &str, now: u64) {
    store
        .apply(
            "create",
            &json!({ "id": id, "title": "t", "route": "frapto/auto", "now": now }),
        )
        .expect("create");
}

fn add(
    store: &Store,
    conversation: &str,
    n: u32,
    role: &str,
    text: &str,
    status: &str,
) -> Result<Value, StoreError> {
    store.apply(
        "append",
        &json!({ "entry": { "id": eid(n), "conversationId": conversation, "role": role, "text": text, "status": status, "createdAt": 5 }, "now": 5 }),
    )
}

fn pragma_i64(c: &Connection, name: &str) -> i64 {
    c.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))
        .expect("pragma")
}

fn count(path: &Path, table: &str) -> i64 {
    let c = Connection::open(path).expect("raw open");
    c.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
        .expect("count")
}

#[test]
fn the_store_can_be_shared_between_threads() {
    fn is_send_sync<T: Send + Sync>() {}
    is_send_sync::<Store>();
}

#[test]
fn opens_a_fresh_database_with_the_current_schema_version() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    assert_eq!(
        pragma_i64(&store.conn.lock().unwrap(), "user_version"),
        CURRENT_VERSION
    );
    assert_eq!(store.apply("list", &json!({})).unwrap(), json!([]));
    drop(store);
    // Opening it a second time is a no-op for the schema and keeps the data.
    let store = Store::open(&dir.db()).expect("reopen");
    make(&store, C1, 10);
    drop(store);
    let store = Store::open(&dir.db()).expect("reopen again");
    assert_eq!(
        store
            .apply("list", &json!({}))
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        pragma_i64(&store.conn.lock().unwrap(), "user_version"),
        CURRENT_VERSION
    );
}

#[test]
fn migrates_from_version_0_to_current_without_losing_rows() {
    let dir = TempDir::new();
    fs::create_dir_all(dir.db().parent().unwrap()).unwrap();
    {
        // What a database looks like before the store wrote its version: the same tables and rows, no
        // version number, no indexes.
        let c = Connection::open(dir.db()).unwrap();
        c.execute_batch(
            "CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, route TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE entries (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, stamp TEXT, created_at INTEGER NOT NULL);
             INSERT INTO conversations VALUES ('a0000000-0000-4000-8000-000000000001', 'old one', 'frapto/auto', 100, 200);
             INSERT INTO entries VALUES ('e0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 1, 'user', 'kept', 'complete', NULL, 150);
             INSERT INTO entries VALUES ('e0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 2, 'answer', 'kept too', 'complete', '{\"attempts\":2}', 160);",
        )
        .unwrap();
        assert_eq!(pragma_i64(&c, "user_version"), 0);
    }
    let store = Store::open(&dir.db()).expect("migrate");
    assert_eq!(
        pragma_i64(&store.conn.lock().unwrap(), "user_version"),
        CURRENT_VERSION
    );
    let list = store.apply("list", &json!({})).unwrap();
    assert_eq!(
        list,
        json!([{ "id": C1, "title": "old one", "route": "frapto/auto", "createdAt": 100, "updatedAt": 200 }])
    );
    let entries = store
        .apply("entries", &json!({ "conversationId": C1 }))
        .unwrap();
    assert_eq!(entries.as_array().unwrap().len(), 2);
    assert_eq!(entries[1]["text"], "kept too");
    assert_eq!(entries[1]["stamp"], json!({ "attempts": 2 }));
    // The migrated store is a working store: the next entry continues the numbering.
    let next = add(&store, C1, 3, "user", "new", "complete").unwrap();
    assert_eq!(next["seq"], 3);
    // And the objects the current schema adds are there.
    let index_count: i64 = store
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert!(index_count >= 1, "the migration adds the indexes");
}

#[test]
fn refuses_a_database_with_a_newer_schema_version() {
    let dir = TempDir::new();
    drop(Store::open(&dir.db()).expect("open"));
    {
        let c = Connection::open(dir.db()).unwrap();
        c.pragma_update(None, "user_version", CURRENT_VERSION + 1)
            .unwrap();
    }
    let err = Store::open(&dir.db())
        .err()
        .expect("a newer database is refused");
    assert_eq!(err.code(), "io");
    // Refusing does not touch the file.
    let c = Connection::open(dir.db()).unwrap();
    assert_eq!(pragma_i64(&c, "user_version"), CURRENT_VERSION + 1);
}

#[test]
fn refuses_a_file_that_is_not_a_database_and_leaves_it_alone() {
    let dir = TempDir::new();
    fs::create_dir_all(dir.db().parent().unwrap()).unwrap();
    fs::write(
        dir.db(),
        b"this is not an sqlite file, just some text to be left as it is",
    )
    .unwrap();
    let err = Store::open(&dir.db()).err().expect("refused");
    assert_eq!(err.code(), "io");
    assert_eq!(
        fs::read(dir.db()).unwrap(),
        b"this is not an sqlite file, just some text to be left as it is"
    );
}

#[cfg(unix)]
#[test]
fn creates_the_file_with_mode_0600_and_its_directory_0700() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    make(&store, C1, 1);
    add(&store, C1, 1, "user", "hello", "complete").unwrap();
    let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&dir.db()), 0o600, "database file");
    assert_eq!(mode(dir.db().parent().unwrap()), 0o700, "data directory");
    // The write-ahead log and the shared-memory file SQLite creates next to it are private as well.
    for suffix in ["-wal", "-shm"] {
        let mut name = dir.db().into_os_string();
        name.push(suffix);
        let p = PathBuf::from(name);
        if p.exists() {
            assert_eq!(
                mode(&p) & 0o077,
                0,
                "{suffix} file is not readable by group or others"
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn tightens_the_mode_of_a_database_file_that_already_exists() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    drop(Store::open(&dir.db()).expect("open"));
    fs::set_permissions(dir.db(), fs::Permissions::from_mode(0o644)).unwrap();
    drop(Store::open(&dir.db()).expect("reopen"));
    assert_eq!(
        fs::metadata(dir.db()).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[cfg(unix)]
#[test]
fn does_not_change_the_mode_of_a_directory_it_did_not_create() {
    use std::os::unix::fs::PermissionsExt;
    let dir = TempDir::new();
    fs::set_permissions(&dir.0, fs::Permissions::from_mode(0o755)).unwrap();
    drop(Store::open(&dir.0.join("desktop.db")).expect("open"));
    assert_eq!(
        fs::metadata(&dir.0).unwrap().permissions().mode() & 0o777,
        0o755
    );
}

#[test]
fn enables_foreign_keys_wal_and_secure_delete() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    {
        let c = store.conn.lock().unwrap();
        assert_eq!(pragma_i64(&c, "foreign_keys"), 1);
        assert_eq!(pragma_i64(&c, "secure_delete"), 1);
        let mode: String = c
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
    }
    // WAL is a property of the file: another connection sees it too.
    let other = Connection::open(dir.db()).unwrap();
    let mode: String = other
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
}

#[test]
fn foreign_keys_keep_an_entry_from_pointing_at_a_missing_conversation() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    let c = store.conn.lock().unwrap();
    let r = c.execute(
        "INSERT INTO entries (id, conversation_id, seq, role, text, status, created_at) VALUES (?1, ?2, 1, 'user', 'x', 'complete', 1)",
        rusqlite::params![eid(1), C1],
    );
    assert!(
        r.is_err(),
        "the database itself refuses an entry without a conversation"
    );
}

#[test]
fn delete_removes_entries_in_the_same_transaction() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    make(&store, C1, 1);
    add(&store, C1, 1, "user", "one", "complete").unwrap();
    add(&store, C1, 2, "answer", "two", "complete").unwrap();
    // Make the deletion of the conversation row fail, after the entries were deleted.
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("CREATE TRIGGER block_delete BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'blocked'); END;")
        .unwrap();
    let err = store
        .apply("remove", &json!({ "id": C1 }))
        .expect_err("the delete fails");
    assert_eq!(err.code(), "io");
    assert_eq!(
        count(&dir.db(), "entries"),
        2,
        "the entries are back: nothing was half deleted"
    );
    assert_eq!(count(&dir.db(), "conversations"), 1);
    // Without the obstacle the same call removes both.
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER block_delete")
        .unwrap();
    store.apply("remove", &json!({ "id": C1 })).expect("remove");
    assert_eq!(count(&dir.db(), "entries"), 0);
    assert_eq!(count(&dir.db(), "conversations"), 0);
}

/// Review M6 / X06: deleting a conversation deletes its text, read from the file with a second connection
/// (not through the store), and another conversation's rows stay.
#[test]
fn remove_leaves_no_entry_rows_of_that_conversation_in_the_file() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    make(&store, C1, 1);
    make(&store, C2, 2);
    add(&store, C1, 1, "user", "secret question", "complete").unwrap();
    add(&store, C1, 2, "answer", "secret answer", "complete").unwrap();
    add(&store, C2, 3, "user", "other", "complete").unwrap();
    let rows_of = |id: &str| -> i64 {
        Connection::open(dir.db())
            .expect("raw open")
            .query_row(
                "SELECT COUNT(*) FROM entries WHERE conversation_id = ?1",
                [id],
                |r| r.get(0),
            )
            .expect("count")
    };
    assert_eq!(rows_of(C1), 2);
    store.apply("remove", &json!({ "id": C1 })).expect("remove");
    assert_eq!(
        rows_of(C1),
        0,
        "no entry row of the removed conversation is left"
    );
    assert_eq!(rows_of(C2), 1, "another conversation keeps its rows");
    assert_eq!(count(&dir.db(), "conversations"), 1);
    store.apply("removeAll", &json!({})).expect("remove all");
    assert_eq!(count(&dir.db(), "entries"), 0);
    assert_eq!(count(&dir.db(), "conversations"), 0);
}

#[test]
fn remove_all_is_one_transaction_too() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    make(&store, C1, 1);
    add(&store, C1, 1, "user", "one", "complete").unwrap();
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("CREATE TRIGGER block_delete BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'blocked'); END;")
        .unwrap();
    assert_eq!(
        store
            .apply("removeAll", &json!({}))
            .expect_err("fails")
            .code(),
        "io"
    );
    assert_eq!(count(&dir.db(), "entries"), 1);
    assert_eq!(count(&dir.db(), "conversations"), 1);
}

#[test]
fn a_failed_append_leaves_no_partial_row() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    make(&store, C1, 1);
    add(&store, C1, 1, "user", "first", "complete").unwrap();
    // The entry row can be written, the update of the conversation that follows it cannot.
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("CREATE TRIGGER block_update BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT, 'blocked'); END;")
        .unwrap();
    let err = add(&store, C1, 2, "user", "second", "complete").expect_err("fails");
    assert_eq!(err.code(), "io");
    assert_eq!(
        count(&dir.db(), "entries"),
        1,
        "the inserted row was rolled back"
    );
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER block_update")
        .unwrap();
    // The numbering has no hole.
    assert_eq!(
        add(&store, C1, 2, "user", "second", "complete").unwrap()["seq"],
        2
    );
}

#[test]
fn a_failed_finish_and_a_failed_recover_change_nothing() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    make(&store, C1, 1);
    add(&store, C1, 1, "answer", "", "pending").unwrap();
    store
        .conn
        .lock()
        .unwrap()
        .execute_batch("CREATE TRIGGER block_update BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT, 'blocked'); END;")
        .unwrap();
    let finish =
        json!({ "id": eid(1), "patch": { "text": "done", "status": "complete" }, "now": 9 });
    assert_eq!(
        store.apply("finish", &finish).expect_err("fails").code(),
        "io"
    );
    assert_eq!(
        store
            .apply("recoverPending", &json!({ "now": 9 }))
            .expect_err("fails")
            .code(),
        "io"
    );
    let entries = store
        .apply("entries", &json!({ "conversationId": C1 }))
        .unwrap();
    assert_eq!(entries[0]["status"], "pending");
    assert_eq!(entries[0]["text"], "");
}

#[test]
fn all_queries_are_parameterised() {
    // Every SQL text handed to SQLite is a literal or a constant; nothing builds SQL from values.
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut scanned = 0;
    for entry in fs::read_dir(&src).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("rs")
            || path.file_name().unwrap() == "tests.rs"
        {
            continue;
        }
        let text = fs::read_to_string(&path).unwrap();
        scanned += 1;
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(
            !text.contains("format!("),
            "{name}: no format! (it builds strings out of values)"
        );
        assert!(!text.contains("concat!("), "{name}: no concat!");
        assert!(
            !text.contains("String::from(\"SELECT") && !text.contains("\"SELECT\".to_string"),
            "{name}: no SQL built as a String"
        );
        for call in [
            ".execute(",
            ".execute_batch(",
            ".prepare(",
            ".prepare_cached(",
            ".query_row(",
            ".pragma_update(",
            ".pragma_update_and_check(",
        ] {
            for (at, _) in text.match_indices(call) {
                let rest = text[at + call.len()..].trim_start();
                let literal =
                    rest.starts_with('"') || rest.starts_with("r\"") || rest.starts_with("r#\"");
                let constant = rest
                    .split(|c: char| !(c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_'))
                    .next()
                    .is_some_and(|w| w.len() > 2)
                    && rest.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                assert!(
                    literal || constant || call.starts_with(".pragma"),
                    "{name}: `{call}` must be given a string literal or an UPPER_CASE constant, found `{}`",
                    rest.chars().take(30).collect::<String>()
                );
            }
        }
    }
    assert!(scanned >= 3, "the scan found the source files");
}

#[test]
fn error_display_never_contains_entry_text() {
    let marker = "SECRET-MARKER-9f3a";
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    make(&store, C1, 1);
    let too_long = format!("{marker}{}", "x".repeat(32_001));
    let bad_route = format!("{marker} has spaces");
    let calls: Vec<(&str, Value)> = vec![
        (
            "append",
            json!({ "entry": { "id": eid(1), "conversationId": C1, "role": "user", "text": too_long, "status": "complete", "createdAt": 1 }, "now": 1 }),
        ),
        (
            "append",
            json!({ "entry": { "id": eid(1), "conversationId": C2, "role": "user", "text": marker, "status": "complete", "createdAt": 1 }, "now": 1 }),
        ),
        (
            "append",
            json!({ "entry": { "id": eid(1), "conversationId": C1, "role": "user", "text": marker, "status": "weird", "createdAt": 1, "stamp": { "route": bad_route } }, "now": 1 }),
        ),
        (
            "create",
            json!({ "id": C2, "title": marker, "route": bad_route, "now": 1 }),
        ),
        (
            "create",
            json!({ "id": C2, "title": format!("{marker}\n"), "route": "frapto/auto", "now": 1 }),
        ),
        (
            "setRoute",
            json!({ "id": C1, "route": bad_route, "now": 1 }),
        ),
        (
            "finish",
            json!({ "id": eid(7), "patch": { "text": marker, "status": "complete" }, "now": 1 }),
        ),
        ("entries", json!({ "conversationId": marker })),
    ];
    let mut seen = std::collections::BTreeSet::new();
    for (op, args) in calls {
        let err = store.apply(op, &args).expect_err(op);
        seen.insert(err.code());
        for text in [err.to_string(), format!("{err:?}"), format!("{err:#?}")] {
            assert!(
                !text.contains(marker),
                "{op}: the error text contains entry text: {text}"
            );
        }
    }
    assert!(
        seen.contains("too_large") && seen.contains("not_found") && seen.contains("invalid"),
        "the calls cover several codes: {seen:?}"
    );
}

#[test]
fn every_error_has_one_fixed_sentence() {
    let all = [
        (
            StoreError::Invalid,
            "invalid",
            "The store refused the request because a value was not valid.",
        ),
        (
            StoreError::TooLarge,
            "too_large",
            "The store refused the request because a text was longer than the limit.",
        ),
        (
            StoreError::Limit,
            "limit",
            "The store refused the request because a count limit was reached.",
        ),
        (
            StoreError::NotFound,
            "not_found",
            "The store has no conversation or entry with that id.",
        ),
        (
            StoreError::StoreFull,
            "store_full",
            "The store is full. Delete conversations to make room.",
        ),
        (
            StoreError::Io,
            "io",
            "The store could not read or write its data.",
        ),
    ];
    for (e, code, sentence) in all {
        assert_eq!(e.code(), code);
        assert_eq!(e.to_string(), sentence);
    }
}

#[test]
fn store_full_is_returned_above_the_soft_size_cap() {
    let dir = TempDir::new();
    // A small cap: the empty schema fits, a few large entries do not.
    let store = Store::open_with_soft_limit(&dir.db(), 256 * 1024).expect("open");
    make(&store, C1, 1);
    let chunk = "y".repeat(60_000);
    let mut stored = 0u32;
    let mut failure = None;
    for n in 1..=40 {
        match add(&store, C1, n, "answer", &chunk, "complete") {
            Ok(_) => stored += 1,
            Err(e) => {
                failure = Some(e);
                break;
            }
        }
    }
    let failure = failure.expect("the cap is reached");
    assert_eq!(failure.code(), "store_full");
    assert!(
        (2..=6).contains(&stored),
        "some entries fit before the cap: {stored}"
    );
    // A refused append stores nothing.
    assert_eq!(count(&dir.db(), "entries"), i64::from(stored));
    // Small writes that still fit are fine, and deleting makes room for large ones again.
    assert!(store
        .apply(
            "rename",
            &json!({ "id": C1, "title": "still works", "now": 2 })
        )
        .is_ok());
    store.apply("remove", &json!({ "id": C1 })).expect("remove");
    make(&store, C2, 3);
    assert!(
        add(&store, C2, 100, "answer", &chunk, "complete").is_ok(),
        "room again after a delete"
    );
}

/// Review M1: the soft limit is compared with the bytes the database file holds (pages in use) plus the new
/// text, not with the text alone as the TypeScript `MemoryStore` does. The empty schema alone weighs several
/// KiB, so a limit of 1000 bytes (which the TypeScript double treats as room for 1000 bytes of text) refuses
/// even a one-byte answer here. The shared vectors avoid small limits for that reason.
#[test]
fn the_soft_limit_counts_pages_in_use_not_only_the_text() {
    let dir = TempDir::new();
    let store = Store::open_with_soft_limit(&dir.db(), 1000).expect("open");
    make(&store, C1, 1);
    let err = add(&store, C1, 1, "answer", "x", "complete").expect_err("one byte does not fit");
    assert_eq!(err.code(), "store_full");
    assert_eq!(count(&dir.db(), "entries"), 0);
    // It is the page overhead that refused it: the same byte fits under a limit above what the empty file holds.
    let dir2 = TempDir::new();
    let roomy = Store::open_with_soft_limit(&dir2.db(), 1024 * 1024).expect("open");
    make(&roomy, C1, 1);
    assert!(add(&roomy, C1, 1, "answer", "x", "complete").is_ok());
}

#[test]
fn a_finish_that_grows_past_the_cap_is_refused_and_keeps_the_entry_pending() {
    let dir = TempDir::new();
    let store = Store::open_with_soft_limit(&dir.db(), 128 * 1024).expect("open");
    make(&store, C1, 1);
    add(&store, C1, 1, "answer", "", "pending").unwrap();
    let big = "z".repeat(200_000);
    let err = store
        .apply(
            "finish",
            &json!({ "id": eid(1), "patch": { "text": big, "status": "complete" }, "now": 2 }),
        )
        .expect_err("over the cap");
    assert_eq!(err.code(), "store_full");
    let entries = store
        .apply("entries", &json!({ "conversationId": C1 }))
        .unwrap();
    assert_eq!(entries[0]["status"], "pending");
    // A finish that fits works.
    store
        .apply(
            "finish",
            &json!({ "id": eid(1), "patch": { "text": "small", "status": "complete" }, "now": 3 }),
        )
        .expect("fits");
}

fn files_of(db: &Path) -> Vec<Vec<u8>> {
    ["", "-wal", "-shm"]
        .iter()
        .filter_map(|suffix| {
            let mut name = db.as_os_str().to_os_string();
            name.push(suffix);
            fs::read(PathBuf::from(name)).ok()
        })
        .collect()
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn a_removed_conversation_leaves_no_text_in_the_files() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    let marker = "REMOVED-CONVERSATION-MARKER-7c1d";
    make(&store, C1, 1);
    add(
        &store,
        C1,
        1,
        "user",
        &format!("{marker} {}", "a".repeat(3000)),
        "complete",
    )
    .unwrap();
    add(
        &store,
        C1,
        2,
        "answer",
        &format!("{marker} {}", "b".repeat(9000)),
        "complete",
    )
    .unwrap();
    assert!(
        files_of(&dir.db())
            .iter()
            .any(|f| contains(f, marker.as_bytes())),
        "the marker is on disk while stored"
    );
    store.apply("remove", &json!({ "id": C1 })).expect("remove");
    for (i, f) in files_of(&dir.db()).iter().enumerate() {
        assert!(
            !contains(f, marker.as_bytes()),
            "file #{i} still holds the removed text"
        );
    }
}

#[test]
fn remove_all_leaves_no_text_in_the_files_and_shrinks_the_file() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    let marker = "REMOVE-ALL-MARKER-55aa";
    make(&store, C1, 1);
    for n in 1..=20 {
        add(
            &store,
            C1,
            n,
            "answer",
            &format!("{marker} {}", "c".repeat(20_000)),
            "complete",
        )
        .unwrap();
    }
    crate::schema::checkpoint(&store.conn.lock().unwrap()).unwrap();
    let before = fs::metadata(dir.db()).unwrap().len();
    assert!(before > 300_000, "the file holds the text before: {before}");
    store.apply("removeAll", &json!({})).expect("remove all");
    for (i, f) in files_of(&dir.db()).iter().enumerate() {
        assert!(
            !contains(f, marker.as_bytes()),
            "file #{i} still holds removed text"
        );
    }
    let after = fs::metadata(dir.db()).unwrap().len();
    assert!(
        after < before && after < 64 * 1024,
        "VACUUM gave the space back: {before} -> {after}"
    );
    // Usable afterwards.
    make(&store, C1, 2);
}

#[test]
fn the_limits_are_the_numbers_of_the_typescript_side() {
    // types.ts holds LIMITS (D11); the constants here must be the same numbers.
    let ts =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/store/types.ts"))
            .unwrap();
    let number = |key: &str| -> u64 {
        let at = ts
            .find(&format!("{key}:"))
            .unwrap_or_else(|| panic!("{key} in types.ts"));
        let digits: String = ts[at + key.len() + 1..]
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '_')
            .filter(|c| *c != '_')
            .collect();
        digits.parse().unwrap()
    };
    assert_eq!(number("inputChars"), crate::caps::INPUT_CHARS as u64);
    assert_eq!(number("answerBytes"), crate::caps::ANSWER_BYTES as u64);
    assert_eq!(number("titleChars"), crate::caps::TITLE_CHARS as u64);
    assert_eq!(number("conversations"), crate::caps::CONVERSATIONS as u64);
    assert_eq!(
        number("entriesPerConversation"),
        crate::caps::ENTRIES_PER_CONVERSATION as u64
    );
    assert_eq!(crate::caps::SOFT_LIMIT_BYTES, 256 * 1024 * 1024);
}

#[test]
fn a_path_that_cannot_be_used_is_an_io_error_not_a_panic() {
    let dir = TempDir::new();
    fs::write(dir.0.join("plain-file"), b"x").unwrap();
    let err = Store::open(&dir.0.join("plain-file").join("desktop.db"))
        .err()
        .expect("refused");
    assert_eq!(err.code(), "io");
}

#[test]
fn times_are_integers_a_javascript_number_holds_exactly() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    let create = |id: &str, now: Value| {
        store.apply(
            "create",
            &json!({ "id": id, "title": "t", "route": "frapto/auto", "now": now }),
        )
    };
    assert!(
        create(C1, json!(9_007_199_254_740_991u64)).is_ok(),
        "2^53 - 1 is the largest"
    );
    assert_eq!(
        create(C2, json!(9_007_199_254_740_992u64))
            .expect_err("2^53")
            .code(),
        "invalid"
    );
    assert_eq!(
        create(C2, json!(u64::MAX)).expect_err("u64::MAX").code(),
        "invalid"
    );
    assert_eq!(
        create(C2, json!(-1)).expect_err("negative").code(),
        "invalid"
    );
    assert_eq!(
        create(C2, json!(1.5)).expect_err("fraction").code(),
        "invalid"
    );
    assert_eq!(
        create(C2, json!("5")).expect_err("string").code(),
        "invalid"
    );
    assert_eq!(create(C2, Value::Null).expect_err("null").code(), "invalid");
    // The value that was accepted comes back unchanged.
    let list = store.apply("list", &json!({})).unwrap();
    assert_eq!(list[0]["createdAt"], json!(9_007_199_254_740_991u64));
}

#[test]
fn a_title_is_trimmed_of_three_spaces_only_and_keeps_other_unicode_whitespace() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    // U+2003 (em space), U+2009 (thin space) and U+FEFF are not in the trim set of the contract (it is
    // space, no-break space, ideographic space); Rust's own `trim` would remove the first two.
    let title = "\u{2003}\u{2009}edge\u{feff}\u{2003}";
    let made = store
        .apply(
            "create",
            &json!({ "id": C1, "title": format!("\u{a0}\u{3000} {title} \u{3000}\u{a0}"), "route": "frapto/auto", "now": 1 }),
        )
        .unwrap();
    assert_eq!(made["title"], title);
}

#[test]
fn an_unknown_operation_and_wrong_argument_shapes_are_invalid() {
    let dir = TempDir::new();
    let store = Store::open(&dir.db()).expect("open");
    for (op, args) in [
        ("drop_table", json!({})),
        ("list", Value::Null),
        ("create", Value::Null),
        ("create", json!([])),
        ("append", json!({ "entry": "text", "now": 1 })),
        ("append", json!({ "entry": {}, "now": 1 })),
        ("finish", json!({ "id": C1, "patch": 5, "now": 1 })),
        ("remove", json!({ "id": 5 })),
    ] {
        let r = store.apply(op, &args);
        if op == "list" {
            assert!(r.is_ok(), "list takes no arguments");
        } else {
            assert_eq!(r.expect_err(op).code(), "invalid", "{op} {args}");
        }
    }
}
