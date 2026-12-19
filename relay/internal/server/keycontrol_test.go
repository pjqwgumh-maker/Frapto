// SPDX-License-Identifier: Apache-2.0
package server

import (
	"encoding/json"
	"log/slog"
	"net"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// A content-filter refusal followed (via fallback) by a target whose keys are
// all disabled is still the client's 400: skipping a target must not replace
// the real last error that the status mapping reads.
func TestContentFilterThenAllKeysDisabledStill400(t *testing.T) {
	c := &config.Config{Defaults: config.Defaults{Chat: "fast"}, Policy: config.Policy{OnContentFilter: "fallback"}}
	c.Providers = []config.Provider{
		{ID: "a", Type: "fake", Keys: []string{"env:KA"}, Fake: &config.FakeSpec{}},
		{ID: "b", Type: "fake", Fake: &config.FakeSpec{Script: []string{"content_filter"}}},
	}
	c.Routes = []config.Route{{Name: "fast", Targets: []config.Target{{Model: "a/m"}, {Model: "b/m"}}}}
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
	reg := builtin.NewRegistry(c.Policy)
	store := config.NewStore(c)
	tr := health.NewTracker(c.Policy, nil)
	tr.SetDisabled("env:KA", true)
	log := slog.New(slog.DiscardHandler)
	rt := router.New(store, reg, &secrets.Resolver{Env: func(string) string { return "v" }}, tr, log, nil)
	srv := httptest.NewUnstartedServer(nil)
	srv.Config.Handler = New(Options{Token: testToken, Port: srv.Listener.Addr().(*net.TCPAddr).Port, Store: store, Router: rt, Log: log})
	srv.Start()
	t.Cleanup(srv.Close)
	e := &env{srv: srv, reg: reg, cfg: c}

	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false), nil)
	require.Equal(t, 400, resp.StatusCode)
	var b struct {
		Error struct{ Type, Message string }
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "fake content filtered", b.Error.Message)
}
