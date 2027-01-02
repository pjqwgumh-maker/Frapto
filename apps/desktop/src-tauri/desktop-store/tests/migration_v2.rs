// SPDX-License-Identifier: Apache-2.0
//! Schema version 2 (Phase 4b D9): the `workspaces` table and the migration from version 1.
//!
//! `tests/fixtures/v1.db` is a database written by the version-1 code itself (commit 2615546, the last one
//! before this table: `Store::open`, then `create`, `append`, `rename` through `Store::apply`, then
//! `PRAGMA wal_checkpoint(TRUNCATE)` so that it is one file). It holds 3 conversations and 6 entries, with
//! stamps, a partial and a pending answer, non-ASCII text and an empty title renamed. The tests copy it
//! before opening it; the fixture file itself is never opened by the store.

mod common;

use std::fs;
use std::path::{Path, PathBuf};

use common::TempDir;
use desktop_store::{Store, StoreError};
use rusqlite::Connection;
use serde_json::{json, Value};

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/v1.db");
const C1: &str = "a0000000-0000-4000-8000-000000000001";
const C2: &str = "a0000000-0000-4000-8000-000000000002";
const C3: &str = "a0000000-0000-4000-8000-000000000003";

fn eid(n: u32) -> String {
    format!("e0000000-0000-4000-8000-{n:012x}")
}

/// A private copy of the v1 fixture in a fresh directory.
fn v1_copy() -> (TempDir, PathBuf) {
    let dir = TempDir::new();
    let data = dir.path().join("data");
    fs::create_dir_all(&data).unwrap();
    let db = data.join("desktop.db");
    fs::copy(FIXTURE, &db).unwrap();
    (dir, db)
}

fn raw(db: &Path) -> Connection {
    Connection::open(db).expect("raw open")
}

fn version(db: &Path) -> i64 {
    raw(db)
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap()
}

fn schema(db: &Path) -> Vec<(String, String)> {
    let c = raw(db);
    let mut stmt = c
        .prepare("SELECT type, name FROM sqlite_master ORDER BY type, name")
        .unwrap();
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    rows.map(Result::unwrap).collect()
}

/// Every row of the two v1 tables, as text, in a fixed order: what "the data is still there" means.
fn v1_rows(db: &Path) -> (Vec<String>, Vec<String>) {
    let c = raw(db);
    let conversations = c
        .prepare("SELECT id || '|' || title || '|' || route || '|' || created_at || '|' || updated_at FROM conversations ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    let entries = c
        .prepare("SELECT id || '|' || conversation_id || '|' || seq || '|' || role || '|' || text || '|' || status || '|' || IFNULL(stamp, '<null>') || '|' || created_at FROM entries ORDER BY id")
        .unwrap()
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    (conversations, entries)
}

fn tables_of(db: &Path) -> Vec<String> {
    schema(db)
        .into_iter()
        .filter(|(t, n)| t == "table" && !n.starts_with("sqlite_"))
        .map(|(_, n)| n)
        .collect()
}

fn touch(store: &Store, path: &str, now: u64) -> Result<Value, StoreError> {
    store.apply("workspaceTouch", &json!({ "path": path, "now": now }))
}

fn paths(store: &Store) -> Vec<String> {
    store
        .apply("workspaceList", &json!({}))
        .unwrap()
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["path"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn the_fixture_really_is_a_version_1_database() {
    // Read-only, through a copy: the fixture file stays as it was committed.
    let (_dir, db) = v1_copy();
    assert_eq!(version(&db), 1);
    assert_eq!(tables_of(&db), ["conversations", "entries"]);
    let (conversations, entries) = v1_rows(&db);
    assert_eq!(conversations.len(), 3);
    assert_eq!(entries.len(), 6);
    assert!(
        entries.iter().any(|e| e.contains("|pending|")),
        "a pending entry"
    );
    assert!(
        entries.iter().any(|e| e.contains("\u{1F600}")),
        "non-ASCII text"
    );
    assert!(
        entries
            .iter()
            .any(|e| e.contains("\"requestId\":\"req-1\"")),
        "a stamp"
    );
    let header = fs::read(FIXTURE).unwrap();
    assert_eq!(&header[..16], b"SQLite format 3\0");
}

#[test]
fn a_real_v1_database_opens_as_v2_and_every_conversation_survives() {
    let (_dir, db) = v1_copy();
    let before = v1_rows(&db);
    let store = Store::open(&db).expect("migrate");
    assert_eq!(version(&db), 2);
    // Byte for byte the same rows, read without the store.
    assert_eq!(v1_rows(&db), before, "no row of v1 changed");
    // And through the store's own API.
    let list = store.apply("list", &json!({})).unwrap();
    assert_eq!(
        list,
        json!([
            { "id": C3, "title": "empty", "route": "frapto/auto", "createdAt": 3000, "updatedAt": 3100 },
            { "id": C2, "title": "second chat", "route": "work", "createdAt": 2000, "updatedAt": 2400 },
            { "id": C1, "title": "README の誤字", "route": "frapto/auto", "createdAt": 1000, "updatedAt": 1200 },
        ])
    );
    let e1 = store
        .apply("entries", &json!({ "conversationId": C1 }))
        .unwrap();
    assert_eq!(e1.as_array().unwrap().len(), 2);
    assert_eq!(e1[1]["text"], "直しました。\n二行目");
    assert_eq!(
        e1[1]["stamp"],
        json!({ "route": "frapto/auto", "target": "anthropic/claude", "attempts": 2, "requestId": "req-1" })
    );
    let e2 = store
        .apply("entries", &json!({ "conversationId": C2 }))
        .unwrap();
    assert_eq!(e2.as_array().unwrap().len(), 4);
    assert_eq!(e2[1]["status"], "partial");
    assert_eq!(
        e2[3]["status"], "pending",
        "a pending entry stays pending until recoverPending"
    );
    assert_eq!(e2[2]["text"], "again \u{1F600}");
    // The migrated store works: numbering continues, and the pending entry can be finished.
    let next = store.apply(
        "append",
        &json!({ "entry": { "id": eid(7), "conversationId": C1, "role": "user", "text": "more", "status": "complete", "createdAt": 5000 }, "now": 5000 }),
    ).unwrap();
    assert_eq!(next["seq"], 3);
    store
        .apply("finish", &json!({ "id": eid(6), "patch": { "text": "done", "status": "complete" }, "now": 5001 }))
        .unwrap();
    assert_eq!(
        store
            .apply("recoverPending", &json!({ "now": 6000 }))
            .unwrap(),
        json!(0)
    );
    // The new table is there, empty, and usable next to the old data.
    assert!(tables_of(&db).contains(&"workspaces".to_string()));
    assert_eq!(paths(&store), Vec::<String>::new());
    touch(&store, "/home/u/blog", 7000).unwrap();
    assert_eq!(paths(&store), ["/home/u/blog"]);
    assert_eq!(
        store
            .apply("list", &json!({}))
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        3
    );
}

#[cfg(unix)]
#[test]
fn migrating_keeps_the_file_private() {
    use std::os::unix::fs::PermissionsExt;
    let (_dir, db) = v1_copy();
    fs::set_permissions(&db, fs::Permissions::from_mode(0o644)).unwrap();
    drop(Store::open(&db).expect("migrate"));
    assert_eq!(
        fs::metadata(&db).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn opening_again_is_idempotent() {
    let (_dir, db) = v1_copy();
    drop(Store::open(&db).expect("migrate"));
    let schema_once = schema(&db);
    let rows_once = v1_rows(&db);
    for _ in 0..3 {
        let store = Store::open(&db).expect("reopen");
        touch(&store, "/home/u/blog", 10).unwrap();
        drop(store);
        assert_eq!(version(&db), 2);
        assert_eq!(
            schema(&db),
            schema_once,
            "no object is added or changed twice"
        );
        assert_eq!(v1_rows(&db), rows_once);
    }
    let store = Store::open(&db).unwrap();
    let list = store.apply("workspaceList", &json!({})).unwrap();
    assert_eq!(
        list,
        json!([{ "path": "/home/u/blog", "label": "blog", "lastUsed": 10, "createdAt": 10 }])
    );
}

#[test]
fn a_fresh_database_gets_the_same_schema_as_a_migrated_one() {
    let (_dir, migrated) = v1_copy();
    drop(Store::open(&migrated).unwrap());
    let fresh_dir = TempDir::new();
    let fresh = fresh_dir.path().join("data").join("desktop.db");
    drop(Store::open(&fresh).unwrap());
    assert_eq!(version(&fresh), 2);
    assert_eq!(schema(&fresh), schema(&migrated));
    let sql = |db: &Path| -> Vec<Option<String>> {
        let c = raw(db);
        let mut stmt = c
            .prepare("SELECT sql FROM sqlite_master ORDER BY type, name")
            .unwrap();
        let rows = stmt.query_map([], |r| r.get(0)).unwrap();
        rows.map(Result::unwrap).collect()
    };
    assert_eq!(sql(&fresh), sql(&migrated));
}

#[test]
fn a_failing_step_2_leaves_a_v1_database_exactly_as_it_was() {
    // Something else already sits where the workspaces table goes: one that the index cannot be built on, and
    // one that has the indexed columns but not the `label` column (only the check of the columns catches it).
    for obstacle in [
        "CREATE TABLE workspaces (something_else INTEGER); INSERT INTO workspaces VALUES (1);",
        "CREATE TABLE workspaces (path TEXT, last_used INTEGER, created_at INTEGER); INSERT INTO workspaces VALUES ('/x', 1, 1);",
    ] {
        let (_dir, db) = v1_copy();
        raw(&db).execute_batch(obstacle).unwrap();
        let schema_before = schema(&db);
        let rows_before = v1_rows(&db);
        let err = Store::open(&db).err().expect("the migration fails");
        assert_eq!(err.code(), "io", "{obstacle}");
        assert_eq!(version(&db), 1, "the version is not advanced: {obstacle}");
        assert_eq!(schema(&db), schema_before, "no object of the new schema is left behind: {obstacle}");
        assert_eq!(v1_rows(&db), rows_before);
        let c = raw(&db);
        let n: i64 = c
            .query_row("SELECT COUNT(*) FROM workspaces", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "what was there is not dropped");
        // Once the obstacle is gone, the same file migrates.
        c.execute_batch("DROP TABLE workspaces").unwrap();
        drop(c);
        let store = Store::open(&db).expect("migrates now");
        assert_eq!(version(&db), 2);
        assert_eq!(store.apply("list", &json!({})).unwrap().as_array().unwrap().len(), 3);
    }
}

#[test]
fn a_failing_step_2_rolls_back_step_1_as_well() {
    // A database from before versions were stamped (version 0: the tables, no indexes, no version), where
    // step 2 fails: step 1 must not stay half applied (no indexes, version still 0).
    let dir = TempDir::new();
    let db = dir.path().join("data").join("desktop.db");
    fs::create_dir_all(db.parent().unwrap()).unwrap();
    raw(&db)
        .execute_batch(
            "CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, route TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE entries (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, stamp TEXT, created_at INTEGER NOT NULL);
             INSERT INTO conversations VALUES ('a0000000-0000-4000-8000-000000000001', 'old', 'frapto/auto', 1, 2);
             CREATE TABLE workspaces (something_else INTEGER);",
        )
        .unwrap();
    let schema_before = schema(&db);
    assert_eq!(Store::open(&db).err().expect("fails").code(), "io");
    assert_eq!(version(&db), 0);
    assert_eq!(
        schema(&db),
        schema_before,
        "not one index of step 1 is left"
    );
    assert_eq!(v1_rows(&db).0.len(), 1);
}

#[test]
fn a_database_from_the_future_is_refused_and_left_alone() {
    let (_dir, db) = v1_copy();
    raw(&db).pragma_update(None, "user_version", 3).unwrap();
    let schema_before = schema(&db);
    let rows_before = v1_rows(&db);
    let err = Store::open(&db).err().expect("version 3 is refused");
    assert_eq!(err.code(), "io");
    assert_eq!(version(&db), 3);
    assert_eq!(schema(&db), schema_before, "nothing was created in it");
    assert_eq!(v1_rows(&db), rows_before);
    // A much larger and a negative version are refused too.
    for v in [4_i64, 1_000_000, -1] {
        raw(&db).pragma_update(None, "user_version", v).unwrap();
        assert_eq!(
            Store::open(&db).err().expect("refused").code(),
            "io",
            "version {v}"
        );
        assert_eq!(version(&db), v);
    }
}

#[test]
fn a_version_2_database_is_not_migrated_again_or_changed() {
    let (_dir, db) = v1_copy();
    drop(Store::open(&db).unwrap());
    // If the migration ran again over a v2 file it would have to leave the workspace rows alone.
    let store = Store::open(&db).unwrap();
    touch(&store, "/w/a", 1).unwrap();
    drop(store);
    let store = Store::open(&db).unwrap();
    assert_eq!(paths(&store), ["/w/a"]);
}

#[test]
fn removing_every_conversation_does_not_touch_the_workspace_list() {
    // The list of folders is not conversation content: it is cleared with `workspaceForget` only.
    let (_dir, db) = v1_copy();
    let store = Store::open(&db).unwrap();
    touch(&store, "/w/a", 1).unwrap();
    store.apply("removeAll", &json!({})).unwrap();
    assert_eq!(store.apply("list", &json!({})).unwrap(), json!([]));
    assert_eq!(paths(&store), ["/w/a"]);
    store.apply("remove", &json!({ "id": C1 })).unwrap_err();
    assert_eq!(paths(&store), ["/w/a"]);
}

#[test]
fn the_database_itself_refuses_a_workspace_row_the_store_would_refuse() {
    let (_dir, db) = v1_copy();
    drop(Store::open(&db).unwrap());
    let c = raw(&db);
    let insert = |path: &str, label: &str, used: i64, created: i64| {
        c.execute(
            "INSERT INTO workspaces (path, label, last_used, created_at) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![path, label, used, created],
        )
    };
    assert!(insert("/ok", "ok", 1, 1).is_ok());
    assert!(insert("/ok", "again", 1, 1).is_err(), "one row per path");
    assert!(
        insert(&format!("/{}", "a".repeat(1024)), "a", 1, 1).is_err(),
        "1025 characters"
    );
    assert!(
        insert(&format!("/{}", "a".repeat(1023)), "a", 1, 1).is_ok(),
        "1024 characters"
    );
    assert!(
        insert(&format!("/{}", "\u{3042}".repeat(1023)), "a", 1, 1).is_ok(),
        "counted in characters"
    );
    assert!(insert("", "a", 1, 1).is_err(), "empty path");
    assert!(insert("/x", "", 1, 1).is_err(), "empty label");
    assert!(insert("/x", &"l".repeat(121), 1, 1).is_err(), "long label");
    assert!(insert("/x", "x", -1, 1).is_err(), "negative time");
    assert!(insert("/x", "x", 1, -1).is_err(), "negative time");
    assert!(
        c.execute(
            "INSERT INTO workspaces (path, label, last_used) VALUES ('/y', 'y', 1)",
            []
        )
        .is_err(),
        "created_at is required"
    );
}

#[test]
fn a_touch_that_cannot_finish_drops_nobody() {
    // Twenty stored; the 21st insert is blocked by the database. The oldest must not have been deleted first.
    let (_dir, db) = v1_copy();
    let store = Store::open(&db).unwrap();
    for i in 1..=20u64 {
        touch(&store, &format!("/w/{i:02}"), i).unwrap();
    }
    raw(&db)
        .execute_batch("CREATE TRIGGER block_insert BEFORE INSERT ON workspaces BEGIN SELECT RAISE(ABORT, 'blocked'); END;")
        .unwrap();
    assert_eq!(touch(&store, "/w/21", 21).expect_err("fails").code(), "io");
    let list = paths(&store);
    assert_eq!(list.len(), 20);
    assert!(
        list.contains(&"/w/01".to_string()),
        "the oldest is still there"
    );
    assert!(!list.contains(&"/w/21".to_string()));
    raw(&db).execute_batch("DROP TRIGGER block_insert").unwrap();
    touch(&store, "/w/21", 21).unwrap();
    assert!(!paths(&store).contains(&"/w/01".to_string()));
    // A failing update of a known path changes nothing either.
    raw(&db)
        .execute_batch("CREATE TRIGGER block_update BEFORE UPDATE ON workspaces BEGIN SELECT RAISE(ABORT, 'blocked'); END;")
        .unwrap();
    assert_eq!(touch(&store, "/w/05", 99).expect_err("fails").code(), "io");
    raw(&db).execute_batch("DROP TRIGGER block_update").unwrap();
    let five: Value = store.apply("workspaceList", &json!({})).unwrap();
    let five = five
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["path"] == "/w/05")
        .unwrap()
        .clone();
    assert_eq!(five["lastUsed"], 5);
}

#[test]
fn a_forgotten_path_leaves_no_text_in_the_files() {
    let (_dir, db) = v1_copy();
    let store = Store::open(&db).unwrap();
    let marker = "FORGOTTEN-FOLDER-MARKER-5e2a";
    let path = format!("/home/u/{marker}");
    touch(&store, &path, 1).unwrap();
    let files = |db: &Path| -> Vec<Vec<u8>> {
        ["", "-wal", "-shm"]
            .iter()
            .filter_map(|s| {
                let mut n = db.as_os_str().to_os_string();
                n.push(s);
                fs::read(PathBuf::from(n)).ok()
            })
            .collect()
    };
    let has = |h: &[u8]| h.windows(marker.len()).any(|w| w == marker.as_bytes());
    assert!(
        files(&db).iter().any(|f| has(f)),
        "the marker is on disk while stored"
    );
    store
        .apply("workspaceForget", &json!({ "path": path }))
        .unwrap();
    for (i, f) in files(&db).iter().enumerate() {
        assert!(!has(f), "file #{i} still holds the forgotten path");
    }
}

#[test]
fn workspace_errors_never_hold_the_path() {
    let (_dir, db) = v1_copy();
    let store = Store::open(&db).unwrap();
    let marker = "SECRET-PATH-MARKER-91ab";
    let calls: Vec<(&str, Value)> = vec![
        (
            "workspaceTouch",
            json!({ "path": format!("/{marker}\n"), "now": 1 }),
        ),
        (
            "workspaceTouch",
            json!({ "path": format!("relative/{marker}"), "now": 1 }),
        ),
        (
            "workspaceTouch",
            json!({ "path": format!("/{marker}{}", "x".repeat(1100)), "now": 1 }),
        ),
        (
            "workspaceTouch",
            json!({ "path": format!("/{marker}"), "now": -1 }),
        ),
        (
            "workspaceForget",
            json!({ "path": format!("{marker}\u{0}") }),
        ),
        (
            "workspaceForget",
            json!({ "path": format!("/{marker}{}", "x".repeat(1100)) }),
        ),
    ];
    let mut seen = std::collections::BTreeSet::new();
    for (op, args) in calls {
        let err = store.apply(op, &args).expect_err(op);
        seen.insert(err.code());
        for text in [err.to_string(), format!("{err:?}"), format!("{err:#?}")] {
            assert!(!text.contains(marker), "{op}: {text}");
        }
    }
    assert!(seen.contains("invalid") && seen.contains("too_large"));
    assert_eq!(paths(&store), Vec::<String>::new(), "nothing was stored");
}

#[test]
fn the_limits_are_the_numbers_of_the_typescript_side() {
    let ts = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src/store/workspaceTypes.ts"),
    )
    .unwrap();
    let number = |key: &str| -> u64 {
        let at = ts
            .find(&format!("  {key}:"))
            .unwrap_or_else(|| panic!("{key} in workspaceTypes.ts"));
        ts[at + key.len() + 3..]
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse()
            .unwrap()
    };
    assert_eq!(
        number("maxWorkspaces"),
        desktop_store::caps::WORKSPACES as u64
    );
    assert_eq!(
        number("pathChars"),
        desktop_store::caps::WORKSPACE_PATH_CHARS as u64
    );
    assert_eq!(
        number("labelChars"),
        desktop_store::caps::WORKSPACE_LABEL_CHARS as u64
    );
    assert_eq!(desktop_store::caps::WORKSPACES, 20);
    assert_eq!(desktop_store::caps::WORKSPACE_PATH_CHARS, 1024);
    assert_eq!(desktop_store::caps::WORKSPACE_LABEL_CHARS, 120);
}

#[test]
fn the_path_limit_is_the_protocol_cwd_limit() {
    let src = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../packages/app-server-protocol/src/limits.ts"),
    )
    .unwrap();
    assert!(
        src.contains(&format!(
            "MAX_CWD_CHARS = {}",
            desktop_store::caps::WORKSPACE_PATH_CHARS
        )),
        "the protocol's MAX_CWD_CHARS is not the store's path limit"
    );
}
