// SPDX-License-Identifier: Apache-2.0
//! The conversation store of Frapto Desktop (D2, D10, D11, D12): SQLite behind a narrow API.
//!
//! This crate does not depend on Tauri, so `cargo test -p desktop-store` runs without WebKit or GTK. The
//! Tauri shell only wraps it in `store_*` commands; it never passes SQL through. The operations have the
//! names and the rules of the TypeScript `ConversationStore` (`src/store/types.ts`), and both sides run the
//! same contract vectors (`src/store/vectors/store-vectors.json`).
//!
//! Rules that hold for every call:
//! - Every argument is checked here, whoever sent it ([`caps`]); all SQL is a constant with bound
//!   parameters (a test scans the source for anything else).
//! - The order of checks is: shape of every argument ([`StoreError::Invalid`]), sizes ([`StoreError::TooLarge`]),
//!   existence ([`StoreError::NotFound`]), duplicates and state (`Invalid`), count limits
//!   ([`StoreError::Limit`]), the soft size limit ([`StoreError::StoreFull`]).
//! - Every write is one transaction: a failure leaves nothing half written.
//! - A [`StoreError`] is a code with one fixed sentence. It never holds text the user or the model wrote,
//!   a path or an SQLite message.
//! - Schema version 2 adds the list of workspaces ([`Store::workspaces_touch`] and friends, `src/store/workspaceTypes.ts`):
//!   at most 20 folder paths, checked as untrusted text ([`caps::read_workspace_path`]), with a label derived here.
//!   Migrating from version 1 only adds that table, in one transaction with the version stamp ([`schema`]).
//! - The file holds no token or key, only conversations. It is plain text on disk (D12); the protection is
//!   the mode 0600 / 0700 on Unix, `secure_delete`, and [`Store::remove_all`] (which also vacuums).

use std::fmt;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{Map, Value};

pub mod caps;
mod schema;
mod wire;
mod workspaces;

pub use workspaces::Workspace;

#[cfg(test)]
mod tests;

/// What went wrong, as a code. `Display` is one fixed sentence per code (the same as `StoreError` in `types.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    Invalid,
    TooLarge,
    Limit,
    NotFound,
    StoreFull,
    Io,
}

impl StoreError {
    /// The code the TypeScript side uses (`StoreErrorCode`).
    pub fn code(&self) -> &'static str {
        match self {
            StoreError::Invalid => "invalid",
            StoreError::TooLarge => "too_large",
            StoreError::Limit => "limit",
            StoreError::NotFound => "not_found",
            StoreError::StoreFull => "store_full",
            StoreError::Io => "io",
        }
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            StoreError::Invalid => "The store refused the request because a value was not valid.",
            StoreError::TooLarge => {
                "The store refused the request because a text was longer than the limit."
            }
            StoreError::Limit => "The store refused the request because a count limit was reached.",
            StoreError::NotFound => "The store has no conversation or entry with that id.",
            StoreError::StoreFull => "The store is full. Delete conversations to make room.",
            StoreError::Io => "The store could not read or write its data.",
        })
    }
}

impl std::error::Error for StoreError {}

// The cause of an I/O or SQLite error is dropped on purpose: its message can hold a path or a value.
impl From<rusqlite::Error> for StoreError {
    fn from(_: rusqlite::Error) -> Self {
        StoreError::Io
    }
}

impl From<std::io::Error> for StoreError {
    fn from(_: std::io::Error) -> Self {
        StoreError::Io
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    User,
    Answer,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Role::User => "user",
            Role::Answer => "answer",
        }
    }
    fn parse(s: &str) -> Result<Role, StoreError> {
        match s {
            "user" => Ok(Role::User),
            "answer" => Ok(Role::Answer),
            _ => Err(StoreError::Invalid),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Pending,
    Complete,
    Partial,
    Stopped,
    Unknown,
    Failed,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Pending => "pending",
            Status::Complete => "complete",
            Status::Partial => "partial",
            Status::Stopped => "stopped",
            Status::Unknown => "unknown",
            Status::Failed => "failed",
        }
    }
    fn parse(s: &str) -> Result<Status, StoreError> {
        match s {
            "pending" => Ok(Status::Pending),
            "complete" => Ok(Status::Complete),
            "partial" => Ok(Status::Partial),
            "stopped" => Ok(Status::Stopped),
            "unknown" => Ok(Status::Unknown),
            "failed" => Ok(Status::Failed),
            _ => Err(StoreError::Invalid),
        }
    }
}

/// Which route and target served an answer, in the closed forms of `src/chat/stamp.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Stamp {
    pub route: Option<String>,
    pub target: Option<String>,
    pub attempts: Option<u64>,
    pub fallback_reason: Option<String>,
    pub request_id: Option<String>,
}

impl Stamp {
    pub fn is_empty(&self) -> bool {
        self.route.is_none()
            && self.target.is_none()
            && self.attempts.is_none()
            && self.fallback_reason.is_none()
            && self.request_id.is_none()
    }

    fn to_value(&self) -> Value {
        let mut m = Map::new();
        if let Some(v) = &self.route {
            m.insert("route".into(), Value::from(v.as_str()));
        }
        if let Some(v) = &self.target {
            m.insert("target".into(), Value::from(v.as_str()));
        }
        if let Some(v) = self.attempts {
            m.insert("attempts".into(), Value::from(v));
        }
        if let Some(v) = &self.fallback_reason {
            m.insert("fallbackReason".into(), Value::from(v.as_str()));
        }
        if let Some(v) = &self.request_id {
            m.insert("requestId".into(), Value::from(v.as_str()));
        }
        Value::Object(m)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub route: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub id: String,
    pub conversation_id: String,
    /// 1, 2, 3... inside one conversation, assigned by the store.
    pub seq: u64,
    pub role: Role,
    pub text: String,
    pub status: Status,
    pub stamp: Option<Stamp>,
    pub created_at: u64,
}

/// An entry as the caller sends it (the store assigns `seq`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewEntry {
    pub id: String,
    pub conversation_id: String,
    pub role: Role,
    pub text: String,
    pub status: Status,
    pub stamp: Option<Stamp>,
    pub created_at: u64,
}

/// What `finish` writes into a pending entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Patch {
    pub text: String,
    pub status: Status,
    /// `None` or an empty stamp keeps the stored one.
    pub stamp: Option<Stamp>,
}

/// The conversation store. One connection behind a mutex, so it can be shared between the threads of the shell.
pub struct Store {
    conn: Mutex<Connection>,
    /// Compared with the database's pages in use plus the new text (not with the text alone, as the TypeScript
    /// `MemoryStore` does: see `the_soft_limit_counts_pages_in_use_not_only_the_text`).
    soft_limit: u64,
}

impl Store {
    /// Opens (and creates, and migrates) the database at `path`. On Unix the file is made 0600, and a
    /// directory created for it 0700. A database with a newer schema than this build is refused.
    pub fn open(path: &Path) -> Result<Store, StoreError> {
        Store::open_with_soft_limit(path, caps::SOFT_LIMIT_BYTES)
    }

    /// Like [`Store::open`] with another soft size limit (the tests use a small one).
    pub fn open_with_soft_limit(path: &Path, soft_limit: u64) -> Result<Store, StoreError> {
        schema::prepare_file(path)?;
        let conn = schema::open_connection(path)?;
        Ok(Store {
            conn: Mutex::new(conn),
            soft_limit,
        })
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, StoreError> {
        self.conn.lock().map_err(|_| StoreError::Io)
    }

    /// Newest `updated_at` first (ties: newer `created_at`, then larger id).
    pub fn list(&self) -> Result<Vec<Conversation>, StoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare_cached(
            "SELECT id, title, route, created_at, updated_at FROM conversations ORDER BY updated_at DESC, created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([], conversation_from_row)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn create(
        &self,
        id: &str,
        title: &str,
        route: &str,
        now: u64,
    ) -> Result<Conversation, StoreError> {
        let id = caps::read_id(id)?;
        let title = caps::normalize_title(title)?;
        let route = caps::read_route(route)?;
        let at = caps::read_time(now)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if conversation_exists(&tx, id)? {
            return Err(StoreError::Invalid);
        }
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM conversations", [], |r| r.get(0))?;
        if count as usize >= caps::CONVERSATIONS {
            return Err(StoreError::Limit);
        }
        tx.execute(
            "INSERT INTO conversations (id, title, route, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
            params![id, title, route, at as i64],
        )?;
        tx.commit()?;
        Ok(Conversation {
            id: id.to_string(),
            title,
            route: route.to_string(),
            created_at: at,
            updated_at: at,
        })
    }

    pub fn rename(&self, id: &str, title: &str, now: u64) -> Result<(), StoreError> {
        let id = caps::read_id(id)?;
        let title = caps::normalize_title(title)?;
        let at = caps::read_time(now)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_conversation(&tx, id)?;
        tx.execute(
            "UPDATE conversations SET title = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, title, at as i64],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_route(&self, id: &str, route: &str, now: u64) -> Result<(), StoreError> {
        let id = caps::read_id(id)?;
        let route = caps::read_route(route)?;
        let at = caps::read_time(now)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_conversation(&tx, id)?;
        tx.execute(
            "UPDATE conversations SET route = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, route, at as i64],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Removes the conversation and its entries in one transaction. The text is gone from the files afterwards
    /// (`secure_delete` zeroes it, and the log is checkpointed and emptied).
    pub fn remove(&self, id: &str) -> Result<(), StoreError> {
        let id = caps::read_id(id)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_conversation(&tx, id)?;
        tx.execute(
            "DELETE FROM entries WHERE conversation_id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM conversations WHERE id = ?1", params![id])?;
        tx.commit()?;
        schema::checkpoint(&conn)
    }

    /// Deletes everything in one transaction, then vacuums the file and empties the log (D12).
    pub fn remove_all(&self) -> Result<(), StoreError> {
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM entries", [])?;
        tx.execute("DELETE FROM conversations", [])?;
        tx.commit()?;
        conn.execute_batch("VACUUM")?;
        schema::checkpoint(&conn)
    }

    /// Oldest first (`seq` ascending).
    pub fn entries(&self, conversation_id: &str) -> Result<Vec<Entry>, StoreError> {
        let id = caps::read_id(conversation_id)?;
        let conn = self.lock()?;
        require_conversation(&conn, id)?;
        let mut stmt = conn.prepare_cached(
            "SELECT id, conversation_id, seq, role, text, status, stamp, created_at FROM entries WHERE conversation_id = ?1 ORDER BY seq ASC",
        )?;
        let rows = stmt.query_map(params![id], entry_from_row)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn append(&self, e: &NewEntry, now: u64) -> Result<Entry, StoreError> {
        let id = caps::read_id(&e.id)?;
        let conversation_id = caps::read_id(&e.conversation_id)?;
        let created_at = caps::read_time(e.created_at)?;
        let stamp = caps::check_stamp(e.stamp.as_ref())?;
        let at = caps::read_time(now)?;
        caps::check_text_size(e.role, &e.text)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_conversation(&tx, conversation_id)?;
        let taken: Option<i64> = tx
            .query_row("SELECT 1 FROM entries WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .optional()?;
        if taken.is_some() {
            return Err(StoreError::Invalid);
        }
        let held: i64 = tx.query_row(
            "SELECT COUNT(*) FROM entries WHERE conversation_id = ?1",
            params![conversation_id],
            |r| r.get(0),
        )?;
        if held as usize >= caps::ENTRIES_PER_CONVERSATION {
            return Err(StoreError::Limit);
        }
        if schema::used_bytes(&tx)?.saturating_add(e.text.len() as u64) > self.soft_limit {
            return Err(StoreError::StoreFull);
        }
        let seq = held as u64 + 1;
        let stamp_text = stamp.as_ref().map(|s| s.to_value().to_string());
        tx.execute(
            "INSERT INTO entries (id, conversation_id, seq, role, text, status, stamp, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, conversation_id, seq as i64, e.role.as_str(), e.text, e.status.as_str(), stamp_text, created_at as i64],
        )?;
        tx.execute(
            "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
            params![conversation_id, at as i64],
        )?;
        tx.commit()?;
        Ok(Entry {
            id: id.to_string(),
            conversation_id: conversation_id.to_string(),
            seq,
            role: e.role,
            text: e.text.clone(),
            status: e.status,
            stamp,
            created_at,
        })
    }

    /// Only a `pending` entry can be finished, and never into `pending`. An absent or empty stamp keeps the stored one.
    pub fn finish(&self, id: &str, patch: &Patch, now: u64) -> Result<(), StoreError> {
        let id = caps::read_id(id)?;
        if patch.status == Status::Pending {
            return Err(StoreError::Invalid);
        }
        let stamp = caps::check_stamp(patch.stamp.as_ref())?;
        let at = caps::read_time(now)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let stored: Option<(String, String, String, i64)> = tx
            .query_row(
                "SELECT conversation_id, role, status, length(CAST(text AS BLOB)) FROM entries WHERE id = ?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((conversation_id, role, status, old_len)) = stored else {
            return Err(StoreError::NotFound);
        };
        if Status::parse(&status)? != Status::Pending {
            return Err(StoreError::Invalid);
        }
        caps::check_text_size(Role::parse(&role)?, &patch.text)?;
        let grow = patch.text.len() as i64 - old_len;
        if grow > 0 && schema::used_bytes(&tx)?.saturating_add(grow as u64) > self.soft_limit {
            return Err(StoreError::StoreFull);
        }
        let stamp_text = stamp.as_ref().map(|s| s.to_value().to_string());
        tx.execute(
            "UPDATE entries SET text = ?2, status = ?3, stamp = COALESCE(?4, stamp) WHERE id = ?1",
            params![id, patch.text, patch.status.as_str(), stamp_text],
        )?;
        tx.execute(
            "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
            params![conversation_id, at as i64],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// At start-up: every `pending` entry becomes `unknown` (D10), and the conversations that had one move to
    /// `now`. Returns how many entries changed.
    pub fn recover_pending(&self, now: u64) -> Result<u64, StoreError> {
        let at = caps::read_time(now)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE conversations SET updated_at = ?1 WHERE id IN (SELECT DISTINCT conversation_id FROM entries WHERE status = 'pending')",
            params![at as i64],
        )?;
        let changed = tx.execute(
            "UPDATE entries SET status = 'unknown' WHERE status = 'pending'",
            [],
        )?;
        tx.commit()?;
        Ok(changed as u64)
    }
}

fn conversation_exists(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM conversations WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn require_conversation(conn: &Connection, id: &str) -> Result<(), StoreError> {
    if conversation_exists(conn, id)? {
        Ok(())
    } else {
        Err(StoreError::NotFound)
    }
}

fn time_from_row(v: i64) -> rusqlite::Result<u64> {
    u64::try_from(v).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(0, v))
}

fn conversation_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Conversation> {
    Ok(Conversation {
        id: r.get(0)?,
        title: r.get(1)?,
        route: r.get(2)?,
        created_at: time_from_row(r.get(3)?)?,
        updated_at: time_from_row(r.get(4)?)?,
    })
}

fn entry_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Entry> {
    let role: String = r.get(3)?;
    let status: String = r.get(5)?;
    let stamp: Option<String> = r.get(6)?;
    let bad = |i: usize| {
        rusqlite::Error::InvalidColumnType(i, "value".into(), rusqlite::types::Type::Text)
    };
    Ok(Entry {
        id: r.get(0)?,
        conversation_id: r.get(1)?,
        seq: time_from_row(r.get(2)?)?,
        role: Role::parse(&role).map_err(|_| bad(3))?,
        text: r.get(4)?,
        status: Status::parse(&status).map_err(|_| bad(5))?,
        stamp: match stamp {
            None => None,
            Some(s) => Some(wire::stamp_from_stored(&s).map_err(|_| bad(6))?),
        },
        created_at: time_from_row(r.get(7)?)?,
    })
}
