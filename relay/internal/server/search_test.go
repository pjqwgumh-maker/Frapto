// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

type toolsEnv struct {
	*env
	st   *store.Store
	rec  *store.Recorder
	logs *bytes.Buffer
	dir  string
	db   string
	rt   *router.Router
}

// newToolsEnv serves search providers s1,s2 (route "srch"), image providers
// i1,i2 (route "img"), a media store, a recorder and a ledger over the store.
func newToolsEnv(t *testing.T, scripts map[string][]string, mut func(*config.Config)) *toolsEnv {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "relay.db")
	st, err := store.Open(dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	rec := store.NewRecorder(st, slog.New(slog.DiscardHandler))
	t.Cleanup(func() { _ = rec.Close() }) // runs before the store is closed
	ms, err := media.Open(filepath.Join(dir, "media"))
	require.NoError(t, err)
	logs := &bytes.Buffer{}
	te := &toolsEnv{st: st, rec: rec, logs: logs, dir: dir, db: dbPath}
	te.env = newEnvRec(t, scripts, func(c *config.Config) {
		for id, cat := range map[string]string{"s1": "search", "s2": "search", "i1": "image", "i2": "image"} {
			c.Providers = append(c.Providers, config.Provider{ID: id, Type: "fake", Category: cat, Keys: []string{"env:K1", "env:K2"}, Fake: &config.FakeSpec{Script: scripts[id]}})
		}
		c.Routes = append(c.Routes,
			config.Route{Name: "srch", Category: "search", Targets: []config.Target{{Provider: "s1"}, {Provider: "s2"}}},
			config.Route{Name: "img", Category: "image", Targets: []config.Target{{Model: "i1/m"}, {Model: "i2/m"}}},
		)
		c.Defaults.Search, c.Defaults.Image = "srch", "img"
		if mut != nil {
			mut(c)
		}
	}, rec, func(o *Options) {
		o.Log = slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
		o.Media = ms
		te.rt = o.Router
		o.Router.SetTools(builtin.NewToolRegistry(o.Store.Current().Policy), cost.NewLedger(st, nil))
	})
	return te
}

func (te *toolsEnv) records(t *testing.T) []store.RequestRecord {
	t.Helper()
	require.NoError(t, te.rec.Close())
	got, err := te.st.ListRequests(context.Background(), store.RequestFilter{})
	require.NoError(t, err)
	return got
}

func postJSON(t *testing.T, e *env, path, body string) *http.Response {
	t.Helper()
	return e.do(t, "POST", path, strings.NewReader(body), map[string]string{"Content-Type": "application/json"})
}

func decode(t *testing.T, resp *http.Response) map[string]any {
	t.Helper()
	var m map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&m))
	return m
}

func TestSearchHappyPath(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"tauri sidecar"}`)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "srch", resp.Header.Get("X-Frapto-Route"))
	require.Equal(t, "s1", resp.Header.Get("X-Frapto-Target"))
	require.Equal(t, "1", resp.Header.Get("X-Frapto-Attempts"))
	require.NotEmpty(t, resp.Header.Get("X-Frapto-Request-Id"))
	require.Empty(t, resp.Header.Get("X-Frapto-Fallback-Reason"))
	m := decode(t, resp)
	results := m["results"].([]any)
	require.Len(t, results, 3)
	first := results[0].(map[string]any)
	require.NotEmpty(t, first["title"])
	require.NotEmpty(t, first["url"])
	require.Contains(t, first, "content")
	require.Nil(t, first["content"], "include_content=false gives null content")
	f := m["frapto"].(map[string]any)
	require.Equal(t, "s1", f["target"])
	require.Equal(t, "srch", f["route"])
	require.EqualValues(t, 1, f["attempts"])
	require.Contains(t, f, "cost_usd")
}

func TestSearchIncludeContentAndMaxResults(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q","max_results":2,"include_content":true}`)
	require.Equal(t, 200, resp.StatusCode)
	results := decode(t, resp)["results"].([]any)
	require.Len(t, results, 2)
	require.NotNil(t, results[0].(map[string]any)["content"])
}

func TestSearchFallbackHeader(t *testing.T) {
	e := newToolsEnv(t, map[string][]string{"s1": {"429", "429"}}, nil)
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "s2", resp.Header.Get("X-Frapto-Target"))
	require.Equal(t, "3", resp.Header.Get("X-Frapto-Attempts"))
	require.Equal(t, "s1:rate_limited", resp.Header.Get("X-Frapto-Fallback-Reason"))
}

func TestSearchRouteAndCategoryMismatch(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q","route":"s2"}`)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "s2", resp.Header.Get("X-Frapto-Target"))
	resp = postJSON(t, e.env, "/frapto/v1/search", `{"query":"q","route":"img"}`)
	require.Equal(t, 400, resp.StatusCode)
	resp = postJSON(t, e.env, "/frapto/v1/search", `{"query":"q","route":"nope"}`)
	require.Equal(t, 404, resp.StatusCode)
}

func TestSearchValidation(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	for _, body := range []string{
		`{}`, `{"query":""}`, `{"query":"   "}`,
		`{"query":"q","max_results":0}`, `{"query":"q","max_results":21}`, `{"query":"q","max_results":-1}`,
		`{"query":"q","recency_days":-1}`, `not json`,
	} {
		resp := postJSON(t, e.env, "/frapto/v1/search", body)
		require.Equal(t, 400, resp.StatusCode, body)
		require.Equal(t, "invalid_request", errType(t, resp), body)
	}
	for _, n := range []string{"1", "20"} {
		resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q","max_results":`+n+`}`)
		require.Equal(t, 200, resp.StatusCode, n)
	}
}

func TestSearchRequiresToken(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	req, _ := http.NewRequest("POST", e.srv.URL+"/frapto/v1/search", strings.NewReader(`{"query":"q"}`))
	resp, err := e.srv.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, 401, resp.StatusCode)
}

func TestSearchNotLoggedQuery(t *testing.T) {
	e := newToolsEnv(t, map[string][]string{"s1": {"429", "429"}}, nil)
	const q = "my very secret search words"
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"`+q+`"}`)
	require.Equal(t, 200, resp.StatusCode)
	_, _ = io.Copy(io.Discard, resp.Body)
	recs := e.records(t)
	require.Len(t, recs, 1)
	r := recs[0]
	require.Equal(t, "srch", r.Route)
	require.Equal(t, "s2", r.Target)
	require.Equal(t, 200, r.Status)
	require.Len(t, r.Attempts, 3)
	require.Positive(t, r.CostUSD, "tool cost comes from the reservation, not from tokens")
	require.NotContains(t, e.logs.String(), q)
	require.NotContains(t, e.logs.String(), "value-of")
	require.NoError(t, e.st.Close())
	for _, suffix := range []string{"", "-wal"} {
		raw, err := os.ReadFile(e.db + suffix)
		if os.IsNotExist(err) {
			continue
		}
		require.NoError(t, err)
		require.NotContains(t, string(raw), q)
	}
}

func TestSearchAllFailed503(t *testing.T) {
	e := newToolsEnv(t, map[string][]string{"s1": {"500"}, "s2": {"500"}}, nil)
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 503, resp.StatusCode)
	var b struct {
		Error apiError `json:"error"`
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "all_targets_failed", b.Error.Type)
	require.Len(t, b.Error.Attempts, 2)
}

func TestSearchBadRequest400(t *testing.T) {
	e := newToolsEnv(t, map[string][]string{"s1": {"400"}}, nil)
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 400, resp.StatusCode)
	require.Equal(t, "bad_request", errType(t, resp))
}

func TestSearchCostCap402(t *testing.T) {
	e := newToolsEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 0.0000001 })
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 402, resp.StatusCode)
	require.Equal(t, "cost_cap_exceeded", errType(t, resp))

	e = newToolsEnv(t, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 0.0000001 })
	resp = postJSON(t, e.env, "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 402, resp.StatusCode)
	require.Equal(t, "daily_budget_exceeded", errType(t, resp))
}

func TestSearchCostCommittedToUsage(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 200, resp.StatusCode)
	f := decode(t, resp)["frapto"].(map[string]any)
	spent, err := e.st.SpentToday(context.Background(), time.Now().UTC(), "s1", "")
	require.NoError(t, err)
	require.InDelta(t, f["cost_usd"], spent, 1e-12)
	require.Positive(t, spent)
}

func TestSearchLimits(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	for _, body := range []string{
		`{"query":"` + strings.Repeat("a", 2049) + `"}`,
		`{"query":"q","recency_days":3651}`,
	} {
		resp := postJSON(t, e.env, "/frapto/v1/search", body)
		require.Equal(t, 400, resp.StatusCode, body[:20])
	}
	for _, body := range []string{`{"query":"` + strings.Repeat("a", 2048) + `"}`, `{"query":"q","recency_days":3650}`} {
		require.Equal(t, 200, postJSON(t, e.env, "/frapto/v1/search", body).StatusCode)
	}
}

func TestSearchCostRefusedRecordsAttempts(t *testing.T) {
	e := newToolsEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 0.0000001 })
	resp := postJSON(t, e.env, "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 402, resp.StatusCode)
	recs := e.records(t)
	require.Len(t, recs, 1)
	require.Len(t, recs[0].Attempts, 2)
}
