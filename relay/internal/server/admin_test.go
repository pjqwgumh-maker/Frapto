// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const secretValue = "sk-super-secret-value"

type adminEnv struct {
	*env
	db  *store.Store
	tr  *health.Tracker
	br  *health.Breaker
	cfg *config.Config
}

// newAdminEnv serves route "fast" = a/m, b/m with keys env:KA1, env:KA2 on a
// and env:KB on b. Pass none=true to leave every admin dependency nil.
func newAdminEnv(t *testing.T, none bool) *adminEnv {
	t.Helper()
	c := &config.Config{Defaults: config.Defaults{Chat: "fast"}}
	c.Providers = []config.Provider{
		{ID: "a", Type: "fake", Keys: []string{"env:KA1", "env:KA2"}, Fake: &config.FakeSpec{Models: []string{"m", "m2"}}},
		{ID: "b", Type: "fake", Keys: []string{"env:KB"}, Fake: &config.FakeSpec{Models: []string{"m"}}},
	}
	c.Routes = []config.Route{{Name: "fast", Targets: []config.Target{{Model: "a/m"}, {Model: "b/m"}}}}
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
	reg := builtin.NewRegistry(c.Policy)
	cs := config.NewStore(c)
	log := slog.New(slog.DiscardHandler)
	res := &secrets.Resolver{Env: func(string) string { return secretValue }}
	tr := health.NewTracker(c.Policy, nil)
	br := health.NewBreaker(c.Policy, nil)
	rt := router.New(cs, reg, res, tr, log, br)
	db, err := store.Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })

	o := Options{Token: testToken, Store: cs, Router: rt, Log: log}
	if !none {
		o.DB, o.Tracker, o.Breaker = db, tr, br
		o.Syncer = catalog.NewSyncer(db, reg, res, catalog.Embedded(), log)
	}
	srv := httptest.NewUnstartedServer(nil)
	o.Port = srv.Listener.Addr().(*net.TCPAddr).Port
	srv.Config.Handler = New(o)
	srv.Start()
	t.Cleanup(srv.Close)
	return &adminEnv{env: &env{srv: srv, reg: reg, cfg: c}, db: db, tr: tr, br: br, cfg: c}
}

func decodeBody(t *testing.T, resp *http.Response, v any) string {
	t.Helper()
	b, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(b, v), string(b))
	return string(b)
}

func TestDeepHealthRequiresAuth(t *testing.T) {
	e := newAdminEnv(t, false)
	resp, err := http.Get(e.srv.URL + "/admin/v1/health?deep=true")
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)

	// The shallow form stays unauthenticated.
	resp2, err := http.Get(e.srv.URL + "/admin/v1/health")
	require.NoError(t, err)
	defer func() { _ = resp2.Body.Close() }()
	require.Equal(t, http.StatusOK, resp2.StatusCode)
}

func TestDeepHealthShowsBreakerAndKeys(t *testing.T) {
	e := newAdminEnv(t, false)
	for i := 0; i < e.cfg.Policy.BreakerFailures; i++ {
		e.br.Report("b/m", chat.ClassServer, false)
	}
	e.tr.ReportFailure("a/env:KA1", &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429})

	resp := e.do(t, http.MethodGet, "/admin/v1/health?deep=true", nil, nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var got struct {
		Status  string            `json:"status"`
		Version string            `json:"version"`
		Targets map[string]string `json:"targets"`
		Keys    map[string]struct {
			State string     `json:"state"`
			Until *time.Time `json:"until"`
		} `json:"keys"`
	}
	raw := decodeBody(t, resp, &got)
	require.Equal(t, "ok", got.Status)
	require.NotEmpty(t, got.Version)
	require.Equal(t, "open", got.Targets["b/m"])
	require.Equal(t, "closed", got.Targets["a/m"])
	require.Equal(t, "cooling", got.Keys["a/KA1"].State)
	require.NotNil(t, got.Keys["a/KA1"].Until)
	require.Equal(t, "ok", got.Keys["a/KA2"].State)
	require.Nil(t, got.Keys["a/KA2"].Until)
	require.Equal(t, "ok", got.Keys["b/KB"].State)
	require.NotContains(t, raw, secretValue)
	require.NotContains(t, raw, "env:")
}

func seedRequests(t *testing.T, e *adminEnv) {
	t.Helper()
	rec := store.NewRecorder(e.db, slog.New(slog.DiscardHandler))
	now := time.Now().UTC()
	rec.Record(store.RequestRecord{ID: "req_old", ReceivedAt: now.Add(-48 * time.Hour), Route: "fast", Target: "a/m", Status: 200,
		PromptTokens: 3, CompletionTokens: 4,
		Attempts: []store.AttemptRecord{{Seq: 1, Target: "a/m", KeyName: "KA1", Duration: time.Millisecond}}})
	rec.Record(store.RequestRecord{ID: "req_err", ReceivedAt: now.Add(-time.Minute), Route: "fast", Status: 503, Class: "all_targets_failed",
		Attempts: []store.AttemptRecord{{Seq: 1, Target: "a/m", KeyName: "KA1", Class: "server"}}})
	rec.Record(store.RequestRecord{ID: "req_new", ReceivedAt: now, Route: "other", Target: "b/m", Status: 200, PromptTokens: 10, CompletionTokens: 5})
	require.NoError(t, rec.Close())
}

type logsResp struct {
	Requests []struct {
		ID       string `json:"id"`
		Route    string `json:"route"`
		Status   int    `json:"status"`
		Attempts []struct {
			Target  string `json:"target"`
			KeyName string `json:"key_name"`
			Class   string `json:"class"`
		} `json:"attempts"`
	} `json:"requests"`
}

func TestLogsList(t *testing.T) {
	e := newAdminEnv(t, false)
	seedRequests(t, e)
	get := func(q string) logsResp {
		resp := e.do(t, http.MethodGet, "/admin/v1/logs"+q, nil, nil)
		defer func() { _ = resp.Body.Close() }()
		require.Equal(t, http.StatusOK, resp.StatusCode)
		var l logsResp
		decodeBody(t, resp, &l)
		return l
	}
	all := get("")
	require.Len(t, all.Requests, 3)
	require.Equal(t, "req_new", all.Requests[0].ID)

	require.Len(t, get("?since=1h").Requests, 2)
	require.Len(t, get("?route=other").Requests, 1)
	errs := get("?errors=true")
	require.Len(t, errs.Requests, 1)
	require.Equal(t, "server", errs.Requests[0].Attempts[0].Class)
	require.Len(t, get("?limit=1").Requests, 1)
	require.Len(t, get("?limit=5000").Requests, 3) // capped at 1000, not an error

	for _, bad := range []string{"?limit=x", "?since=yesterday", "?errors=maybe"} {
		resp := e.do(t, http.MethodGet, "/admin/v1/logs"+bad, nil, nil)
		_ = resp.Body.Close()
		require.Equal(t, http.StatusBadRequest, resp.StatusCode, bad)
	}
}

func TestLogsByID(t *testing.T) {
	e := newAdminEnv(t, false)
	seedRequests(t, e)
	resp := e.do(t, http.MethodGet, "/admin/v1/logs/req_old", nil, nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var got struct {
		ID       string `json:"id"`
		Target   string `json:"target"`
		Attempts []struct {
			KeyName string `json:"key_name"`
		} `json:"attempts"`
	}
	decodeBody(t, resp, &got)
	require.Equal(t, "req_old", got.ID)
	require.Equal(t, "a/m", got.Target)
	require.Equal(t, "KA1", got.Attempts[0].KeyName)

	nf := e.do(t, http.MethodGet, "/admin/v1/logs/nope", nil, nil)
	_ = nf.Body.Close()
	require.Equal(t, http.StatusNotFound, nf.StatusCode)
}

func TestUsage(t *testing.T) {
	e := newAdminEnv(t, false)
	seedRequests(t, e)
	resp := e.do(t, http.MethodGet, "/admin/v1/usage?since=7d", nil, nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var got struct {
		Usage []struct {
			Day              string `json:"day"`
			Provider         string `json:"provider"`
			Model            string `json:"model"`
			PromptTokens     int    `json:"prompt_tokens"`
			CompletionTokens int    `json:"completion_tokens"`
		} `json:"usage"`
	}
	decodeBody(t, resp, &got)
	total := 0
	for _, u := range got.Usage {
		total += u.PromptTokens
	}
	require.Equal(t, 13, total)

	// since=0d keeps only the current UTC day, which excludes the 48h-old request.
	resp2 := e.do(t, http.MethodGet, "/admin/v1/usage?since=0d", nil, nil)
	defer func() { _ = resp2.Body.Close() }()
	got.Usage = nil
	decodeBody(t, resp2, &got)
	total = 0
	for _, u := range got.Usage {
		total += u.PromptTokens
	}
	require.Equal(t, 10, total)
}

func TestUsageFlagsToolSpend(t *testing.T) {
	e := newAdminEnv(t, false)
	require.NoError(t, e.db.AddToolUsage(context.Background(), time.Now().UTC(), "tavily", "tavily", 0.5))
	resp := e.do(t, http.MethodGet, "/admin/v1/usage?since=0d", nil, nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var got struct {
		Usage []struct {
			Provider string  `json:"provider"`
			CostUSD  float64 `json:"cost_usd"`
			Tool     bool    `json:"tool"`
		} `json:"usage"`
	}
	decodeBody(t, resp, &got)
	require.Len(t, got.Usage, 1)
	require.Equal(t, "tavily", got.Usage[0].Provider)
	require.True(t, got.Usage[0].Tool)
	require.InDelta(t, 0.5, got.Usage[0].CostUSD, 1e-9)
}

func TestModelsSync(t *testing.T) {
	e := newAdminEnv(t, false)
	type modelsResp struct {
		Models []struct {
			Provider string `json:"provider"`
			Model    string `json:"model"`
		} `json:"models"`
	}
	resp := e.do(t, http.MethodGet, "/admin/v1/models", nil, nil)
	var before modelsResp
	decodeBody(t, resp, &before)
	_ = resp.Body.Close()
	require.Empty(t, before.Models)

	resp = e.do(t, http.MethodPost, "/admin/v1/models:sync", nil, nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var after modelsResp
	decodeBody(t, resp, &after)
	_ = resp.Body.Close()
	require.Len(t, after.Models, 3)
	require.Equal(t, "a", after.Models[0].Provider)
	require.Equal(t, "m", after.Models[0].Model)

	resp = e.do(t, http.MethodGet, "/admin/v1/models", nil, nil)
	var listed modelsResp
	decodeBody(t, resp, &listed)
	_ = resp.Body.Close()
	require.Len(t, listed.Models, 3)
}

func TestSimulateOrder(t *testing.T) {
	e := newAdminEnv(t, false)
	// Every key of a/m is cooling, so a/m goes last.
	for _, k := range []string{"a/env:KA1", "a/env:KA2"} {
		e.tr.ReportFailure(health.KeyID(k), &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429})
	}
	resp := e.do(t, http.MethodPost, "/admin/v1/routes/fast:simulate", nil, nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var got struct {
		Attempts []struct {
			Target  string `json:"target"`
			KeyName string `json:"key_name"`
			Reason  string `json:"reason"`
		} `json:"attempts"`
	}
	raw := decodeBody(t, resp, &got)
	require.NotContains(t, raw, secretValue)
	require.Len(t, got.Attempts, 3)
	require.Equal(t, "b/m", got.Attempts[0].Target)
	require.Equal(t, "KB", got.Attempts[0].KeyName)
	require.Empty(t, got.Attempts[0].Reason)
	for _, a := range got.Attempts[1:] {
		require.Equal(t, "a/m", a.Target)
		require.Equal(t, "no_available_key", a.Reason)
	}

	nf := e.do(t, http.MethodPost, "/admin/v1/routes/nope:simulate", nil, nil)
	_ = nf.Body.Close()
	require.Equal(t, http.StatusNotFound, nf.StatusCode)
}

func TestSimulateOpenCircuitReason(t *testing.T) {
	e := newAdminEnv(t, false)
	for i := 0; i < e.cfg.Policy.BreakerFailures; i++ {
		e.br.Report("a/m", chat.ClassServer, false)
	}
	resp := e.do(t, http.MethodPost, "/admin/v1/routes/fast:simulate", nil, nil)
	defer func() { _ = resp.Body.Close() }()
	var got struct {
		Attempts []struct {
			Target string `json:"target"`
			Reason string `json:"reason"`
		} `json:"attempts"`
	}
	decodeBody(t, resp, &got)
	require.Equal(t, "b/m", got.Attempts[0].Target)
	require.Equal(t, "a/m", got.Attempts[len(got.Attempts)-1].Target)
	require.Equal(t, "circuit_open", got.Attempts[len(got.Attempts)-1].Reason)
}

func TestAdminNotAvailable(t *testing.T) {
	e := newAdminEnv(t, true)
	for _, c := range []struct{ method, path string }{
		{http.MethodGet, "/admin/v1/health?deep=true"},
		{http.MethodGet, "/admin/v1/logs"},
		{http.MethodGet, "/admin/v1/logs/x"},
		{http.MethodGet, "/admin/v1/usage"},
		{http.MethodGet, "/admin/v1/models"},
		{http.MethodPost, "/admin/v1/models:sync"},
	} {
		resp := e.do(t, c.method, c.path, nil, nil)
		var body struct {
			Error apiError `json:"error"`
		}
		decodeBody(t, resp, &body)
		_ = resp.Body.Close()
		require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, c.path)
		require.Equal(t, "not_available", body.Error.Type, c.path)
	}
	// Simulate needs only the router.
	resp := e.do(t, http.MethodPost, "/admin/v1/routes/fast:simulate", strings.NewReader(""), nil)
	_ = resp.Body.Close()
	require.Equal(t, http.StatusOK, resp.StatusCode)
}

func TestParseSinceBoundsDays(t *testing.T) {
	_, err := parseSince("3650d", time.Time{})
	require.NoError(t, err)
	_, err = parseSince("3651d", time.Time{})
	require.ErrorContains(t, err, "at most 3650d")
	_, err = parseSince("999999999999d", time.Time{})
	require.Error(t, err)

	e := newAdminEnv(t, false)
	resp := e.do(t, http.MethodGet, "/admin/v1/usage?since=100000d", nil, nil)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)
}

func TestSyncErrorMessage(t *testing.T) {
	require.Equal(t, "model sync was interrupted", syncErrorMessage(context.Canceled))
	require.Equal(t, "model sync was interrupted", syncErrorMessage(fmt.Errorf("x: %w", context.DeadlineExceeded)))
	require.Equal(t, "model sync failed", syncErrorMessage(errFlightPanicked))
}
