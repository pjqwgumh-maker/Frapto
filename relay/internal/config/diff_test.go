// SPDX-License-Identifier: Apache-2.0

package config

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDiffNoChangeEmpty(t *testing.T) {
	require.Empty(t, Diff(diskDoc(), diskDoc()))
	require.Empty(t, Diff(&Config{}, &Config{}))
	// nil and empty collections are the same document.
	a, b := diskDoc(), diskDoc()
	a.Aliases, b.Aliases = nil, map[string]string{}
	a.Providers[0].Headers, b.Providers[0].Headers = nil, map[string]string{}
	a.Server.AllowedHosts, b.Server.AllowedHosts = nil, []string{}
	require.Empty(t, Diff(a, b))
	require.Empty(t, Diff(nil, nil))
}

func TestDiffChangesUseIdentityPaths(t *testing.T) {
	a, b := diskDoc(), diskDoc()
	b.Providers[0].BaseURL = "https://other.example"
	b.Providers[0].Keys = append(b.Providers[0].Keys, "env:SECOND")
	b.Routes[0].Targets[1].Model = "fake1/other"
	b.Routes[0].Targets[0].MaxDailyUSD = 3
	b.Policy.TTFTTimeout = Duration{45e9}
	b.Defaults.Chat = ""
	b.Aliases = map[string]string{"gpt": "fast"}
	b.Server.AllowedOrigins = []string{"http://localhost:1420"}
	require.Equal(t, []Change{
		{Path: "aliases.gpt", Op: "add", After: "fast"},
		{Path: "defaults.chat", Op: "remove", Before: "fast"},
		{Path: "policy.ttft_timeout", Op: "add", After: "45s"},
		{Path: "providers[id=groq].base_url", Op: "replace", Before: "https://api.groq.com/openai", After: "https://other.example"},
		{Path: "providers[id=groq].keys[1]", Op: "add", After: "env:SECOND"},
		{Path: "routes[name=fast].targets[0].max_daily_usd", Op: "add", After: float64(3)},
		{Path: "routes[name=fast].targets[1].model", Op: "replace", Before: "fake1/m", After: "fake1/other"},
		{Path: "server.allowed_origins", Op: "add", After: []any{"http://localhost:1420"}},
	}, Diff(a, b))

	// Map entries and scalar settings inside existing sections.
	a2, b2 := diskDoc(), diskDoc()
	a2.Aliases = map[string]string{"a": "x", "b": "y", "c": "z"}
	b2.Aliases = map[string]string{"a": "x", "b": "changed", "d": "w"}
	a2.Policy.BreakerFailures, b2.Policy.BreakerFailures = 5, 9
	require.Equal(t, []Change{
		{Path: "aliases.b", Op: "replace", Before: "y", After: "changed"},
		{Path: "aliases.c", Op: "remove", Before: "z"},
		{Path: "aliases.d", Op: "add", After: "w"},
		{Path: "policy.breaker_failures", Op: "replace", Before: float64(5), After: float64(9)},
	}, Diff(a2, b2))
}

func TestDiffProviderAddedRemoved(t *testing.T) {
	a, b := diskDoc(), diskDoc()
	b.Providers = []Provider{a.Providers[0], {ID: "zed", Type: "fake", Category: "chat"}}
	got := Diff(a, b)
	require.Equal(t, []Change{
		{Path: "providers[id=fake1]", Op: "remove", Before: map[string]any{"id": "fake1", "type": "fake", "category": "chat", "keys": []any{"env:FAKE"}}},
		{Path: "providers[id=zed]", Op: "add", After: map[string]any{"id": "zed", "type": "fake", "category": "chat"}},
	}, got)

	// Routes are keyed by name.
	b2 := diskDoc()
	b2.Routes = append(b2.Routes, Route{Name: "slow", Category: "chat", Targets: []Target{{Model: "groq/x"}}})
	require.Equal(t, []Change{{Path: "routes[name=slow]", Op: "add", After: map[string]any{
		"name": "slow", "category": "chat", "targets": []any{map[string]any{"model": "groq/x"}}}}}, Diff(diskDoc(), b2))
	b3 := diskDoc()
	b3.Routes = nil
	require.Equal(t, "routes[name=fast]", Diff(diskDoc(), b3)[0].Path)
	require.Equal(t, "remove", Diff(diskDoc(), b3)[0].Op)
}

func TestDiffRouteTargetsReordered(t *testing.T) {
	a, b := diskDoc(), diskDoc()
	b.Routes[0].Targets = []Target{a.Routes[0].Targets[1], a.Routes[0].Targets[0]}
	require.Equal(t, []Change{{
		Path: "routes[name=fast].targets", Op: "reorder",
		Before: []any{map[string]any{"model": "groq/llama"}, map[string]any{"model": "fake1/m"}},
		After:  []any{map[string]any{"model": "fake1/m"}, map[string]any{"model": "groq/llama"}},
	}}, Diff(a, b))

	// A reorder together with an edit is reported as the edits, not a reorder.
	b.Routes[0].Targets[0].MaxDailyUSD = 1
	got := Diff(a, b)
	require.NotEmpty(t, got)
	for _, c := range got {
		require.NotEqual(t, "reorder", c.Op)
	}

	// Providers and keys reorder as well.
	b2 := diskDoc()
	b2.Providers[0], b2.Providers[1] = b2.Providers[1], b2.Providers[0]
	require.Equal(t, []Change{{Path: "providers", Op: "reorder",
		Before: []any{"groq", "fake1"}, After: []any{"fake1", "groq"}}}, Diff(diskDoc(), b2))
	a3, b3 := diskDoc(), diskDoc()
	a3.Providers[0].Keys = []string{"env:A", "env:B"}
	b3.Providers[0].Keys = []string{"env:B", "env:A"}
	require.Equal(t, []Change{{Path: "providers[id=groq].keys", Op: "reorder",
		Before: []any{"env:A", "env:B"}, After: []any{"env:B", "env:A"}}}, Diff(a3, b3))
}

func TestDiffTargetRemovedAndAdded(t *testing.T) {
	a, b := diskDoc(), diskDoc()
	b.Routes[0].Targets = a.Routes[0].Targets[:1]
	require.Equal(t, []Change{{Path: "routes[name=fast].targets[1]", Op: "remove", Before: map[string]any{"model": "fake1/m"}}}, Diff(a, b))
	require.Equal(t, []Change{{Path: "routes[name=fast].targets[1]", Op: "add", After: map[string]any{"model": "fake1/m"}}}, Diff(b, a))
}

func TestDiffDuplicateIDsFallBackToPositions(t *testing.T) {
	a, b := diskDoc(), diskDoc()
	a.Providers[1].ID = "groq" // duplicate ids make identity paths ambiguous
	b.Providers = append([]Provider(nil), a.Providers...)
	b.Providers[1].BaseURL = "https://x"
	require.Equal(t, []Change{{Path: "providers[1].base_url", Op: "add", After: "https://x"}}, Diff(a, b))
}

func TestDiffIsDeterministic(t *testing.T) {
	a, b := diskDoc(), diskDoc()
	a.Aliases = map[string]string{"a": "1", "b": "2", "c": "3", "d": "4"}
	b.Aliases = map[string]string{"a": "9", "b": "8", "c": "7", "e": "6"}
	first := Diff(a, b)
	for i := 0; i < 20; i++ {
		require.Equal(t, first, Diff(a, b))
	}
}
