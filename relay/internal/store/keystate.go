// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"database/sql"
	"strings"
	"time"
)

// SetKeyDisabled records whether the key with the secret reference ref
// (keychain:name, env:VAR, file:path; never a value) is disabled by the
// operator. Disabling is per reference, across every provider that uses it.
// Enabling (false) removes the row. The write is synchronous, not routed
// through the Recorder: it is a rare operator action whose result the caller
// must be able to rely on before it answers. The connection is shared, so it
// queues behind the Recorder's writes.
func (s *Store) SetKeyDisabled(ctx context.Context, ref string, disabled bool) error {
	if !disabled {
		_, err := s.db.ExecContext(ctx, `DELETE FROM key_state WHERE key_ref = ?`, ref)
		return err
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO key_state (key_ref, disabled, updated_at)
		VALUES (?, 1, ?)
		ON CONFLICT (key_ref) DO UPDATE SET disabled = 1, updated_at = excluded.updated_at`,
		ref, time.Now().UnixMilli())
	return err
}

// ListDisabledKeys returns the references of all disabled keys, sorted. The
// result set is read to the end before returning (the connection is shared).
func (s *Store) ListDisabledKeys(ctx context.Context) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT key_ref FROM key_state WHERE disabled = 1 ORDER BY key_ref`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []string{}
	for rows.Next() {
		var ref string
		if err := rows.Scan(&ref); err != nil {
			return nil, err
		}
		out = append(out, ref)
	}
	return out, rows.Err()
}

// ReadDisabledKeys lists the disabled key references of the database at path
// without changing it: it opens read-only, applies no migration and creates
// nothing. A database from before key_state existed has none disabled. For
// callers (doctor) that must not touch a database a running relay owns.
func ReadDisabledKeys(ctx context.Context, path string) ([]string, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	rows, err := db.QueryContext(ctx, `SELECT key_ref FROM key_state WHERE disabled = 1 ORDER BY key_ref`)
	if err != nil {
		if strings.Contains(err.Error(), "no such table") {
			return []string{}, nil
		}
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []string{}
	for rows.Next() {
		var ref string
		if err := rows.Scan(&ref); err != nil {
			return nil, err
		}
		out = append(out, ref)
	}
	return out, rows.Err()
}
