// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// resolveLog replaces the router's resolver with one that records every
// environment variable asked for. A disabled key must never be resolved, let
// alone sent upstream.
type resolveLog struct {
	mu   sync.Mutex
	seen map[string]int
}

func recordResolves(r *Router) *resolveLog {
	l := &resolveLog{seen: map[string]int{}}
	r.res = &secrets.Resolver{Env: func(name string) string {
		l.mu.Lock()
		l.seen[name]++
		l.mu.Unlock()
		return "value-of-" + name
	}}
	return l
}

func (l *resolveLog) count(name string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.seen[name]
}

func rateLimited() *chat.UpstreamError {
	return &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429}
}

// Every key of a is cooling, so a is placed last and tried "forced". The
// disabled key must still be left out of that forced round.
func TestDisabledKeyNeverUsedEvenWhenForced(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ok"}, "b": {"500"}, "c": {"500"}},
		map[string][]string{"a": {"env:A1", "env:A2"}, "b": {"env:B1"}, "c": {"env:C1"}}, nil)
	log := recordResolves(e.r)
	e.tr.ReportFailure("a/env:A1", rateLimited())
	e.tr.ReportFailure("a/env:A2", rateLimited())
	e.tr.SetDisabled("env:A1", true) // first in rotation order: the forced round would try it first

	// Simulate agrees: the forced target lists only the enabled key.
	sim, err := e.r.Simulate(e.cfg, "")
	require.NoError(t, err)
	require.Equal(t, []PlannedAttempt{
		{Target: "b/m", KeyName: "B1"}, {Target: "c/m", KeyName: "C1"},
		{Target: "a/m", KeyName: "A2", Reason: ReasonNoAvailableKey},
	}, sim)

	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "a/m", res.Target)
	require.Equal(t, []string{"b/m", "c/m", "a/m"}, targets(res.Attempts), "a is forced to the end")
	require.Equal(t, "A2", res.Attempts[2].KeyName)
	require.Zero(t, log.count("A1"), "the disabled key is never even resolved")
	require.Equal(t, 1, log.count("A2"))
}

// If the only usable key fails and the rest are disabled, the loop ends
// without ever calling the disabled keys, forced or not.
func TestDisabledKeyNotRetriedAfterEnabledKeyFails(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"429"}, "b": {"500"}, "c": {"500"}},
		map[string][]string{"a": {"env:A1", "env:A2", "env:A3"}}, nil)
	log := recordResolves(e.r)
	e.tr.SetDisabled("env:A1", true)
	e.tr.SetDisabled("env:A3", true)
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.True(t, errors.As(err, &af))
	require.Zero(t, log.count("A1"))
	require.Zero(t, log.count("A3"))
	require.Equal(t, 1, log.count("A2"))
	require.Equal(t, 1, e.fake.Calls("a"))
}

func TestAllKeysDisabledRecordsKeyDisabledAttempt(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ok"}, "b": {"500"}, "c": {"ok"}},
		map[string][]string{"a": {"env:A1", "env:A2"}, "b": {"env:B1"}, "c": {"env:C1"}}, nil)
	log := recordResolves(e.r)
	e.tr.SetDisabledAll([]string{"env:A1", "env:A2", "env:C1"})

	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.True(t, errors.As(err, &af))
	// b is the only usable target, then the all-disabled targets are walked
	// without a single upstream call.
	require.Equal(t, []string{"b/m", "a/m", "c/m"}, targets(af.Attempts))
	require.Equal(t, []chat.ErrClass{chat.ClassServer, ClassKeyDisabled, ClassKeyDisabled}, classes(af.Attempts))
	require.NotNil(t, af.Last, "Last is always set")
	require.Equal(t, chat.ClassServer, af.Last.Class, "a skipped target does not hide the real upstream error")
	require.Equal(t, 0, e.fake.Calls("a"))
	require.Equal(t, 0, e.fake.Calls("c"))
	require.Equal(t, 1, e.fake.Calls("b"))
	require.Zero(t, log.count("A1")+log.count("A2")+log.count("C1"))
	require.NotContains(t, af.Last.Message, "env:")

	// They are not reported to the tracker or the breaker.
	require.Equal(t, health.BreakerClosed, e.br.State("a/m"))
	require.Empty(t, e.br.Snapshot()["a/m"])
	require.Empty(t, e.tr.Detail("a/env:A1").LastClass)
	require.Empty(t, e.tr.Detail("c/env:C1").LastClass)
}

func TestAllKeysDisabledEverywhereStillReturnsAllFailed(t *testing.T) {
	e := newEnv(t, nil, map[string][]string{"a": {"env:K"}, "b": {"env:K"}, "c": {"env:K"}}, nil)
	e.tr.SetDisabled("env:K", true)
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.True(t, errors.As(err, &af))
	require.Len(t, af.Attempts, 3)
	require.NotNil(t, af.Last)
	require.Equal(t, ClassKeyDisabled, af.Last.Class, "nothing else happened, so this is the last word")
	require.Equal(t, 0, e.fake.Calls("a")+e.fake.Calls("b")+e.fake.Calls("c"))
}

func TestKeylessProviderUnaffected(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ok"}}, nil, nil)
	e.tr.SetDisabledAll([]string{"env:ANY", "keychain:x"})
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "a/m", res.Target)
	require.Equal(t, []chat.ErrClass{""}, classes(res.Attempts))
	sim, err := e.r.Simulate(e.cfg, "")
	require.NoError(t, err)
	require.Equal(t, PlannedAttempt{Target: "a/m"}, sim[0])
}

func TestDisabledKeyAppliesAcrossProviders(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"ok"}, "b": {"ok"}},
		map[string][]string{"a": {"env:SHARED"}, "b": {"env:SHARED", "env:B2"}}, nil)
	log := recordResolves(e.r)
	e.tr.SetDisabled("env:SHARED", true)

	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	// c has no keys at all and is a normal ready target; a (all keys disabled)
	// goes last. b is usable with its second key.
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, "B2", res.Attempts[len(res.Attempts)-1].KeyName)
	require.Zero(t, log.count("SHARED"))
	require.Equal(t, 0, e.fake.Calls("a"))
}

func TestSimulateShowsDisabled(t *testing.T) {
	e := newEnv(t, nil, map[string][]string{"a": {"env:A1"}, "b": {"env:B1", "env:B2"}}, nil)
	e.tr.SetDisabled("env:A1", true)
	e.tr.SetDisabled("env:B1", true)
	sim, err := e.r.Simulate(e.cfg, "")
	require.NoError(t, err)
	require.Equal(t, []PlannedAttempt{
		{Target: "b/m", KeyName: "B2"},
		{Target: "c/m"},
		{Target: "a/m", KeyName: "", Reason: ReasonKeysDisabled},
	}, sim)
	require.Equal(t, "all_keys_disabled", ReasonKeysDisabled)
	require.Equal(t, chat.ErrClass("key_disabled"), ClassKeyDisabled)
}

func TestSimulateChangesNoState(t *testing.T) {
	e := newEnv(t, nil, map[string][]string{"a": {"env:A1"}}, nil)
	e.tr.SetDisabled("env:A1", true)
	_, err := e.r.Simulate(e.cfg, "")
	require.NoError(t, err)
	require.Equal(t, 0, e.fake.Calls("a"))
	require.Empty(t, e.tr.Detail("a/env:A1").LastClass)
}

// Tool routes share the plan and the loop: a disabled key is not used for
// search either, and a provider with every key disabled is skipped.
func TestDisabledKeyNeverUsedForTools(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) {
		for i := range c.Providers {
			switch c.Providers[i].ID {
			case "s1":
				c.Providers[i].Keys = []string{"env:S1A"}
			case "s2":
				c.Providers[i].Keys = []string{"env:S2A", "env:S2B"}
			}
		}
	})
	log := recordResolves(e.r)
	e.r.tr.SetDisabledAll([]string{"env:S1A", "env:S2A"})

	res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Equal(t, "s2", res.Target)
	require.Equal(t, "S2B", res.Key.KeyName)
	require.Zero(t, log.count("S1A")+log.count("S2A"))
	require.Zero(t, e.search.Calls("s1"))
	res.Reservation.Release()
	callsBefore := e.search.Calls("s1") + e.search.Calls("s2")

	e.r.tr.SetDisabledAll([]string{"env:S1A", "env:S2A", "env:S2B"})
	_, err = e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	var af *AllFailedError
	require.True(t, errors.As(err, &af))
	require.Equal(t, callsBefore, e.search.Calls("s1")+e.search.Calls("s2"), "no new upstream call")
	require.Equal(t, ClassKeyDisabled, af.Last.Class)
}

func TestEstimateVideoSkipsAllKeysDisabledTargets(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	e.r.tr.SetDisabled("env:K1", true)
	e.r.tr.SetDisabled("env:K2", true)
	_, err := e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 1}, 0)
	var af *AllFailedError
	require.True(t, errors.As(err, &af))
	require.Equal(t, []chat.ErrClass{ClassKeyDisabled, ClassKeyDisabled}, classes(af.Attempts))
	require.Equal(t, 0, e.video.Submits("v1")+e.video.Submits("v2"))
}

// A real upstream error stays the last one when later targets are skipped:
// the HTTP status mapping and a job's err_class depend on it.
func TestSkippedTargetsDoNotOverwriteRealLastError(t *testing.T) {
	e := newEnv(t, map[string][]string{"b": {"content_filter"}}, map[string][]string{"a": {"env:A1"}}, func(c *config.Config) {
		c.Policy.OnContentFilter = "fallback"
		c.Routes[0].Targets = []config.Target{{Model: "a/m"}, {Model: "b/m"}}
	})
	e.tr.SetDisabled("env:A1", true) // a goes last, after b
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.True(t, errors.As(err, &af))
	require.Equal(t, []chat.ErrClass{chat.ClassContentFilter, ClassKeyDisabled}, classes(af.Attempts))
	require.Equal(t, chat.ClassContentFilter, af.Last.Class)
}

func TestUnresolvableKeyDoesNotOverwriteRealLastError(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"500"}}, map[string][]string{"b": {"env:GONE"}}, func(c *config.Config) {
		c.Routes[0].Targets = []config.Target{{Model: "a/m"}, {Model: "b/m"}}
	})
	e.r.res = &secrets.Resolver{Env: func(n string) string {
		if n == "GONE" {
			return ""
		}
		return "v"
	}}
	_, err := e.r.Do(context.Background(), req(""))
	var af *AllFailedError
	require.True(t, errors.As(err, &af))
	require.Equal(t, []chat.ErrClass{chat.ClassServer, ClassKeyUnavailable}, classes(af.Attempts))
	require.Equal(t, chat.ClassServer, af.Last.Class)
}

// A key disabled while a request is in flight is not used by that request's
// remaining attempts: the state is checked again right before the key is used.
func TestKeyDisabledDuringRequestIsNotUsedNext(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"429", "ok"}},
		map[string][]string{"a": {"env:K1", "env:K2"}}, nil)
	var mu sync.Mutex
	seen := map[string]int{}
	e.r.res = &secrets.Resolver{Env: func(n string) string {
		mu.Lock()
		seen[n]++
		mu.Unlock()
		if n == "K1" { // the operator disables K2 while the first attempt is under way
			e.tr.SetDisabled("env:K2", true)
		}
		return "v"
	}}
	res, err := e.r.Do(context.Background(), req(""))
	require.NoError(t, err)
	require.Equal(t, "b/m", res.Target)
	require.Equal(t, []string{"a/m", "a/m", "b/m"}, targets(res.Attempts))
	require.Equal(t, []chat.ErrClass{chat.ClassRateLimited, ClassKeyDisabled, ""}, classes(res.Attempts))
	require.Equal(t, "K2", res.Attempts[1].KeyName)
	require.Zero(t, seen["K2"], "the key disabled mid-request is never resolved")
	require.Equal(t, 1, e.fake.Calls("a"))
}

// Plan order: ready targets, then cooling ("forced") ones, then all-disabled ones.
func TestPlanOrderCoolingBeforeAllDisabled(t *testing.T) {
	e := newEnv(t, nil, map[string][]string{"a": {"env:A1"}, "b": {"env:B1"}}, nil)
	e.tr.SetDisabled("env:A1", true)
	e.tr.ReportFailure("b/env:B1", rateLimited())
	sim, err := e.r.Simulate(e.cfg, "")
	require.NoError(t, err)
	require.Equal(t, []PlannedAttempt{
		{Target: "c/m"},
		{Target: "b/m", KeyName: "B1", Reason: ReasonNoAvailableKey},
		{Target: "a/m", Reason: ReasonKeysDisabled},
	}, sim)
}

// A cost-excluded target plus an all-disabled one is a cost refusal for both
// the submit and the estimate: the disabled target says nothing about cost.
func TestCostRefusalIgnoresAllDisabledTargets(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) {
		for i := range c.Providers {
			switch c.Providers[i].ID {
			case "v1":
				c.Providers[i].Keys = []string{"env:V1A"}
			case "v2":
				c.Providers[i].Keys = []string{"env:V2A"}
			}
		}
	})
	e.r.tr.SetDisabled("env:V1A", true)
	const tinyCap = 0.0001
	_, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, tinyCap)
	var cr *CostRefusedError
	require.True(t, errors.As(err, &cr), "submit: %v", err)
	_, err = e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, tinyCap)
	var cr2 *CostRefusedError
	require.True(t, errors.As(err, &cr2), "estimate: %v", err)
	require.Equal(t, cr.Reason, cr2.Reason)
	require.NotEqual(t, cost.Reason(ClassKeyDisabled), cr.Reason)
	require.Equal(t, 0, e.video.Submits("v1")+e.video.Submits("v2"))
}
