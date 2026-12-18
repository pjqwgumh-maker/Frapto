// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

func TestChatNonStreamAddsFraptoField(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"429"}, "b": {"ok"}}, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false), nil)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "b/m", resp.Header.Get("X-Frapto-Target"))
	require.Equal(t, "fast", resp.Header.Get("X-Frapto-Route"))
	require.Equal(t, "2", resp.Header.Get("X-Frapto-Attempts"))
	require.Equal(t, "a:rate_limited", resp.Header.Get("X-Frapto-Fallback-Reason"))
	require.True(t, strings.HasPrefix(resp.Header.Get("X-Frapto-Request-Id"), "req_"))
	var b struct {
		Object string
		Frapto struct {
			Route, Target string
			Attempts      int
		}
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "chat.completion", b.Object)
	require.Equal(t, "b/m", b.Frapto.Target)
	require.Equal(t, "fast", b.Frapto.Route)
	require.Equal(t, 2, b.Frapto.Attempts)
}

func TestChatNoFallbackHeaderOnFirstSuccess(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false), nil)
	require.Equal(t, 200, resp.StatusCode)
	require.Empty(t, resp.Header.Get("X-Frapto-Fallback-Reason"))
}

// events reads SSE data payloads until EOF.
func events(t *testing.T, r io.Reader) []string {
	t.Helper()
	var out []string
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		if d, ok := strings.CutPrefix(sc.Text(), "data: "); ok {
			out = append(out, d)
		}
	}
	return out
}

func TestChatStreamSSE(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", true), nil)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "text/event-stream", resp.Header.Get("Content-Type"))
	require.Equal(t, "a/m", resp.Header.Get("X-Frapto-Target"))
	ev := events(t, resp.Body)
	require.Len(t, ev, 4)
	for _, d := range ev[:3] {
		require.Contains(t, d, "chat.completion.chunk")
	}
	require.Equal(t, "[DONE]", ev[3])
}

func TestChatStreamMidStreamError(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"drop:1"}}, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", true), nil)
	require.Equal(t, 200, resp.StatusCode)
	ev := events(t, resp.Body)
	require.Len(t, ev, 2)
	require.Contains(t, ev[0], "chat.completion.chunk")
	var b struct {
		Error  struct{ Type string }
		Frapto struct{ Partial bool }
	}
	require.NoError(t, json.Unmarshal([]byte(ev[1]), &b))
	require.Equal(t, "upstream_stream_error", b.Error.Type)
	require.True(t, b.Frapto.Partial)
	f, _ := e.reg.For("fake")
	require.Equal(t, 0, f.(interface{ Calls(string) int }).Calls("b"))
}

func TestAllFailed503(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"500"}, "b": {"429"}}, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false), nil)
	require.Equal(t, 503, resp.StatusCode)
	var b struct {
		Error struct {
			Type     string
			Attempts []struct{ Target, Class string }
		}
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "all_targets_failed", b.Error.Type)
	require.Len(t, b.Error.Attempts, 2)
	require.Equal(t, "a/m", b.Error.Attempts[0].Target)
	require.Equal(t, "server", b.Error.Attempts[0].Class)
	require.Equal(t, "rate_limited", b.Error.Attempts[1].Class)
}

func TestAllFailedNoAttempts503(t *testing.T) {
	e := newEnv(t, nil, nil)
	// No adapter for either provider: the router makes no attempt at all.
	e.cfg.Providers[0].Type, e.cfg.Providers[1].Type = "none", "none"
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false), nil)
	require.Equal(t, 503, resp.StatusCode)
	require.Equal(t, "all_targets_failed", errType(t, resp))
}

func TestUnknownModel404(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:nope", false), nil)
	require.Equal(t, 404, resp.StatusCode)
	require.Equal(t, "model_not_found", errType(t, resp))
}

func TestBadRequestPassthrough400(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"400"}}, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false), nil)
	require.Equal(t, 400, resp.StatusCode)
	var b struct {
		Error struct{ Type, Message string }
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "fake bad request", b.Error.Message)
}

func TestStreamClientDisconnectCancelsUpstream(t *testing.T) {
	upstreamDone := make(chan struct{}, 1)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `data: {"object":"chat.completion.chunk","model":"x","choices":[]}`+"\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		upstreamDone <- struct{}{}
	}))

	c := &config.Config{Defaults: config.Defaults{Chat: "fast"},
		Providers: []config.Provider{{ID: "up", Type: "openai-compat", BaseURL: up.URL}},
		Routes:    []config.Route{{Name: "fast", Targets: []config.Target{{Model: "up/m"}}}}}
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
	reg := builtin.NewRegistry(c.Policy)
	store := config.NewStore(c)
	log := slog.New(slog.DiscardHandler)
	rt := router.New(store, reg, &secrets.Resolver{}, health.NewTracker(c.Policy, nil), log)
	srv := httptest.NewUnstartedServer(nil)
	srv.Config.Handler = New(Options{Token: testToken, Port: srv.Listener.Addr().(*net.TCPAddr).Port, Store: store, Router: rt, Log: log})
	srv.Start()

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "POST", srv.URL+"/v1/chat/completions", chatBody("route:fast", true))
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := srv.Client().Do(req)
	require.NoError(t, err)
	line, err := bufio.NewReader(resp.Body).ReadString('\n')
	require.NoError(t, err)
	require.Contains(t, line, "chat.completion.chunk")
	cancel()
	resp.Body.Close()

	select {
	case <-upstreamDone:
	case <-time.After(time.Second):
		t.Fatal("upstream request was not cancelled within 1s")
	}
	srv.Close()
	up.Close()
	a, _ := reg.For("openai-compat")
	a.(interface{ CloseIdleConnections() }).CloseIdleConnections()
	srv.Client().CloseIdleConnections()
	goleak.VerifyNone(t)
}
