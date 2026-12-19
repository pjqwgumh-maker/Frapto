// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSetKeyDisabledRoundTrip(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	got, err := s.ListDisabledKeys(ctx)
	require.NoError(t, err)
	require.Empty(t, got)

	require.NoError(t, s.SetKeyDisabled(ctx, "keychain:b", true))
	require.NoError(t, s.SetKeyDisabled(ctx, "keychain:a", true))
	require.NoError(t, s.SetKeyDisabled(ctx, "keychain:a", true)) // idempotent
	got, err = s.ListDisabledKeys(ctx)
	require.NoError(t, err)
	require.Equal(t, []string{"keychain:a", "keychain:b"}, got)
}

func TestSetKeyDisabledFalseRemovesRow(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	require.NoError(t, s.SetKeyDisabled(ctx, "keychain:a", true))
	require.NoError(t, s.SetKeyDisabled(ctx, "keychain:a", false))
	require.NoError(t, s.SetKeyDisabled(ctx, "keychain:never", false)) // no row: not an error
	var n int
	require.NoError(t, s.db.QueryRow(`SELECT COUNT(*) FROM key_state`).Scan(&n))
	require.Zero(t, n)
	got, err := s.ListDisabledKeys(ctx)
	require.NoError(t, err)
	require.Empty(t, got)
}

func TestDisabledSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.db")
	s, err := Open(path)
	require.NoError(t, err)
	require.NoError(t, s.SetKeyDisabled(context.Background(), "env:GROQ_KEY", true))
	require.NoError(t, s.Close())

	s, err = Open(path)
	require.NoError(t, err)
	defer func() { _ = s.Close() }()
	got, err := s.ListDisabledKeys(context.Background())
	require.NoError(t, err)
	require.Equal(t, []string{"env:GROQ_KEY"}, got)
}

// A database created by the previous release (schema version 3) gains key_state
// without touching its data.
func TestKeyStateMigrationAppliesToExistingDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.db")
	db, err := sql.Open("sqlite", path)
	require.NoError(t, err)
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`CREATE TABLE schema_version (version INTEGER NOT NULL)`)
	require.NoError(t, err)
	for v := 1; v <= 3; v++ {
		_, err = db.Exec(migrations[v-1])
		require.NoError(t, err)
		_, err = db.Exec(`INSERT INTO schema_version (version) VALUES (?)`, v)
		require.NoError(t, err)
	}
	_, err = db.Exec(`INSERT INTO usage_daily (day, provider, model, prompt_tokens, completion_tokens, cost_usd, tool)
		VALUES ('2026-12-01','p','m',7,3,0.5,0)`)
	require.NoError(t, err)
	require.NoError(t, db.Close())

	s, err := Open(path)
	require.NoError(t, err)
	defer func() { _ = s.Close() }()
	var ver, prompt int
	require.NoError(t, s.db.QueryRow(`SELECT MAX(version) FROM schema_version`).Scan(&ver))
	require.Equal(t, 4, ver)
	require.NoError(t, s.db.QueryRow(`SELECT prompt_tokens FROM usage_daily WHERE provider='p'`).Scan(&prompt))
	require.Equal(t, 7, prompt, "existing rows survive the migration")
	require.NoError(t, s.SetKeyDisabled(context.Background(), "keychain:x", true))
	got, err := s.ListDisabledKeys(context.Background())
	require.NoError(t, err)
	require.Equal(t, []string{"keychain:x"}, got)
}
