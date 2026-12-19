// SPDX-License-Identifier: Apache-2.0
package catalog

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

func TestSyncAllStoresModels(t *testing.T) {
	var gotAuth string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		gotAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"llama-3.3-70b-versatile"},{"id":"mystery-model"}]}`))
	}))
	defer up.Close()

	st, err := store.Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	defer func() { _ = st.Close() }()

	c := &config.Config{Providers: []config.Provider{
		{ID: "groq", Type: "openai-compat", BaseURL: up.URL + "/v1", Keys: []string{"env:GROQ_KEY"}},
		{ID: "f", Type: "fake", Fake: &config.FakeSpec{Models: []string{"m"}}},
		{ID: "down", Type: "openai-compat", BaseURL: "http://127.0.0.1:1/v1"}, // fails: skipped
	}}
	c.ApplyDefaults()
	res := &secrets.Resolver{Env: func(string) string { return "sekrit" }}
	s := NewSyncer(st, builtin.NewRegistry(c.Policy), res, Embedded(), slog.New(slog.DiscardHandler))
	require.NoError(t, s.SyncAll(context.Background(), c))
	require.Equal(t, "Bearer sekrit", gotAuth)

	ms, err := s.Models(context.Background())
	require.NoError(t, err)
	type pm struct {
		p, m  string
		known bool
	}
	var got []pm
	for _, m := range ms {
		require.False(t, m.SyncedAt.IsZero())
		got = append(got, pm{m.Provider, m.Model, m.Known})
	}
	require.Equal(t, []pm{{"f", "m", false}, {"groq", "llama-3.3-70b-versatile", true}, {"groq", "mystery-model", false}}, got)
	require.Equal(t, 131072, ms[1].Info.ContextWindow)
}

func TestSyncAllResolvesHeaderRefs(t *testing.T) {
	var gotAuth string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"x"}]}`))
	}))
	defer up.Close()
	st, err := store.Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	defer func() { _ = st.Close() }()
	c := &config.Config{Providers: []config.Provider{
		{ID: "gw", Type: "openai-compat", BaseURL: up.URL + "/v1", Headers: map[string]string{"Authorization": "env:GW_TOKEN"}},
	}}
	c.ApplyDefaults()
	res := &secrets.Resolver{Env: func(n string) string { return "resolved-" + n }}
	s := NewSyncer(st, builtin.NewRegistry(c.Policy), res, Embedded(), slog.New(slog.DiscardHandler))
	require.NoError(t, s.SyncAll(context.Background(), c))
	require.Equal(t, "resolved-GW_TOKEN", gotAuth)
	require.Equal(t, "env:GW_TOKEN", c.Providers[0].Headers["Authorization"], "config snapshot must stay unchanged")
}

// syncUpstream serves /v1/models and records the Authorization header of each call.
func syncUpstream(t *testing.T) (*httptest.Server, func() []string) {
	t.Helper()
	var mu sync.Mutex
	var auths []string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		auths = append(auths, r.Header.Get("Authorization"))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"x"}]}`))
	}))
	t.Cleanup(up.Close)
	return up, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), auths...)
	}
}

func TestSyncSkipsDisabledKeys(t *testing.T) {
	up, calls := syncUpstream(t)
	st, err := store.Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	defer func() { _ = st.Close() }()
	c := &config.Config{Providers: []config.Provider{
		{ID: "p", Type: "openai-compat", BaseURL: up.URL + "/v1", Keys: []string{"env:A", "env:B"}},
	}}
	c.ApplyDefaults()
	res := &secrets.Resolver{Env: func(n string) string { return "val-" + n }}
	s := NewSyncer(st, builtin.NewRegistry(c.Policy), res, Embedded(), slog.New(slog.DiscardHandler))
	s.Disabled = func(ref string) bool { return ref == "env:A" }
	require.NoError(t, s.SyncAll(context.Background(), c))
	require.Equal(t, []string{"Bearer val-B"}, calls(), "the disabled key is never sent upstream")
	ms, err := s.Models(context.Background())
	require.NoError(t, err)
	require.Len(t, ms, 1)
}

func TestSyncAllKeysDisabledMakesNoUpstreamCall(t *testing.T) {
	up, calls := syncUpstream(t)
	st, err := store.Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	defer func() { _ = st.Close() }()
	c := &config.Config{Providers: []config.Provider{
		{ID: "p", Type: "openai-compat", BaseURL: up.URL + "/v1", Keys: []string{"env:A", "env:B"}},
	}}
	c.ApplyDefaults()
	res := &secrets.Resolver{Env: func(n string) string { return "val-" + n }}
	var buf bytes.Buffer
	s := NewSyncer(st, builtin.NewRegistry(c.Policy), res, Embedded(), slog.New(slog.NewTextHandler(&buf, nil)))
	s.Disabled = func(string) bool { return true }
	require.NoError(t, s.SyncAll(context.Background(), c))
	require.Empty(t, calls())
	require.Contains(t, buf.String(), "model sync skipped: no usable key")
	require.NotContains(t, buf.String(), "val-")
}
