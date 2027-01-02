// SPDX-License-Identifier: Apache-2.0
//! The database file: how it is opened and how its schema is versioned. The version lives in
//! `PRAGMA user_version`. Version 0 is a database that has the tables but no version (or nothing at all);
//! opening it creates what is missing and stamps version 1 without touching a row. Version 2 (Phase 4b) adds
//! the `workspaces` table and nothing else: no row of version 1 is read or changed. Every step of a migration
//! and the stamp of the new version are one transaction, so a failure leaves the file as it was, and the next
//! start tries again. A database with a newer version than this build knows is refused and left alone.

use std::fs;
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, TransactionBehavior};

use crate::StoreError;

pub const CURRENT_VERSION: i64 = 2;

/// Version 1. Every statement is `IF NOT EXISTS`, so running it over a version-0 database keeps its rows.
const SCHEMA_V1: &str = "
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  route TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  role TEXT NOT NULL CHECK (role IN ('user', 'answer')),
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'complete', 'partial', 'stopped', 'unknown', 'failed')),
  stamp TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_order ON conversations (updated_at DESC, created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_conversation_seq ON entries (conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_entries_pending ON entries (status) WHERE status = 'pending';
";

/// Version 2: the folders of the coding screen (D9). The CHECKs repeat the limits of `caps` so that the file
/// itself refuses a row the store would refuse (`length` counts characters, not bytes).
const SCHEMA_V2: &str = "
CREATE TABLE IF NOT EXISTS workspaces (
  path TEXT PRIMARY KEY NOT NULL CHECK (length(path) BETWEEN 1 AND 1024),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  last_used INTEGER NOT NULL CHECK (last_used >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
);
CREATE INDEX IF NOT EXISTS idx_workspaces_order ON workspaces (last_used DESC, created_at DESC, path DESC);
";

/// Creates the file (mode 0600 on Unix) and its directory (0700, only when it is created here) if they are missing.
pub fn prepare_file(path: &Path) -> Result<(), StoreError> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        if !parent.exists() {
            create_private_dir(parent)?;
        }
    }
    create_private_file(path)
}

#[cfg(unix)]
fn create_private_dir(dir: &Path) -> Result<(), StoreError> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    Ok(())
}

#[cfg(not(unix))]
fn create_private_dir(dir: &Path) -> Result<(), StoreError> {
    fs::create_dir_all(dir)?;
    Ok(())
}

#[cfg(unix)]
fn create_private_file(path: &Path) -> Result<(), StoreError> {
    use std::fs::OpenOptions;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    // Created private from the start (no window in which it is readable), and an existing file is tightened.
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(())
}

#[cfg(not(unix))]
fn create_private_file(path: &Path) -> Result<(), StoreError> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    Ok(())
}

/// Opens the file and puts the connection in the state the store relies on: foreign keys, WAL, secure delete.
pub fn open_connection(path: &Path) -> Result<Connection, StoreError> {
    let mut conn = Connection::open(path)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "foreign_keys", true)?;
    conn.pragma_update(None, "secure_delete", true)?;
    let mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(StoreError::Io);
    }
    migrate(&mut conn)?;
    Ok(conn)
}

fn migrate(conn: &mut Connection) -> Result<(), StoreError> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if !(0..=CURRENT_VERSION).contains(&version) {
        return Err(StoreError::Io);
    }
    if version < 1 {
        tx.execute_batch(SCHEMA_V1)?;
        // A version-0 database must really have the columns this build reads and writes.
        tx.prepare("SELECT id, title, route, created_at, updated_at FROM conversations LIMIT 0")?;
        tx.prepare("SELECT id, conversation_id, seq, role, text, status, stamp, created_at FROM entries LIMIT 0")?;
    }
    if version < 2 {
        tx.execute_batch(SCHEMA_V2)?;
        // Something else under the same name (an older or foreign table) must not pass for this one.
        tx.prepare("SELECT path, label, last_used, created_at FROM workspaces LIMIT 0")?;
    }
    if version < CURRENT_VERSION {
        // Stamped last, in the same transaction as the steps: all of it or none of it.
        tx.pragma_update(None, "user_version", CURRENT_VERSION)?;
    }
    tx.commit()?;
    Ok(())
}

/// Bytes the database holds (pages in use, not counting free pages that a delete gave back).
pub fn used_bytes(conn: &Connection) -> Result<u64, StoreError> {
    let pages: i64 = conn.query_row("PRAGMA page_count", [], |r| r.get(0))?;
    let free: i64 = conn.query_row("PRAGMA freelist_count", [], |r| r.get(0))?;
    let size: i64 = conn.query_row("PRAGMA page_size", [], |r| r.get(0))?;
    Ok((pages - free).max(0) as u64 * size.max(0) as u64)
}

/// After a delete: moves the write-ahead log into the database file and empties it, so that no copy of the
/// deleted text stays behind in the log (secure delete has zeroed the pages the text was on).
pub fn checkpoint(conn: &Connection) -> Result<(), StoreError> {
    conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    Ok(())
}
