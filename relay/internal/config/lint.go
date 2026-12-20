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

// Severities of a Problem used as a warning. An error has none.
const (
	SeverityWarning = "warning"
	SeverityInfo    = "info"
)

var (
	// credentialish matches header (and query parameter) names that usually
	// carry a credential, as whole words: X-Api-Key, X-Auth-Token, api_key
	// match; X-Author, X-Monkey do not.
	credentialish = regexp.MustCompile(`(?i)(^|[-_])(key|apikey|token|secret|cookie|auth|authorization|password|passwd|credential|credentials|bearer|signature|sid)($|[-_])`)
	// credentialValue matches values shaped like a credential: an Authorization
	// scheme, or the prefixes of common API keys and tokens.
	credentialValue = regexp.MustCompile(`^(?i:bearer|basic)\s|^(sk|pk|rk|ghp|xox[a-z]|AIza)[-_A-Za-z0-9]{16,}`)
	// userinfoURL matches a URL with user[:password]@ before the host.
	userinfoURL = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9+.-]*://[^/?#]*@`)
)

// credentialLooking reports whether a header looks like it carries a credential,
// by its name or by the shape of its value.
func credentialLooking(name, value string) bool {
	return credentialHeaders[strings.ToLower(name)] || credentialish.MatchString(name) || credentialValue.MatchString(value)
}

// credentialBaseURL reports whether a base_url carries a credential: user:password@
// or a credential-looking query parameter.
func credentialBaseURL(u string) bool { return hasUserinfo(u) || credentialQuery(u) }

var headerToken = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

// validHeaderName reports whether s is an HTTP header field name (an RFC 7230 token).
func validHeaderName(s string) bool { return headerToken.MatchString(s) }

// longMixedToken reports whether s looks like a random token: at least 32
// characters of letters, digits, '_' and '-', with upper case, lower case and a
// digit all present.
func longMixedToken(s string) bool {
	if len(s) < 32 {
		return false
	}
	var upper, lower, digit bool
	for _, r := range s {
		switch {
		case r >= 'A' && r <= 'Z':
			upper = true
		case r >= 'a' && r <= 'z':
			lower = true
		case r >= '0' && r <= '9':
			digit = true
		case r == '_' || r == '-':
		default:
			return false
		}
	}
	return upper && lower && digit
}

// secretShaped reports whether a name or identifier (a header name, provider
// id, route name, alias or model) looks like a credential: it has the shape of
// an API key or an Authorization value, or one of its parts (split at anything
// but letters, digits, '_' and '-') is a long random token. Names are not
// secret places, so a new one that looks like a secret is refused.
func secretShaped(s string) bool {
	if credentialValue.MatchString(s) {
		return true
	}
	parts := strings.FieldsFunc(s, func(r rune) bool {
		return (r < 'A' || r > 'Z') && (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '_' && r != '-'
	})
	for _, p := range parts {
		if credentialValue.MatchString(p) || longMixedToken(p) {
			return true
		}
	}
	return false
}

// SecretShapedName reports whether a name or identifier looks like a credential
// (the rule new provider ids, route names and header names are held to). The
// key API holds the names of stored keys to it.
func SecretShapedName(s string) bool { return secretShaped(s) }

// hasUserinfo reports whether a URL carries user[:password]@ credentials.
func hasUserinfo(u string) bool { return userinfoURL.MatchString(u) }

// credentialQuery reports whether a URL has a query parameter whose name looks
// like a credential (api_key=..., token=...).
func credentialQuery(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	for name := range u.Query() {
		if credentialish.MatchString(name) {
			return true
		}
	}
	return false
}

// Lint returns the warnings for a config that is valid but worth a second look.
// Paths use the positions Validate uses. A message never repeats a value from
// the config.
func Lint(c *Config) []Problem {
	var out []Problem
	warn := func(path, msg string) {
		out = append(out, Problem{Path: path, Message: msg, Severity: SeverityWarning})
	}

	for _, cp := range ChatDailyCaps(c) {
		warn(fmt.Sprintf("routes[%d].targets[%d].max_daily_usd", cp.RouteIndex, cp.TargetIndex), ChatDailyCapWarning)
	}

	for i, p := range c.Providers {
		if hasUserinfo(p.BaseURL) {
			warn(fmt.Sprintf("providers[%d].base_url", i), "contains credentials (user:password@); put the secret in a header as a keychain:, env: or file: reference instead")
		} else if credentialQuery(p.BaseURL) {
			warn(fmt.Sprintf("providers[%d].base_url", i), "has a query parameter that looks like a credential; put the secret in a header as a keychain:, env: or file: reference instead")
		}
		names := make([]string, 0, len(p.Headers))
		for h := range p.Headers {
			names = append(names, h)
		}
		sort.Strings(names)
		for _, h := range names {
			// Validate already rejects a literal in the three credential headers.
			if credentialHeaders[strings.ToLower(h)] || validSecretRef(p.Headers[h]) || !credentialLooking(h, p.Headers[h]) {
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
	for i, h := range c.Server.AllowedHosts {
		host := h
		if hh, _, err := net.SplitHostPort(h); err == nil {
			host = hh
		}
		if strings.Contains(host, "*") || !loopbackHost(host) {
			warn(fmt.Sprintf("server.allowed_hosts[%d]", i), "accepts a Host name that is not this machine (or a wildcard), which weakens the protection against DNS rebinding; keep it only if a trusted proxy needs it")
		}
	}
	if len(c.Server.AllowedHosts) > 0 {
		out = append(out, Problem{Path: "server.allowed_hosts", Severity: SeverityInfo,
			Message: "extra Host header names are accepted besides localhost; keep the list as short as possible"})
	}

	aliases := make([]string, 0, len(c.Aliases))
	for a := range c.Aliases {
		aliases = append(aliases, a)
	}
	sort.Strings(aliases)
	for _, a := range aliases {
		if !aliasResolves(c, c.Aliases[a]) {
			warn("aliases."+a, "target does not resolve to a configured provider, route or default chat route, so this alias cannot be used")
		}
	}
	return out
}

// aliasResolves reports whether an alias target would resolve: frapto/auto, a
// "route:" name, a route name, or provider/model of a known provider.
func aliasResolves(c *Config, to string) bool {
	switch {
	case to == "frapto/auto":
		return c.Defaults.Chat != "" // the automatic model needs a default chat route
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
