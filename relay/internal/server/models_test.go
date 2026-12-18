// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

type staticModels []catalog.SyncedModel

func (s staticModels) Models(context.Context) ([]catalog.SyncedModel, error) { return s, nil }

func TestModelsEndpointIncludesSynced(t *testing.T) {
	synced := staticModels{
		{Provider: "a", Model: "synced-1", SyncedAt: time.Now()},
		{Provider: "a", Model: "m", SyncedAt: time.Now()},    // duplicate of route target a/m
		{Provider: "gone", Model: "x", SyncedAt: time.Now()}, // provider no longer configured
	}
	e := newEnvRec(t, nil, nil, nil, func(o *Options) { o.Models = synced })
	resp := e.do(t, "GET", "/v1/models", nil, nil)
	require.Equal(t, 200, resp.StatusCode)
	var b struct {
		Data []struct{ ID, OwnedBy string }
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	count := map[string]int{}
	for _, m := range b.Data {
		count[m.ID]++
	}
	require.Equal(t, 1, count["a/synced-1"])
	require.Equal(t, 1, count["a/m"])
	require.Zero(t, count["gone/x"])
}

func TestServerRecordsCost(t *testing.T) {
	cat, err := catalog.FromJSON([]byte(`{"fake":{"m":{"context_window":1000,"input_usd_per_mtok":1000000,"output_usd_per_mtok":2000000}}}`))
	require.NoError(t, err)
	st, err := store.Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	rec := store.NewRecorder(st, slog.New(slog.DiscardHandler))
	e := newEnvRec(t, nil, nil, rec, func(o *Options) { o.Catalog = cat })
	body := strings.NewReader(`{"model":"route:fast","messages":[{"role":"user","content":"hi"}]}`)
	resp := e.do(t, "POST", "/v1/chat/completions", body, nil)
	require.Equal(t, 200, resp.StatusCode)
	_, _ = io.Copy(io.Discard, resp.Body)
	require.NoError(t, rec.Close())
	got, err := st.ListRequests(context.Background(), store.RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 1)
	r := got[0]
	require.InDelta(t, float64(r.PromptTokens)*1+float64(r.CompletionTokens)*2, r.CostUSD, 1e-9)
	require.Positive(t, r.CostUSD)
}
