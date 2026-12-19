// SPDX-License-Identifier: Apache-2.0

package config

import (
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strings"
)

// ChatDailyCapWarning is the one wording, shared with `frapto-relay doctor`,
// for a chat route target that sets max_daily_usd: only search, image and
// video requests are held to it.
const ChatDailyCapWarning = "max_daily_usd is not enforced for chat routes (only search, image and video); it has no effect here"

// HeaderLiteralWarning is the warning for a header that looks like it carries a
// credential but holds a literal value.
const HeaderLiteralWarning = "looks like a credential but holds a literal value; use a keychain:, env: or file: reference instead"

// ChatDailyCap names a chat route target that sets max_daily_usd.
type ChatDailyCap struct {
	Route       string
	RouteIndex  int
	TargetIndex int
	Target      string // the target's model, or its provider when it has no model
}

// ChatDailyCaps lists the chat route targets that set max_daily_usd. A route
// without a category is a chat route. It reads the config only.
func ChatDailyCaps(c *Config) []ChatDailyCap {
	var out []ChatDailyCap
	for ri, r := range c.Routes {
		if r.Category != "" && r.Category != "chat" {
			continue
		}
		for ti, t := range r.Targets {
			if t.MaxDailyUSD <= 0 {
				continue
			}
			name := t.Model
			if name == "" {
				name = t.Provider
			}
			out = append(out, ChatDailyCap{Route: r.Name, RouteIndex: ri, TargetIndex: ti, Target: name})
		}
	}
	return out
}

// credentialish matches header names that usually carry a credential.
var credentialish = regexp.MustCompile(`(?i)key|token|secret|cookie|auth`)

// Lint returns the warnings for a config that is valid but worth a second look.
// Paths use the positions Validate uses. A message never repeats a value from
// the config.
func Lint(c *Config) []Problem {
	var out []Problem
	warn := func(path, msg string) { out = append(out, Problem{Path: path, Message: msg}) }

	for _, cp := range ChatDailyCaps(c) {
		warn(fmt.Sprintf("routes[%d].targets[%d].max_daily_usd", cp.RouteIndex, cp.TargetIndex), ChatDailyCapWarning)
	}

	for i, p := range c.Providers {
		names := make([]string, 0, len(p.Headers))
		for h := range p.Headers {
			names = append(names, h)
		}
		sort.Strings(names)
		for _, h := range names {
			// Validate already rejects a literal in the three credential headers.
			if credentialHeaders[strings.ToLower(h)] || !credentialish.MatchString(h) || validSecretRef(p.Headers[h]) {
				continue
			}
			warn(fmt.Sprintf("providers[%d].headers.%s", i, h), HeaderLiteralWarning)
		}
	}

	if host, _, err := net.SplitHostPort(c.Server.Listen); err == nil && !loopbackHost(host) {
		warn("server.listen", "Relay listens on a non-loopback address, so other machines can reach the API (they still need a token); use 127.0.0.1 unless that is intended")
	}
	for i, o := range c.Server.AllowedOrigins {
		if u, err := url.Parse(o); err == nil && u.Hostname() != "" && !loopbackHost(u.Hostname()) {
			warn(fmt.Sprintf("server.allowed_origins[%d]", i), "allows a non-loopback browser origin to call the admin API (a token is still required); keep this for development only")
		}
	}
	if len(c.Server.AllowedHosts) > 0 {
		warn("server.allowed_hosts", "info: extra Host header names are accepted besides localhost; keep the list as short as possible")
	}

	aliases := make([]string, 0, len(c.Aliases))
	for a := range c.Aliases {
		aliases = append(aliases, a)
	}
	sort.Strings(aliases)
	for _, a := range aliases {
		if !aliasResolves(c, c.Aliases[a]) {
			warn("aliases."+a, "target names no configured provider or route, so this alias cannot be used")
		}
	}
	return out
}

// aliasResolves reports whether an alias target would resolve: frapto/auto, a
// "route:" name, a route name, or provider/model of a known provider.
func aliasResolves(c *Config, to string) bool {
	switch {
	case to == "frapto/auto":
		return true
	case strings.HasPrefix(to, "route:"):
		_, ok := c.Route(strings.TrimPrefix(to, "route:"))
		return ok
	}
	pid, m, ok := strings.Cut(to, "/")
	if !ok {
		_, found := c.Route(to)
		return found
	}
	if pid == "" || m == "" {
		return false
	}
	_, found := c.Provider(pid)
	return found
}

// loopbackHost reports whether h names this machine: localhost (and any
// *.localhost, which is how the Tauri webview names itself on Windows) or a
// loopback address.
func loopbackHost(h string) bool {
	h = strings.ToLower(strings.Trim(h, "[]"))
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	ip, err := netip.ParseAddr(h)
	return err == nil && ip.IsLoopback()
}
