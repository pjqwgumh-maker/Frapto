// SPDX-License-Identifier: Apache-2.0
//! The folders the coding screen was used in (Phase 4b D9): at most 20, newest first. The conversations of
//! those folders live in the app-server, not here. The path is text from outside the store: it is checked
//! ([`caps::read_workspace_path`], [`caps::check_workspace_path_size`]) and kept as it is (no
//! canonicalisation: the shell's folder picker does that and applies the folder rules before anything is
//! touched). The label is derived here from the path, never taken from the caller.

use rusqlite::{params, OptionalExtension, TransactionBehavior};

use crate::{caps, schema, time_from_row, Store, StoreError};

/// One remembered folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Workspace {
    pub path: String,
    pub label: String,
    pub last_used: u64,
    pub created_at: u64,
}

impl Store {
    /// Newest `last_used` first (ties: newer `created_at`, then the larger path by code point, which is the
    /// byte order of SQLite's BINARY collation on UTF-8).
    pub fn workspaces_list(&self) -> Result<Vec<Workspace>, StoreError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare_cached(
            "SELECT path, label, last_used, created_at FROM workspaces ORDER BY last_used DESC, created_at DESC, path DESC",
        )?;
        let rows = stmt.query_map([], workspace_from_row)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Adds the path, or moves `last_used` of a known one to `now` (`created_at` and `label` stay). A new path
    /// makes room first: the stored ones past the newest 19 are dropped (the oldest one, when 20 are stored),
    /// in the same transaction, so the path just touched is always kept.
    pub fn workspaces_touch(&self, path: &str, now: u64) -> Result<Workspace, StoreError> {
        let path = caps::read_workspace_path(path)?;
        let at = caps::read_time(now)?;
        caps::check_workspace_path_size(path)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let known: Option<(String, i64)> = tx
            .query_row(
                "SELECT label, created_at FROM workspaces WHERE path = ?1",
                params![path],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let workspace = match known {
            Some((label, created_at)) => {
                tx.execute(
                    "UPDATE workspaces SET last_used = ?2 WHERE path = ?1",
                    params![path, at as i64],
                )?;
                Workspace {
                    path: path.to_string(),
                    label,
                    last_used: at,
                    created_at: time_from_row(created_at)?,
                }
            }
            None => {
                tx.execute(
                    "DELETE FROM workspaces WHERE path IN (SELECT path FROM workspaces ORDER BY last_used DESC, created_at DESC, path DESC LIMIT -1 OFFSET 19)",
                    [],
                )?;
                let label = caps::workspace_label(path);
                tx.execute(
                    "INSERT INTO workspaces (path, label, last_used, created_at) VALUES (?1, ?2, ?3, ?3)",
                    params![path, label, at as i64],
                )?;
                Workspace {
                    path: path.to_string(),
                    label,
                    last_used: at,
                    created_at: at,
                }
            }
        };
        tx.commit()?;
        Ok(workspace)
    }

    /// Removes the path; one that is not stored is not an error. The text is gone from the files afterwards
    /// (`secure_delete` zeroes it, and the log is checkpointed and emptied), as for a removed conversation.
    pub fn workspaces_forget(&self, path: &str) -> Result<(), StoreError> {
        let path = caps::read_workspace_path(path)?;
        caps::check_workspace_path_size(path)?;
        let mut conn = self.lock()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let removed = tx.execute("DELETE FROM workspaces WHERE path = ?1", params![path])?;
        tx.commit()?;
        if removed > 0 {
            schema::checkpoint(&conn)?;
        }
        Ok(())
    }
}

fn workspace_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Workspace> {
    Ok(Workspace {
        path: r.get(0)?,
        label: r.get(1)?,
        last_used: time_from_row(r.get(2)?)?,
        created_at: time_from_row(r.get(3)?)?,
    })
}
