// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const testToken = "frl_testtoken"

type env struct {
	srv *httptest.Server
	reg *chat.Registry
	cfg *config.Config
}

// newEnv serves route "fast" = a/m, b/m (fake providers with the given scripts).
func newEnv(t *testing.T, scripts map[string][]string, mut func(*config.Config)) *env {
	t.Helper()
	return newEnvRec(t, scripts, mut, nil)
}

func newEnvRec(t *testing.T, scripts map[string][]string, mut func(*config.Config), rec *store.Recorder, opts ...func(*Options)) *env {
	t.Helper()
	c := &config.Config{Defaults: config.Defaults{Chat: "fast"}}
	for _, id := range []string{"a", "b"} {
		c.Providers = append(c.Providers, config.Provider{ID: id, Type: "fake", Fake: &config.FakeSpec{Script: scripts[id]}})
	}
	c.Routes = []config.Route{{Name: "fast", Targets: []config.Target{{Model: "a/m"}, {Model: "b/m"}}}}
	if mut != nil {
		mut(c)
	}
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
	reg := builtin.NewRegistry(c.Policy)
	store := config.NewStore(c)
	log := slog.New(slog.DiscardHandler)
	rt := router.New(store, reg, &secrets.Resolver{Env: func(string) string { return "v" }}, health.NewTracker(c.Policy, nil), log, nil)
	srv := httptest.NewUnstartedServer(nil)
	port := srv.Listener.Addr().(*net.TCPAddr).Port
	o := Options{Token: testToken, Port: port, Store: store, Router: rt, Log: log, Recorder: rec}
	for _, f := range opts {
		f(&o)
	}
	srv.Config.Handler = New(o)
	srv.Start()
	t.Cleanup(srv.Close)
	return &env{srv: srv, reg: reg, cfg: c}
}

func (e *env) do(t *testing.T, method, path string, body io.Reader, hdr map[string]string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(method, e.srv.URL+path, body)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+testToken)
	for k, v := range hdr {
		if k == "Host" {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	resp, err := e.srv.Client().Do(req)
	require.NoError(t, err)
	t.Cleanup(func() { _ = resp.Body.Close() })
	return resp
}

func errType(t *testing.T, resp *http.Response) string {
	t.Helper()
	var b struct {
		Error struct{ Type string } `json:"error"`
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	return b.Error.Type
}

func TestRejectsBadHost(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "GET", "/v1/models", nil, map[string]string{"Host": "evil.com:4141"})
	require.Equal(t, 403, resp.StatusCode)
	require.Equal(t, "forbidden_host", errType(t, resp))
}

func TestAllowsConfiguredHost(t *testing.T) {
	e := newEnv(t, nil, func(c *config.Config) { c.Server.AllowedHosts = []string{"relay.local:9999"} })
	resp := e.do(t, "GET", "/v1/models", nil, map[string]string{"Host": "relay.local:9999"})
	require.Equal(t, 200, resp.StatusCode)
}

func TestRejectsForeignOrigin(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "GET", "/v1/models", nil, map[string]string{"Origin": "https://evil.com"})
	require.Equal(t, 403, resp.StatusCode)
	require.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
}

func TestAllowedOriginGetsCORS(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "GET", "/v1/models", nil, map[string]string{"Origin": "tauri://localhost"})
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "tauri://localhost", resp.Header.Get("Access-Control-Allow-Origin"))
}

func TestRequiresToken(t *testing.T) {
	e := newEnv(t, nil, nil)
	for _, auth := range []string{"", "Bearer wrong"} {
		req, _ := http.NewRequest("GET", e.srv.URL+"/v1/models", nil)
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		resp, err := e.srv.Client().Do(req)
		require.NoError(t, err)
		require.Equal(t, 401, resp.StatusCode)
		var b map[string]map[string]string
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
		_ = resp.Body.Close()
		require.Equal(t, map[string]string{"type": "unauthorized", "message": "missing or invalid token"}, b["error"])
	}
}

func TestHealthNoAuth(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp, err := e.srv.Client().Get(e.srv.URL + "/admin/v1/health")
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, 200, resp.StatusCode)
	var b map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Len(t, b, 2)
	require.Equal(t, "ok", b["status"])
	require.Contains(t, b, "version")
}

func TestModelsList(t *testing.T) {
	e := newEnv(t, nil, func(c *config.Config) { c.Providers[0].Fake.Models = []string{"extra"} })
	resp := e.do(t, "GET", "/v1/models", nil, nil)
	require.Equal(t, 200, resp.StatusCode)
	var b struct {
		Object string
		Data   []struct {
			ID, Object string
			OwnedBy    string `json:"owned_by"`
		}
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "list", b.Object)
	owners := map[string]string{}
	for _, m := range b.Data {
		require.Equal(t, "model", m.Object)
		_, dup := owners[m.ID]
		require.False(t, dup, m.ID)
		owners[m.ID] = m.OwnedBy
	}
	require.Equal(t, "frapto", owners["route:fast"])
	require.Equal(t, "a", owners["a/m"])
	require.Equal(t, "b", owners["b/m"])
	require.Equal(t, "a", owners["a/extra"])
}

func TestBodyTooLarge(t *testing.T) {
	e := newEnv(t, nil, nil)
	body := bytes.Repeat([]byte(" "), 33<<20)
	resp := e.do(t, "POST", "/v1/chat/completions", bytes.NewReader(body), nil)
	require.Equal(t, 413, resp.StatusCode)
}

func chatBody(model string, stream bool) io.Reader {
	b, _ := json.Marshal(map[string]any{"model": model, "stream": stream, "messages": []any{map[string]string{"role": "user", "content": "hi"}}})
	return strings.NewReader(string(b))
}

func TestBearerSchemeCaseInsensitive(t *testing.T) {
	e := newEnv(t, nil, nil)
	for _, scheme := range []string{"bearer", "BEARER", "Bearer"} {
		for _, path := range []string{"/v1/models", "/admin/v1/health?deep=true"} {
			resp := e.do(t, "GET", path, nil, map[string]string{"Authorization": scheme + " " + testToken})
			require.NotEqual(t, 401, resp.StatusCode, "%s %s", scheme, path)
		}
	}
}

func TestAllowedHostWithoutPortMatchesAnyPort(t *testing.T) {
	e := newEnv(t, nil, func(c *config.Config) { c.Server.AllowedHosts = []string{"relay.local"} })
	for _, h := range []string{"relay.local", "relay.local:9999", "RELAY.local:4141"} {
		resp := e.do(t, "GET", "/v1/models", nil, map[string]string{"Host": h})
		require.Equal(t, 200, resp.StatusCode, h)
	}
	resp := e.do(t, "GET", "/v1/models", nil, map[string]string{"Host": "other.local:9999"})
	require.Equal(t, 403, resp.StatusCode)
}
