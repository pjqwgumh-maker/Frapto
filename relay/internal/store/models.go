// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"time"
)

// ProviderModels is the model list one provider reported at SyncedAt.
type ProviderModels struct {
	Provider     string // provider id
	ProviderType string
	Models       []string
	SyncedAt     time.Time
}

// ModelRow is one stored synced model.
type ModelRow struct {
	Provider, ProviderType, Model string
	SyncedAt                      time.Time
}

// ReplaceModels replaces the provider's stored models with pm.Models.
// Production code calls it only through Recorder.ReplaceModels so that the
// database has a single writer.
func (s *Store) ReplaceModels(ctx context.Context, pm ProviderModels) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `DELETE FROM models WHERE provider = ?`, pm.Provider); err != nil {
		return err
	}
	at := pm.SyncedAt.UnixMilli()
	for _, m := range pm.Models {
		if _, err := tx.ExecContext(ctx, `INSERT INTO models (provider, provider_type, model, synced_at)
			VALUES (?,?,?,?) ON CONFLICT (provider, model) DO NOTHING`,
			pm.Provider, pm.ProviderType, m, at); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ListModels returns every stored synced model, ordered by provider and model.
func (s *Store) ListModels(ctx context.Context) ([]ModelRow, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT provider, provider_type, model, synced_at
		FROM models ORDER BY provider, model`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []ModelRow
	for rows.Next() {
		var m ModelRow
		var at int64
		if err := rows.Scan(&m.Provider, &m.ProviderType, &m.Model, &at); err != nil {
			return nil, err
		}
		m.SyncedAt = time.UnixMilli(at).UTC()
		out = append(out, m)
	}
	return out, rows.Err()
}
