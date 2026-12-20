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
	require.Equal(t, []Problem{{Path: "routes[0].targets[1].max_daily_usd", Message: ChatDailyCapWarning, Severity: SeverityWarning}}, got,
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
		{Path: "providers[0].headers.X-Auth-Token", Message: HeaderLiteralWarning, Severity: SeverityWarning},
		{Path: "providers[0].headers.X-Org-Key", Message: HeaderLiteralWarning, Severity: SeverityWarning},
		{Path: "providers[0].headers.X-Session-Cookie", Message: HeaderLiteralWarning, Severity: SeverityWarning},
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
	require.Len(t, got, 2)
	require.Equal(t, "server.allowed_hosts[0]", got[0].Path)
	require.Equal(t, SeverityWarning, got[0].Severity, "a non-loopback host is a warning")
	require.Equal(t, "server.allowed_hosts", got[1].Path)
	require.Equal(t, SeverityInfo, got[1].Severity)
	require.False(t, strings.HasPrefix(got[1].Message, "info"), got[1].Message)
	for _, p := range got {
		require.NotContains(t, p.Message, "relay.lan")
	}
}

func TestLintAllowedHostsWarnsOnlyForNonLoopbackOrWildcard(t *testing.T) {
	c := diskDoc()
	c.Server.AllowedHosts = []string{"localhost", "127.0.0.1:4141", "[::1]", "app.localhost", "*", "*.example.com", "relay.lan:4141", "10.0.0.5"}
	var warned []string
	for _, p := range Lint(c) {
		if p.Severity == SeverityWarning {
			warned = append(warned, p.Path)
		}
	}
	require.Equal(t, []string{"server.allowed_hosts[4]", "server.allowed_hosts[5]", "server.allowed_hosts[6]", "server.allowed_hosts[7]"}, warned)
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
		require.NotContains(t, err.Error(), n)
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

func TestLintAliasAutoNeedsADefaultChatRoute(t *testing.T) {
	c := diskDoc()
	c.Aliases = map[string]string{"auto": "frapto/auto"}
	require.Empty(t, Lint(c), "frapto/auto resolves while defaults.chat names a route")
	c.Defaults.Chat = ""
	got := Lint(c)
	require.Equal(t, []string{"aliases.auto"}, problemPaths(got))
}

func TestLintSeverities(t *testing.T) {
	c := diskDoc()
	c.Server.AllowedHosts = []string{"relay.lan"}
	c.Server.Listen = "0.0.0.0:4141"
	c.Routes[0].Targets[0].MaxDailyUSD = 1
	got := Lint(c)
	require.Len(t, got, 4)
	bySeverity := map[string]int{}
	for _, p := range got {
		bySeverity[p.Severity]++
	}
	require.Equal(t, map[string]int{SeverityWarning: 3, SeverityInfo: 1}, bySeverity)
}

func TestLintHeaderNameHeuristic(t *testing.T) {
	c := diskDoc()
	c.Providers[0].Headers = map[string]string{
		"X-Author": "alice", "X-Monkey": "x", "X-Keyboard": "us", "X-Authority": "z", // words that merely contain the letters
		"X-Password": "p1", "X-Credentials": "c1", "X-Signature": "s1", "X-Org-Key": "k1", "api_key": "k2", "X-Bearer": "b1", "X-Sid": "1", "Passwd": "p2",
	}
	got := Lint(c)
	require.Equal(t, []string{
		"providers[0].headers.Passwd", "providers[0].headers.X-Bearer",
		"providers[0].headers.X-Credentials", "providers[0].headers.X-Org-Key", "providers[0].headers.X-Password", "providers[0].headers.X-Sid",
		"providers[0].headers.X-Signature", "providers[0].headers.api_key",
	}, problemPaths(got))
}

func TestLintHeaderValueShape(t *testing.T) {
	c := diskDoc()
	c.Providers[0].Headers = map[string]string{
		"X-Title": "Bearer abcdefghijklmnop", "X-Other": "basic dXNlcjpwYXNz", "X-Plain": "sk-" + strings.Repeat("a", 20),
		"X-Gh": "ghp_" + strings.Repeat("A", 20), "X-Google": "AIza" + strings.Repeat("b", 20), "X-Slack": "xoxb-" + strings.Repeat("1", 20),
		"X-Fine": "2023-06-01", "X-Short": "sk-abc", "X-Ref": "env:SK_" + strings.Repeat("A", 20), "X-Words": "basically fine",
	}
	got := Lint(c)
	require.Equal(t, []string{
		"providers[0].headers.X-Gh", "providers[0].headers.X-Google", "providers[0].headers.X-Other",
		"providers[0].headers.X-Plain", "providers[0].headers.X-Slack", "providers[0].headers.X-Title",
	}, problemPaths(got))
	for _, p := range got {
		require.NotContains(t, p.Message, "abcdefgh")
	}
}

func TestLintBaseURLCredentials(t *testing.T) {
	c := diskDoc()
	c.Providers[0].BaseURL = "https://user:hunter2-xyz@api.example.com/v1"
	c.Providers[1].BaseURL = "https://api.example.com/v1?api_key=hunter2-xyz&x=1"
	got := Lint(c)
	require.Equal(t, []string{"providers[0].base_url", "providers[1].base_url"}, problemPaths(got))
	for _, p := range got {
		require.NotContains(t, p.Message, "hunter2")
		require.NotContains(t, p.Message, "example.com")
		require.Equal(t, SeverityWarning, p.Severity)
	}
	// Ordinary query parameters and plain URLs are fine.
	c.Providers[0].BaseURL = "https://api.example.com/v1?version=2&format=json"
	c.Providers[1].BaseURL = "https://api.example.com"
	require.Empty(t, Lint(c))
	// A user name alone is still userinfo.
	c.Providers[0].BaseURL = "https://alice@api.example.com"
	require.Len(t, Lint(c), 1)
}

func TestSecretShapedNameIsExported(t *testing.T) {
	require.True(t, SecretShapedName("sk-abcdefghijklmnopqrstuvwxyz0123"))
	require.True(t, SecretShapedName("ghp_ABCDEFGHIJKLMNOPQRSTUV123456"))
	require.False(t, SecretShapedName("groq"))
	require.False(t, SecretShapedName("my-key_1.v2"))
}
