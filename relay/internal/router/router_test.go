// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

type env struct {
	r    *Router
	fake *fake.Adapter
	tr   *health.Tracker
	br   *health.Breaker
	cfg  *config.Config
}

// newEnv builds route "main" = a/m, b/m, c/m with the given scripts.
func newEnv(t *testing.T, scripts map[string][]string, keys map[string][]string, mut func(*config.Config)) *env {
	t.Helper()
	c := &config.Config{Defaults: config.Defaults{Chat: "main"}}
	for _, id := range []string{"a", "b", "c"} {
		c.Providers = append(c.Providers, config.Provider{ID: id, Type: "fake", Keys: keys[id], Fake: &config.FakeSpec{Script: scripts[id]}})
	}
	c.Routes = []config.Route{{Name: "main", Targets: []config.Target{{Model: "a/m"}, {Model: "b/m"}, {Model: "c/m"}}}}
	if mut != nil {
		mut(c)
	}
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
	reg := builtin.NewRegistry(c.Policy)
	a, _ := reg.For("fake")
	tr := health.NewTracker(c.Policy, nil)
	br := health.NewBreaker(c.Policy, nil)
	res := &secrets.Resolver{Env: func(name string) string { return "value-of-" + name }}
	return &env{r: New(config.NewStore(c), reg, res, tr, slog.New(slog.DiscardHandler), br), fake: a.(*fake.Adapter), tr: tr, br: br, cfg: c}
}

func classes(r []Attempt) []chat.ErrClass {
	var out []chat.ErrClass
	for _, a := range r {
		out = append(out, a.Class)
	}
	return out
}

func targets(r []Attempt) []string {
	var out []string
	for _, a := range r {
		out = append(out, a.Target)
	}
	return out
}

func req(model string) ir.ChatRequest { return ir.ChatRequest{Model: model} }

func TestFallbackOn429(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"429"}, "b": {"ok"}}, nil, nil)
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, "main", res.Route)
	require.Equal(t, []chat.ErrClass{chat.ClassRateLimited, ""}, classes(res.Attempts))
	require.Contains(t, string(res.Response.Raw), "fake response from m")
}

func TestTriesNextKeyBeforeNextTarget(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"429", "ok"}}, map[string][]string{"a": {"env:K1", "env:K2"}}, nil)
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "a/m", res.Target)
	require.Len(t, res.Attempts, 2)
	require.NotEqual(t, res.Attempts[0].KeyName, res.Attempts[1].KeyName)
	require.Equal(t, 0, e.fake.Calls("b"))
}

func TestServerErrorSkipsRemainingKeys(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"500"}}, map[string][]string{"a": {"env:K1", "env:K2"}}, nil)
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, 1, e.fake.Calls("a"))
}

func TestBadRequestDoesNotFallback(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"400"}}, nil, nil)
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, chat.ClassBadRequest, af.Last.Class)
	require.Equal(t, 0, e.fake.Calls("b"))
}

func TestNonUpstreamErrorStoresFixedMessage(t *testing.T) {
	e := newEnv(t, nil, nil, nil)
	for i := range e.cfg.Providers { // config validation rejects bad entries, so inject after load
		e.cfg.Providers[i].Fake.Script = []string{"bogus"}
	}
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, chat.ClassServer, af.Last.Class)
	require.NotContains(t, af.Last.Message, "bogus")
	require.Equal(t, adapterErrorMessage, af.Last.Message)
}

func TestContextLengthFallsBack(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"400:context_length"}}, nil, nil)
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, []chat.ErrClass{chat.ClassContextLength, ""}, classes(res.Attempts))
}

func TestDirectModelNoFallback(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"500"}}, nil, nil)
	_, err := e.r.Do(context.Background(), req("a/m"))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, 0, e.fake.Calls("b"))
}

func TestBangFallback(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"500"}}, nil, nil)
	res, err := e.r.Do(context.Background(), req("a/m!fallback"))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, "", res.Route)
}

func TestCoolingTargetTriedLast(t *testing.T) {
	e := newEnv(t, nil, map[string][]string{"a": {"env:K1"}}, func(c *config.Config) {
		c.Routes[0].Targets = c.Routes[0].Targets[:2]
		c.Providers[1].Fake.Script = []string{"500"}
	})
	e.tr.ReportFailure(health.KeyID("a/env:K1"), &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429})
	require.False(t, e.tr.Available("a/env:K1"))
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, []string{"b/m", "a/m"}, targets(res.Attempts))
	require.Equal(t, "a/m", res.Target)
}

func TestFallbackOnEmptyStream(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"drop:0"}}, nil, nil)
	r := req("")
	r.Stream = true
	res, err := e.r.Do(context.Background(), r)
	require.NoError(t, err)
	defer func() { require.NoError(t, res.Stream.Close()) }()
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, []chat.ErrClass{chat.ClassServer, ""}, classes(res.Attempts))
	n := 0
	for {
		_, err := res.Stream.Next(context.Background())
		if errors.Is(err, io.EOF) {
			break
		}
		require.NoError(t, err)
		n++
	}
	require.Equal(t, 3, n)
}

func TestTTFTFallback(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ttft:500ms"}}, nil, func(c *config.Config) {
		c.Policy.TTFTTimeout = config.Duration{Duration: 100 * time.Millisecond}
	})
	r := req("")
	r.Stream = true
	start := time.Now()
	res, err := e.r.Do(context.Background(), r)
	require.NoError(t, err)
	defer func() { require.NoError(t, res.Stream.Close()) }()
	require.Less(t, time.Since(start), 400*time.Millisecond)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, []chat.ErrClass{chat.ClassTimeout, ""}, classes(res.Attempts))
}

func TestAllFailedListsAttempts(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"500"}, "b": {"500"}, "c": {"500"}}, nil, nil)
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Len(t, af.Attempts, 3)
	require.Equal(t, chat.ClassServer, af.Last.Class)
}

func TestClientCancelStopsWithoutReporting(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ttft:5s"}}, map[string][]string{"a": {"env:K1"}}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(50*time.Millisecond, cancel)
	_, err := e.r.Do(ctx, req(""))
	require.ErrorIs(t, err, context.Canceled)
	require.True(t, e.tr.Available("a/env:K1"))
	require.Equal(t, 0, e.fake.Calls("b"))
}

func TestUnknownModel(t *testing.T) {
	e := newEnv(t, nil, nil, nil)
	_, err := e.r.Do(context.Background(), req("nope"))
	require.ErrorIs(t, err, ErrUnknownModel)
}

func openTarget(e *env, target string) {
	for i := 0; i < e.cfg.Policy.BreakerFailures; i++ {
		e.br.Report(target, chat.ClassServer, false)
	}
}

func TestRouterSkipsOpenTargetFirst(t *testing.T) {
	e := newEnv(t, nil, nil, nil)
	openTarget(e, "a/m")
	require.Equal(t, health.BreakerOpen, e.br.State("a/m"))
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, 0, e.fake.Calls("a"))
}

func TestRouterTriesOpenTargetsWhenAllOpen(t *testing.T) {
	e := newEnv(t, nil, nil, nil)
	for _, tg := range []string{"a/m", "b/m", "c/m"} {
		openTarget(e, tg)
	}
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "a/m", res.Target)
	require.Equal(t, health.BreakerClosed, e.br.State("a/m")) // success closes it
}

func TestRouterOpenTargetTriedLast(t *testing.T) {
	e := newEnv(t, map[string][]string{"b": {"500"}, "c": {"500"}}, nil, nil)
	openTarget(e, "a/m")
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, []string{"b/m", "c/m", "a/m"}, targets(res.Attempts))
}

func TestRouterReportsServerFailuresToBreaker(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"500"}}, nil, nil)
	for i := 0; i < e.cfg.Policy.BreakerFailures; i++ {
		_, err := e.r.Do(context.Background(), req(""))
		require.NoError(t, err)
	}
	require.Equal(t, health.BreakerOpen, e.br.State("a/m"))
	require.Equal(t, health.BreakerClosed, e.br.State("b/m"))
}

func TestRouterHalfOpenProbeReleasedOnClientCancel(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ttft:5s"}}, nil, nil)
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	e.r.br = health.NewBreaker(e.cfg.Policy, func() time.Time { return now })
	e.br = e.r.br
	openTarget(e, "a/m")
	now = now.Add(e.cfg.Policy.BreakerOpen.Duration + time.Second)
	require.Equal(t, health.BreakerHalfOpen, e.br.State("a/m"))

	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	_, err := e.r.Do(ctx, req("a/m")) // a is the half-open probe; the client cancels it
	require.ErrorIs(t, err, context.Canceled)

	// The probe slot was released, not leaked: the next request may probe.
	require.Equal(t, health.BreakerHalfOpen, e.br.State("a/m"))
	ok, probe := e.br.Allow("a/m")
	require.True(t, ok && probe)
}

func TestRouterHalfOpenSuccessCloses(t *testing.T) {
	e := newEnv(t, nil, nil, nil)
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	e.r.br = health.NewBreaker(e.cfg.Policy, func() time.Time { return now })
	e.br = e.r.br
	openTarget(e, "a/m")
	now = now.Add(e.cfg.Policy.BreakerOpen.Duration + time.Second)
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "a/m", res.Target)
	require.Equal(t, health.BreakerClosed, e.br.State("a/m"))
}

func TestRouterHalfOpenProbeInFlightDefersTarget(t *testing.T) {
	e := newEnv(t, nil, nil, nil)
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	e.r.br = health.NewBreaker(e.cfg.Policy, func() time.Time { return now })
	e.br = e.r.br
	openTarget(e, "a/m")
	now = now.Add(e.cfg.Policy.BreakerOpen.Duration + time.Second)
	_, _ = e.br.Allow("a/m") // someone else holds the probe
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, 0, e.fake.Calls("a"))
}

func TestContentFilterFailDefault(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"content_filter"}}, nil, nil)
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, chat.ClassContentFilter, af.Last.Class)
	require.Equal(t, 0, e.fake.Calls("b"))
	require.Equal(t, health.BreakerClosed, e.br.State("a/m"))
}

func TestContentFilterFallback(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"content_filter"}}, nil, func(c *config.Config) {
		c.Policy.OnContentFilter = "fallback"
	})
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, []chat.ErrClass{chat.ClassContentFilter, ""}, classes(res.Attempts))
}

func TestQuotaExhaustedNextKey(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"quota", "ok"}}, map[string][]string{"a": {"env:K1", "env:K2"}}, nil)
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "a/m", res.Target)
	require.Equal(t, []chat.ErrClass{chat.ClassQuotaExhausted, ""}, classes(res.Attempts))
	require.Equal(t, 0, e.fake.Calls("b"))
}

// halfOpenHeldByOther returns an env where "a/m" is half-open and the probe is
// held by someone else (not by the router under test).
func halfOpenHeldByOther(t *testing.T, scripts map[string][]string, keys map[string][]string) *env {
	t.Helper()
	e := newEnv(t, scripts, keys, nil)
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	e.r.br = health.NewBreaker(e.cfg.Policy, func() time.Time { return now })
	e.br = e.r.br
	openTarget(e, "a/m")
	now = now.Add(e.cfg.Policy.BreakerOpen.Duration + time.Second)
	ok, probe := e.br.Allow("a/m")
	require.True(t, ok && probe)
	return e
}

func requireProbeStillHeld(t *testing.T, e *env) {
	t.Helper()
	ok, probe := e.br.Allow("a/m")
	require.False(t, ok || probe, "a request that does not own the probe must not release it")
}

func TestForcedAttemptCancelDoesNotReleaseOthersProbe(t *testing.T) {
	e := halfOpenHeldByOther(t, map[string][]string{"a": {"ttft:5s"}}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(20*time.Millisecond, cancel)
	_, err := e.r.Do(ctx, req("a/m")) // forced: probe is held elsewhere
	require.ErrorIs(t, err, context.Canceled)
	requireProbeStillHeld(t, e)
}

func TestForcedAttemptRateLimitedDoesNotReleaseOthersProbe(t *testing.T) {
	e := halfOpenHeldByOther(t, map[string][]string{"a": {"429"}}, nil)
	_, err := e.r.Do(context.Background(), req("a/m"))
	require.Error(t, err)
	requireProbeStillHeld(t, e)
	require.Equal(t, 1, e.fake.Calls("a"))
}

func TestForcedAttemptUnresolvableKeysDoNotReleaseOthersProbe(t *testing.T) {
	e := halfOpenHeldByOther(t, nil, map[string][]string{"a": {"file:/nonexistent/frapto-key"}})
	_, err := e.r.Do(context.Background(), req("a/m"))
	require.Error(t, err)
	requireProbeStillHeld(t, e)
	require.Equal(t, 0, e.fake.Calls("a"))
}

func TestOwnerKeepsProbeThroughRateLimitThenReleases(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"429"}}, nil, nil)
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	e.r.br = health.NewBreaker(e.cfg.Policy, func() time.Time { return now })
	e.br = e.r.br
	openTarget(e, "a/m")
	now = now.Add(e.cfg.Policy.BreakerOpen.Duration + time.Second)
	res, err := e.r.Do(context.Background(), req("")) // a probes, 429, falls back to b
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	ok, probe := e.br.Allow("a/m") // owner released when done with a
	require.True(t, ok && probe)
}

func TestDeadlineExpiryDoesNotFailKey(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ttft:5s"}}, map[string][]string{"a": {"env:K1"}}, func(c *config.Config) {
		c.Policy.RequestDeadline = config.Duration{Duration: 50 * time.Millisecond}
	})
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, chat.ClassTimeout, af.Last.Class)
	require.True(t, e.tr.Available("a/env:K1"), "deadline expiry must not count against the key")
}

func TestUnresolvableKeyIsRecordedAsAttempt(t *testing.T) {
	e := newEnv(t, nil, map[string][]string{"a": {"file:/nonexistent/frapto-key"}}, nil)
	_, err := e.r.Do(context.Background(), req("a/m"))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, []chat.ErrClass{ClassKeyUnavailable}, classes(af.Attempts))
	require.Equal(t, "/nonexistent/frapto-key", af.Attempts[0].KeyName)
	require.NotNil(t, af.Last)
	require.Equal(t, ClassKeyUnavailable, af.Last.Class)
}

func TestMissingAdapterIsRecordedAsAttempt(t *testing.T) {
	e := newEnv(t, nil, nil, nil)
	e.cfg.Providers[0].Type = "none"
	_, err := e.r.Do(context.Background(), req("a/m"))
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, []chat.ErrClass{ClassNoAdapter}, classes(af.Attempts))
	require.Equal(t, ClassNoAdapter, af.Last.Class)
}

type headerCapture struct {
	chat.Adapter
	got map[string]string
}

func (h *headerCapture) Chat(ctx context.Context, t chat.Target, k secrets.Secret, r ir.ChatRequest) (*ir.ChatResponse, error) {
	h.got = t.Provider.Headers
	return h.Adapter.Chat(ctx, t, k, r)
}

func TestHeaderSecretRefsResolved(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ok"}}, nil, func(c *config.Config) {
		c.Providers[0].Headers = map[string]string{"X-Org": "env:ORG", "X-Plain": "hello"}
	})
	hc := &headerCapture{Adapter: e.fake}
	e.r.reg.Register("fake", hc)
	_, err := e.r.Do(context.Background(), req("a/m"))
	require.NoError(t, err)
	require.Equal(t, map[string]string{"X-Org": "value-of-ORG", "X-Plain": "hello"}, hc.got)
	require.Equal(t, "env:ORG", e.cfg.Providers[0].Headers["X-Org"], "config snapshot must stay unchanged")
}
