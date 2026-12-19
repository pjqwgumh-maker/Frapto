// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
)

const monTOML = `version = 1

[[providers]]
id = "a"
type = "fake"
keys = ["env:KA1", "file:/home/me/secret-dir/keyfile"]

[[providers]]
id = "b"
type = "fake"
keys = ["env:KB"]

[[routes]]
name = "fast"
targets = [{ model = "a/m" }, { model = "b/m" }]
`

type monClock struct{ t time.Time }

func (c *monClock) now() time.Time { return c.t }

type monEnv struct {
	cfg *config.Store
	tr  *health.Tracker
	br  *health.Breaker
	hub *events.Hub
	m   *HealthMonitor
	sub *events.Subscription
	clk *monClock
}

func monPolicy() config.Policy {
	return config.Policy{
		Cooldown429Base: config.Duration{Duration: 30 * time.Second},
		CooldownMax:     config.Duration{Duration: 10 * time.Minute},
		BreakerFailures: 2,
		BreakerWindow:   config.Duration{Duration: time.Minute},
		BreakerOpen:     config.Duration{Duration: 20 * time.Second},
	}
}

func newMonEnv(t *testing.T, toml string) *monEnv {
	t.Helper()
	c, err := config.Parse([]byte(toml))
	require.NoError(t, err)
	clk := &monClock{t: time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)}
	e := &monEnv{cfg: config.NewStore(c), clk: clk, hub: events.NewHub(events.Options{})}
	e.tr = health.NewTracker(monPolicy(), clk.now)
	e.br = health.NewBreaker(monPolicy(), clk.now)
	e.m = NewHealthMonitor(e.cfg, e.tr, e.br, e.hub, time.Hour)
	e.sub, err = e.hub.Subscribe()
	require.NoError(t, err)
	t.Cleanup(e.hub.Close)
	return e
}

type monEvent struct {
	Type events.Type
	Data map[string]any
	Raw  string
}

// drain returns the events published so far.
func (e *monEnv) drain() []monEvent {
	var out []monEvent
	for {
		select {
		case ev := <-e.sub.C:
			var d map[string]any
			_ = json.Unmarshal(ev.Data, &d)
			out = append(out, monEvent{ev.Type, d, string(ev.Data)})
		default:
			return out
		}
	}
}

func (e *monEnv) wait(t *testing.T) monEvent {
	t.Helper()
	select {
	case ev := <-e.sub.C:
		var d map[string]any
		require.NoError(t, json.Unmarshal(ev.Data, &d))
		return monEvent{ev.Type, d, string(ev.Data)}
	case <-time.After(3 * time.Second):
		t.Fatal("no event")
	}
	return monEvent{}
}

func rateLimited() *chat.UpstreamError {
	return &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429}
}

const kA1 = health.KeyID("a/env:KA1")

func TestMonitorFirstTickNoEvents(t *testing.T) {
	e := newMonEnv(t, monTOML)
	e.tr.ReportFailure(kA1, rateLimited())
	e.tr.SetDisabled("env:KB", true)
	e.br.Report("a/m", chat.ClassServer, false)
	e.br.Report("a/m", chat.ClassServer, false)
	e.m.Tick()
	require.Empty(t, e.drain())
	e.m.Tick()
	require.Empty(t, e.drain(), "no change, no event")
}

func TestKeyStateChangedOnCooldownStartAndExpiry(t *testing.T) {
	e := newMonEnv(t, monTOML)
	e.m.Tick()
	e.tr.ReportFailure(kA1, rateLimited())
	e.m.Tick()
	evs := e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, events.KeyStateChanged, evs[0].Type)
	d := evs[0].Data
	require.Equal(t, keyID("env:KA1"), d["key_id"])
	require.Equal(t, "a", d["provider_id"])
	require.Equal(t, "KA1", d["name"])
	require.Equal(t, "ok", d["from"])
	require.Equal(t, "cooling", d["to"])
	require.Equal(t, "rate_limited", d["last_error_class"])
	require.Equal(t, e.clk.t.Add(30*time.Second).Format(time.RFC3339Nano), d["until"])

	e.clk.t = e.clk.t.Add(10 * time.Second)
	e.m.Tick()
	require.Empty(t, e.drain(), "still cooling")
	e.clk.t = e.clk.t.Add(25 * time.Second)
	e.m.Tick()
	evs = e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, "cooling", evs[0].Data["from"])
	require.Equal(t, "ok", evs[0].Data["to"])
	require.NotContains(t, evs[0].Data, "until")
}

func TestKeyStateChangedOnInvalid(t *testing.T) {
	e := newMonEnv(t, monTOML)
	e.m.Tick()
	e.tr.ReportFailure(health.KeyID("b/env:KB"), &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	e.m.Tick()
	evs := e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, "b", evs[0].Data["provider_id"])
	require.Equal(t, "invalid", evs[0].Data["to"])
	require.Equal(t, "auth", evs[0].Data["last_error_class"])
}

func TestKeyStateChangedOnDisableEnableViaPoke(t *testing.T) {
	e := newMonEnv(t, monTOML)
	e.m.Tick()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { e.m.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	e.tr.SetDisabled("env:KA1", true)
	e.m.Poke()
	ev := e.wait(t)
	require.Equal(t, "KA1", ev.Data["name"])
	require.Equal(t, "ok", ev.Data["from"])
	require.Equal(t, "disabled", ev.Data["to"])

	e.tr.SetDisabled("env:KA1", false)
	e.m.Poke()
	e.m.Poke() // coalesced, never blocks
	ev = e.wait(t)
	require.Equal(t, "disabled", ev.Data["from"])
	require.Equal(t, "ok", ev.Data["to"])
}

func TestPokeNeverBlocks(t *testing.T) {
	e := newMonEnv(t, monTOML) // Run is not started
	done := make(chan struct{})
	go func() {
		for i := 0; i < 10000; i++ {
			e.m.Poke()
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Poke blocked")
	}
	var nilMon *HealthMonitor
	nilMon.Poke() // a missing monitor is fine
}

func TestBreakerChangedOpenHalfOpenClosed(t *testing.T) {
	e := newMonEnv(t, monTOML)
	e.m.Tick()
	e.br.Report("a/m", chat.ClassServer, false)
	e.m.Tick()
	require.Empty(t, e.drain(), "one failure does not open the circuit")
	e.br.Report("a/m", chat.ClassServer, false)
	e.m.Tick()
	evs := e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, events.BreakerChanged, evs[0].Type)
	require.Equal(t, "a/m", evs[0].Data["target"])
	require.Equal(t, "closed", evs[0].Data["from"])
	require.Equal(t, "open", evs[0].Data["to"])
	require.Equal(t, e.clk.t.Add(20*time.Second).Format(time.RFC3339Nano), evs[0].Data["open_until"])

	e.clk.t = e.clk.t.Add(21 * time.Second)
	e.m.Tick()
	evs = e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, "open", evs[0].Data["from"])
	require.Equal(t, "half_open", evs[0].Data["to"])

	ok, probe := e.br.Allow("a/m")
	require.True(t, ok)
	require.True(t, probe)
	e.br.Report("a/m", "", true) // the probe succeeds
	e.m.Tick()
	evs = e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, "half_open", evs[0].Data["from"])
	require.Equal(t, "closed", evs[0].Data["to"])
	require.NotContains(t, evs[0].Data, "open_until")
}

func TestMonitorDropsRemovedKeys(t *testing.T) {
	e := newMonEnv(t, monTOML)
	e.m.Tick()
	e.tr.ReportFailure(health.KeyID("b/env:KB"), rateLimited())
	e.m.Tick()
	require.Len(t, e.drain(), 1)

	// Provider b is removed: nothing is reported for it, its state is forgotten.
	c, err := config.Parse([]byte(`version = 1
[[providers]]
id = "a"
type = "fake"
keys = ["env:KA1"]
`))
	require.NoError(t, err)
	e.cfg.Swap(c)
	e.m.Tick()
	require.Empty(t, e.drain())
	e.m.mu.Lock()
	nk, nt := len(e.m.keys), len(e.m.targets)
	e.m.mu.Unlock()
	require.Equal(t, 1, nk)
	require.Zero(t, nt)

	// Back again (still cooling in the tracker): a key first seen after the
	// baseline starts from ok, so the state it is found in is announced.
	c2, err := config.Parse([]byte(monTOML))
	require.NoError(t, err)
	e.cfg.Swap(c2)
	e.m.Tick()
	evs := e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, "ok", evs[0].Data["from"])
	require.Equal(t, "cooling", evs[0].Data["to"])
	e.clk.t = e.clk.t.Add(time.Minute)
	e.m.Tick()
	evs = e.drain()
	require.Len(t, evs, 1)
	require.Equal(t, "cooling", evs[0].Data["from"])
}

func TestBreakerChangedForTargetsOutsideRoutes(t *testing.T) {
	e := newMonEnv(t, monTOML+`
[[providers]]
id = "s"
type = "fake"
category = "search"

[[routes]]
name = "srch"
category = "search"
targets = [{ provider = "s" }]
`)
	e.m.Tick()
	// A direct provider/model request, an alias target and a provider-only tool
	// target: none is a routes[].targets[].model, the circuit appears when it trips.
	for _, target := range []string{"b/direct-model", "s"} {
		e.br.Report(target, chat.ClassServer, false)
		e.br.Report(target, chat.ClassServer, false)
	}
	e.m.Tick()
	evs := e.drain()
	require.Len(t, evs, 2)
	got := map[string]string{}
	for _, ev := range evs {
		require.Equal(t, events.BreakerChanged, ev.Type)
		require.Equal(t, "closed", ev.Data["from"])
		got[ev.Data["target"].(string)] = ev.Data["to"].(string)
	}
	require.Equal(t, map[string]string{"b/direct-model": "open", "s": "open"}, got)
}

func TestMonitorProviderOnlyTargetIsMonitored(t *testing.T) {
	e := newMonEnv(t, monTOML+`
[[providers]]
id = "s"
type = "fake"
category = "search"

[[routes]]
name = "srch"
category = "search"
targets = [{ provider = "s" }]
`)
	e.m.Tick()
	e.m.mu.Lock()
	_, ok := e.m.targets["s"]
	_, empty := e.m.targets[""]
	e.m.mu.Unlock()
	require.True(t, ok)
	require.False(t, empty)
}

func TestMonitorEventsHaveNoRefsOrValues(t *testing.T) {
	e := newMonEnv(t, monTOML)
	e.m.Tick()
	file := health.KeyID("a/file:/home/me/secret-dir/keyfile")
	e.tr.ReportFailure(file, rateLimited())
	e.tr.ReportFailure(kA1, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401, Message: "bad key sk-live-LEAK"})
	e.tr.SetDisabled("env:KB", true)
	e.br.Report("b/m", chat.ClassServer, false)
	e.br.Report("b/m", chat.ClassServer, false)
	e.m.Tick()
	evs := e.drain()
	require.Len(t, evs, 4)
	var sawFile bool
	for _, ev := range evs {
		for _, bad := range []string{"env:", "file:", "secret-dir", "/home/me", "sk-live", "LEAK", "keychain:"} {
			require.NotContains(t, ev.Raw, bad)
		}
		if ev.Data["name"] == "keyfile" {
			sawFile = true
		}
	}
	require.True(t, sawFile, "a file ref is named by its base name only")
}

func TestMonitorRunStopsOnCancel(t *testing.T) {
	ignore := goleak.IgnoreCurrent()
	e := newMonEnv(t, monTOML)
	e.m.interval = 5 * time.Millisecond
	e.m.Tick() // the baseline
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { e.m.Run(ctx); close(done) }()
	e.tr.ReportFailure(kA1, rateLimited())
	ev := e.wait(t) // the periodic tick finds it
	require.Equal(t, "cooling", ev.Data["to"])
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not return")
	}
	e.hub.Close()
	require.NoError(t, goleak.Find(ignore))
}
