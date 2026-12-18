// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestRecorderReplacesModels(t *testing.T) {
	s := openTemp(t)
	r := NewRecorder(s, slog.New(slog.DiscardHandler))
	at := time.UnixMilli(1_700_000_000_000).UTC()
	r.ReplaceModels(ProviderModels{Provider: "oa", ProviderType: "openai-compat", Models: []string{"m1", "m2"}, SyncedAt: at})
	r.ReplaceModels(ProviderModels{Provider: "oa", ProviderType: "openai-compat", Models: []string{"m2", "m3", "m3"}, SyncedAt: at})
	r.ReplaceModels(ProviderModels{Provider: "g", ProviderType: "gemini", Models: []string{"x"}, SyncedAt: at})
	require.NoError(t, r.Close())

	rows, err := s.ListModels(context.Background())
	require.NoError(t, err)
	require.Equal(t, []ModelRow{
		{Provider: "g", ProviderType: "gemini", Model: "x", SyncedAt: at},
		{Provider: "oa", ProviderType: "openai-compat", Model: "m2", SyncedAt: at},
		{Provider: "oa", ProviderType: "openai-compat", Model: "m3", SyncedAt: at},
	}, rows)
}
