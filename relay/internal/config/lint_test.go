// SPDX-License-Identifier: Apache-2.0

package config

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLintCleanConfigHasNoWarnings(t *testing.T) {
	c := diskDoc()
	c.ApplyDefaults()
	require.Empty(t, Lint(c))
}

func TestLintChatMaxDailyUSD(t *testing.T) {
	c := diskDoc()
	c.Routes[0].Targets[1].MaxDailyUSD = 2.5
	c.Routes = append(c.Routes, Route{Name: "img", Category: "image", Targets: []Target{{Provider: "fake1", MaxDailyUSD: 1}}})
	c.Providers = append(c.Providers, Provider{ID: "bfl", Type: "bfl", Category: "image"})
	c.Routes[1].Targets[0].Provider = "bfl"
	got := Lint(c)
	require.Equal(t, []Problem{{Path: "routes[0].targets[1].max_daily_usd", Message: ChatDailyCapWarning}}, got,
		"image targets may set it; only chat ones warn")
	// A route without a category is chat (defaults are not applied yet).
	c.Routes[0].Category = ""
	require.Len(t, Lint(c), 1)
	// The wording is shared with `frapto-relay doctor`.
	require.Contains(t, ChatDailyCapWarning, "max_daily_usd is not enforced for chat routes")
	caps := ChatDailyCaps(c)
	require.Equal(t, []ChatDailyCap{{Route: "fast", RouteIndex: 0, TargetIndex: 1, Target: "fake1/m"}}, caps)
}

func TestLintSecretishHeaderLiteral(t *testing.T) {
	c := diskDoc()
	c.Providers[0].Headers = map[string]string{
		"X-Auth-Token":      "hunter2-xyz",
		"X-Session-Cookie":  "hunter2-xyz",
		"X-Client-Secret":   "env:OK",        // a reference is fine
		"Anthropic-Version": "2023-06-01",    // not credential-like
		"X-Api-Key":         "keychain:fine", // reference
		"X-Org-Key":         "hunter2-xyz",
		"Authorization":     "hunter2-xyz", // an error for Validate, not a warning here
	}
	got := Lint(c)
	require.Equal(t, []Problem{
		{Path: "providers[0].headers.X-Auth-Token", Message: HeaderLiteralWarning},
		{Path: "providers[0].headers.X-Org-Key", Message: HeaderLiteralWarning},
		{Path: "providers[0].headers.X-Session-Cookie", Message: HeaderLiteralWarning},
	}, got)
	for _, p := range got {
		require.NotContains(t, p.Message, "hunter2-xyz")
	}
}

func TestLintNonLoopbackListen(t *testing.T) {
	cases := map[string]bool{
		"127.0.0.1:4141": false, "[::1]:4141": false, "localhost:4141": false,
		"0.0.0.0:4141": true, ":4141": true, "192.168.1.5:4141": true, "[::]:4141": true, "example.com:4141": true,
	}
	for listen, warn := range cases {
		c := diskDoc()
		c.Server.Listen = listen
		got := Lint(c)
		if !warn {
			require.Empty(t, got, listen)
			continue
		}
		require.Len(t, got, 1, listen)
		require.Equal(t, "server.listen", got[0].Path)
		require.NotContains(t, got[0].Message, listen)
	}
	// Unparsable and unset values are Validate's business, not Lint's.
	c := diskDoc()
	c.Server.Listen = "nonsense"
	require.Empty(t, Lint(c))
	c.Server.Listen = ""
	require.Empty(t, Lint(c))
}

func TestLintNonLoopbackOrigins(t *testing.T) {
	c := diskDoc()
	c.Server.AllowedOrigins = []string{"http://localhost:1420", "tauri://localhost", "http://tauri.localhost", "http://127.0.0.1:5173",
		"https://evil.example", "http://192.168.0.10:3000"}
	got := Lint(c)
	require.Equal(t, []string{"server.allowed_origins[4]", "server.allowed_origins[5]"}, problemPaths(got))
}

func TestLintAllowedHostsInfo(t *testing.T) {
	c := diskDoc()
	c.Server.AllowedHosts = []string{"relay.lan"}
	got := Lint(c)
	require.Len(t, got, 1)
	require.Equal(t, "server.allowed_hosts", got[0].Path)
	require.True(t, strings.HasPrefix(got[0].Message, "info: "), got[0].Message)
	require.NotContains(t, got[0].Message, "relay.lan")
}

func TestLintAliasWithoutProvider(t *testing.T) {
	c := diskDoc()
	c.Aliases = map[string]string{
		"ok-model": "groq/llama", "ok-route": "fast", "ok-route2": "route:fast", "auto": "frapto/auto",
		"bad-provider": "ghost/llama", "bad-route": "nowhere", "bad-route2": "route:nowhere", "bad-model": "ghost/",
	}
	got := Lint(c)
	require.Equal(t, []string{"aliases.bad-model", "aliases.bad-provider", "aliases.bad-route", "aliases.bad-route2"}, problemPaths(got))
	for _, p := range got {
		require.NotContains(t, p.Message, "ghost")
	}
}

func TestValidateStrictNames(t *testing.T) {
	ok := []string{"a", "groq", "Open-Router_1.5", "0abc", strings.Repeat("a", 64)}
	bad := []string{"-a", ".a", "_a", "a b", "a/b", "a:b", "a\tb", "é", strings.Repeat("a", 65), "a\n", "a,b", "a\"b"}
	for _, n := range ok {
		c := diskDoc()
		c.Providers[0].ID = n
		c.Routes[0].Name = n
		require.NoError(t, ValidateStrict(c), n)
	}
	for _, n := range bad {
		c := diskDoc()
		c.Providers[0].ID = n
		err := ValidateStrict(c)
		require.Error(t, err, "provider %q", n)
		require.NotContains(t, err.Error(), n+"x")
		c = diskDoc()
		c.Routes[0].Name = n
		require.Error(t, ValidateStrict(c), "route %q", n)
	}
	// Both are reported, with positions, never with the offending text.
	c := &Config{Providers: []Provider{{ID: "ok", Type: "fake", Category: "chat"}, {ID: "sk-PLAINTEXT secret", Type: "fake", Category: "chat"}},
		Routes: []Route{{Name: "a b", Category: "chat", Targets: []Target{{Model: "ok/m"}}}}}
	err := ValidateStrict(c)
	require.Error(t, err)
	require.NotContains(t, err.Error(), "PLAINTEXT")
	require.ElementsMatch(t, []string{"providers[1].id", "routes[0].name"}, problemPaths(SplitErrors(err)))
	// The lenient loader still accepts what ValidateStrict refuses.
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
}
