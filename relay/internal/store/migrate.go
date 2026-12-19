// SPDX-License-Identifier: Apache-2.0
package store

import (
	"database/sql"
	"fmt"
)

// migrations are applied in order; index+1 is the schema version.
var migrations = []string{
	`CREATE TABLE requests (
		id                 TEXT PRIMARY KEY,
		received_at        INTEGER NOT NULL, -- unix milliseconds
		client             TEXT NOT NULL,
		route              TEXT NOT NULL,
		target             TEXT NOT NULL,
		status             INTEGER NOT NULL,
		class              TEXT NOT NULL,
		latency_ms         INTEGER NOT NULL,
		ttft_ms            INTEGER NOT NULL,
		prompt_tokens      INTEGER NOT NULL,
		completion_tokens  INTEGER NOT NULL,
		usage_estimated    INTEGER NOT NULL,
		cost_usd           REAL NOT NULL
	);
	CREATE INDEX requests_received_at ON requests(received_at);
	CREATE TABLE attempts (
		request_id  TEXT NOT NULL,
		seq         INTEGER NOT NULL,
		target      TEXT NOT NULL,
		key_name    TEXT NOT NULL,
		class       TEXT NOT NULL,
		duration_ms INTEGER NOT NULL,
		PRIMARY KEY (request_id, seq)
	);
	CREATE TABLE usage_daily (
		day               TEXT NOT NULL, -- UTC, YYYY-MM-DD
		provider          TEXT NOT NULL,
		model             TEXT NOT NULL,
		prompt_tokens     INTEGER NOT NULL,
		completion_tokens INTEGER NOT NULL,
		cost_usd          REAL NOT NULL,
		PRIMARY KEY (day, provider, model)
	);`,
	`CREATE TABLE models (
		provider      TEXT NOT NULL, -- provider id
		provider_type TEXT NOT NULL,
		model         TEXT NOT NULL,
		synced_at     INTEGER NOT NULL, -- unix milliseconds
		PRIMARY KEY (provider, model)
	);`,
	`CREATE TABLE jobs (
		id          TEXT PRIMARY KEY,
		kind        TEXT NOT NULL,
		state       TEXT NOT NULL,
		route       TEXT NOT NULL,
		target      TEXT NOT NULL,
		provider_id TEXT NOT NULL,
		key_name    TEXT NOT NULL,
		upstream_id TEXT NOT NULL,
		progress    REAL NOT NULL,
		est_cost_usd REAL NOT NULL,
		file_id     TEXT NOT NULL,
		err_class   TEXT NOT NULL,
		err_message TEXT NOT NULL,
		created_at  INTEGER NOT NULL, -- unix milliseconds
		updated_at  INTEGER NOT NULL,
		finished_at INTEGER           -- NULL while the job is unfinished
	);
	CREATE INDEX jobs_state ON jobs(state);
	CREATE INDEX jobs_created_at ON jobs(created_at);
	ALTER TABLE usage_daily ADD COLUMN tool INTEGER NOT NULL DEFAULT 0;`,
	`CREATE TABLE key_state (
		key_ref    TEXT PRIMARY KEY, -- secret reference such as keychain:groq, never a value
		disabled   INTEGER NOT NULL,
		updated_at INTEGER NOT NULL  -- unix milliseconds
	);`,
}

func migrate(db *sql.DB) error {
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`); err != nil {
		return err
	}
	var cur int
	if err := db.QueryRow(`SELECT COALESCE(MAX(version), 0) FROM schema_version`).Scan(&cur); err != nil {
		return err
	}
	for v := cur + 1; v <= len(migrations); v++ {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(migrations[v-1]); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("migration %d: %w", v, err)
		}
		if _, err := tx.Exec(`INSERT INTO schema_version (version) VALUES (?)`, v); err != nil {
			_ = tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}
