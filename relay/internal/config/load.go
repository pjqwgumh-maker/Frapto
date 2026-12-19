// SPDX-License-Identifier: Apache-2.0

package config

import (
	"errors"
	"fmt"
	"math"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
)

const (
	currentVersion = 1
	defaultListen  = "127.0.0.1:4141"
)

// Parse decodes TOML, applies defaults and validates.
func Parse(data []byte) (*Config, error) {
	var c Config
	md, err := toml.Decode(string(data), &c)
	if err != nil {
		return nil, decodeError(err)
	}
	var errs []error
	for _, k := range md.Undecoded() {
		errs = append(errs, fmt.Errorf("unknown config key %s", k))
	}
	if len(errs) > 0 {
		return nil, errors.Join(errs...)
	}
	c.ApplyDefaults()
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return &c, nil
}

var (
	// quotedFragment matches the quoted fragments that the TOML parser copies
	// out of the document into its messages ("expected value but found \"sk\"").
	quotedFragment = regexp.MustCompile(`"(?:[^"\\]|\\.)*"|'[^']*'`)
	// numberRun matches numbers the parser repeats ("99999999999 is out of range").
	numberRun = regexp.MustCompile(`\b\d[\d_.]*\b`)
	// typeMismatch matches the plain errors BurntSushi/toml returns for a value
	// of the wrong type; they are not toml.ParseError values.
	typeMismatch = regexp.MustCompile(`^toml: line (\d+)(?: \(last key "([^"]*)"\))?: (.*)$`)
)

// decodeError turns a TOML decode failure into an error that never repeats
// document text: the parser quotes the offending token, which may be the start
// of a plaintext key, and echoes numbers. Only the line number, the last key
// name and the message with quoted fragments and numbers redacted remain.
func decodeError(err error) error {
	var line int
	var key, msg string
	var pe toml.ParseError
	if errors.As(err, &pe) {
		line, key, msg = pe.Position.Line, pe.LastKey, pe.Message
	} else if m := typeMismatch.FindStringSubmatch(err.Error()); m != nil {
		line, _ = strconv.Atoi(m[1])
		key, msg = m[2], m[3]
	} else {
		return errors.New("parse config: invalid TOML")
	}
	msg = numberRun.ReplaceAllString(quotedFragment.ReplaceAllString(msg, "…"), "…")
	if key == "" {
		return fmt.Errorf("parse config: line %d: %s", line, msg)
	}
	return fmt.Errorf("parse config: line %d (last key %q): %s", line, key, msg)
}

// Load reads and parses the file at path.
func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config: %w", err)
	}
	return Parse(data)
}

// ApplyDefaults fills in unset fields.
func (c *Config) ApplyDefaults() {
	if c.Version == 0 {
		c.Version = currentVersion
	}
	if c.Server.Listen == "" {
		c.Server.Listen = defaultListen
	}
	for i := range c.Providers {
		p := &c.Providers[i]
		if p.Category == "" {
			if cat, ok := CategoryOf(p.Type); ok && cat != "" {
				p.Category = cat
			} else {
				p.Category = "chat"
			}
		}
		// Tool types get their default base_url here so config is the single source; chat adapters predate this and keep their own.
		if p.BaseURL == "" {
			p.BaseURL = toolBaseURLs[p.Type]
		}
	}
	for i := range c.Routes {
		if c.Routes[i].Category == "" {
			c.Routes[i].Category = "chat"
		}
		if c.Routes[i].Strategy == "" {
			c.Routes[i].Strategy = "priority"
		}
	}
	def := func(d *Duration, v time.Duration) {
		if d.Duration == 0 {
			d.Duration = v
		}
	}
	def(&c.Policy.Cooldown429Base, 30*time.Second)
	def(&c.Policy.CooldownMax, 10*time.Minute)
	def(&c.Policy.TTFTTimeout, 30*time.Second)
	def(&c.Policy.StreamIdleTimeout, 60*time.Second)
	def(&c.Policy.ConnectTimeout, 10*time.Second)
	def(&c.Policy.RequestDeadline, 10*time.Minute)
	def(&c.Policy.BreakerWindow, 60*time.Second)
	def(&c.Policy.BreakerOpen, 60*time.Second)
	def(&c.Policy.ImageWait, 120*time.Second)
	def(&c.Policy.VideoPollMax, 30*time.Minute)
	if c.Policy.BreakerFailures == 0 {
		c.Policy.BreakerFailures = 5
	}
	if c.Policy.OnContentFilter == "" {
		c.Policy.OnContentFilter = "fail"
	}
}

// credentialHeaders must never hold a plaintext value in the config.
var credentialHeaders = map[string]bool{"authorization": true, "x-api-key": true, "x-goog-api-key": true}

// providerCategories maps each provider type to its fixed category. The fake
// type has none: its category field decides.
var providerCategories = map[string]string{
	"openai-compat": "chat", "anthropic": "chat", "gemini": "chat",
	"tavily": "search", "brave": "search", "serper": "search",
	"openai-image": "image", "bfl": "image", "stability": "image", "imagen": "image",
	"luma": "video", "veo": "video",
	"fake": "",
}

// toolBaseURLs is the default base_url of each tool provider type.
var toolBaseURLs = map[string]string{
	"tavily":       "https://api.tavily.com",
	"brave":        "https://api.search.brave.com",
	"serper":       "https://google.serper.dev",
	"openai-image": "https://api.openai.com",
	"bfl":          "https://api.bfl.ai",
	"stability":    "https://api.stability.ai",
	"imagen":       "https://generativelanguage.googleapis.com",
	"luma":         "https://api.lumalabs.ai",
	"veo":          "https://generativelanguage.googleapis.com",
}

// CategoryOf returns the fixed category of a provider type. For "fake" it
// returns ("", true): the provider's category field decides.
func CategoryOf(providerType string) (string, bool) {
	cat, ok := providerCategories[providerType]
	return cat, ok
}

var categories = map[string]bool{"chat": true, "search": true, "image": true, "video": true}

// Validate checks the config and returns every problem found, joined.
func (c *Config) Validate() error {
	var errs []error
	add := func(format string, a ...any) { errs = append(errs, fmt.Errorf(format, a...)) }

	if c.Version != currentVersion {
		add("unsupported config version %d", c.Version)
	}

	for i, o := range c.Server.AllowedOrigins {
		if !validOrigin(o) {
			add("server.allowed_origins[%d]: must be scheme://host[:port] with an http, https or tauri scheme, no path, query, credentials or wildcard", i)
		}
	}

	seenP := map[string]bool{}
	for i, p := range c.Providers {
		switch {
		case p.ID == "":
			add("providers[%d].id: required", i)
		case strings.Contains(p.ID, "/"):
			add("providers[%d].id: must not contain \"/\"", i)
		case seenP[p.ID]:
			add("providers[%d]: duplicate provider id %q", i, p.ID)
		}
		seenP[p.ID] = true
		switch p.Type {
		case "openai-compat":
			if p.BaseURL == "" {
				add("providers[%d].base_url is required for openai-compat", i)
			}
		default:
			if _, ok := CategoryOf(p.Type); !ok {
				add("providers[%d].type %q: not supported yet", i, p.Type)
			}
		}
		if want, ok := CategoryOf(p.Type); ok && want != "" && p.Category != want {
			add("providers[%d].category %q: type %q is a %s provider", i, p.Category, p.Type, want)
		}
		if !categories[p.Category] {
			add("providers[%d].category: unknown category %q", i, p.Category)
		}
		if p.Fake != nil {
			for j, e := range p.Fake.Script {
				if err := ValidateFakeScriptEntry(e); err != nil {
					add("providers[%d].fake.script[%d]: %v", i, j, err)
				}
			}
			for j, e := range p.Fake.PollScript {
				if _, _, err := ParseFakePollEntry(e); err != nil {
					add("providers[%d].fake.poll_script[%d]: %v", i, j, err)
				}
			}
		}
		names := make([]string, 0, len(p.Headers))
		for h := range p.Headers {
			names = append(names, h)
		}
		sort.Strings(names)
		for _, h := range names {
			v := p.Headers[h]
			if credentialHeaders[strings.ToLower(h)] && !validSecretRef(v) {
				add("providers[%d].headers.%s: must be a keychain:, env: or file: reference", i, h)
			}
		}
		for j, k := range p.Keys {
			if !validSecretRef(k) {
				add("providers[%d].keys[%d]: must be keychain:, env: or file: reference", i, j)
			}
		}
	}

	seenR := map[string]bool{}
	for i, r := range c.Routes {
		if r.Name == "" {
			add("routes[%d].name: required", i)
		} else if seenR[r.Name] {
			add("routes[%d]: duplicate route name %q", i, r.Name)
		}
		seenR[r.Name] = true
		if !categories[r.Category] {
			add("routes[%d].category: unknown category %q", i, r.Category)
		}
		if r.Strategy != "priority" {
			add("routes[%d].strategy %q: only \"priority\" is supported in 1a (others planned for 1b)", i, r.Strategy)
		}
		if len(r.Targets) == 0 {
			add("routes[%d].targets: at least one target required", i)
		}
		for j, t := range r.Targets {
			c.validateTarget(fmt.Sprintf("routes[%d].targets[%d]", i, j), r.Category, t, add)
		}
	}

	for _, d := range []struct{ name, route string }{
		{"chat", c.Defaults.Chat}, {"search", c.Defaults.Search},
		{"image", c.Defaults.Image}, {"video", c.Defaults.Video},
	} {
		name, route := d.name, d.route
		if route == "" {
			continue
		}
		if _, ok := c.Route(route); !ok {
			add("defaults.%s: unknown route %q", name, route)
		}
	}

	for _, p := range []struct {
		name string
		d    Duration
	}{
		{"cooldown_429_base", c.Policy.Cooldown429Base}, {"cooldown_max", c.Policy.CooldownMax},
		{"ttft_timeout", c.Policy.TTFTTimeout}, {"stream_idle_timeout", c.Policy.StreamIdleTimeout},
		{"connect_timeout", c.Policy.ConnectTimeout}, {"request_deadline", c.Policy.RequestDeadline},
		{"breaker_window", c.Policy.BreakerWindow}, {"breaker_open", c.Policy.BreakerOpen},
	} {
		if p.d.Duration <= 0 {
			add("policy.%s: must be positive", p.name)
		}
	}
	if c.Policy.ImageWait.Duration <= 0 {
		add("policy.image_wait: must be positive")
	}
	if c.Policy.VideoPollMax.Duration <= 0 {
		add("policy.video_poll_max: must be positive")
	}
	if !validCost(c.Policy.MaxCostUSDPerJob) {
		add("policy.max_cost_usd_per_job: must not be negative (finite numbers only)")
	}
	if !validCost(c.Policy.DailyBudgetUSD) {
		add("policy.daily_budget_usd: must not be negative (finite numbers only)")
	}
	if c.Policy.BreakerFailures <= 0 {
		add("policy.breaker_failures: must be positive")
	}
	if c.Policy.OnContentFilter != "fail" && c.Policy.OnContentFilter != "fallback" {
		add("policy.on_content_filter %q: must be \"fail\" or \"fallback\"", c.Policy.OnContentFilter)
	}
	return errors.Join(errs...)
}

func (c *Config) validateTarget(where, category string, t Target, add func(string, ...any)) {
	if !validCost(t.MaxDailyUSD) {
		add("%s.max_daily_usd: must not be negative (finite numbers only)", where)
	}
	checkCategory := func(pid string) {
		if p, ok := c.Provider(pid); ok && categories[p.Category] && p.Category != category {
			add("%s: provider %q is %s, route is %s", where, pid, p.Category, category)
		}
	}
	if (t.Model == "") == (t.Provider == "") {
		add("%s: exactly one of model or provider must be set", where)
		return
	}
	if t.Model == "" {
		if category == "chat" {
			add("%s: chat route requires model (provider/model)", where)
		}
		if _, ok := c.Provider(t.Provider); !ok {
			add("%s: unknown provider %q", where, t.Provider)
		}
		checkCategory(t.Provider)
		return
	}
	pid, model, ok := strings.Cut(t.Model, "/")
	if !ok || pid == "" || model == "" {
		add("%s.model %q: must be provider/model", where, t.Model)
		return
	}
	if _, ok := c.Provider(pid); !ok {
		add("%s.model: unknown provider %q", where, pid)
	}
	checkCategory(pid)
}

// strictName is the form of provider ids and route names the API accepts.
var strictName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// nameViolation is a provider id or route name that fails the strict rule.
type nameViolation struct {
	Path  string
	Route bool   // a route name; otherwise a provider id
	Name  string // never put in a message
}

// strictNameViolations lists the names ValidateStrict refuses. An empty name is
// left to Validate.
func strictNameViolations(c *Config) []nameViolation {
	var out []nameViolation
	for i, p := range c.Providers {
		if p.ID != "" && !strictName.MatchString(p.ID) {
			out = append(out, nameViolation{Path: fmt.Sprintf("providers[%d].id", i), Name: p.ID})
		}
	}
	for i, r := range c.Routes {
		if r.Name != "" && !strictName.MatchString(r.Name) {
			out = append(out, nameViolation{Path: fmt.Sprintf("routes[%d].name", i), Route: true, Name: r.Name})
		}
	}
	return out
}

// ValidateStrict adds the checks that only apply to configs written through
// the Admin API: provider ids and route names must be letters, digits, '.',
// '_' and '-', start with a letter or digit and be at most 64 characters, so
// they are safe in URLs, in "provider/model" strings and in "route:" names.
// Hand-written configs are held to Validate only. An empty name is left to
// Validate. The errors give positions, never the offending text. It checks every
// name it is given; Evaluate excuses names that were already in the config.
func ValidateStrict(c *Config) error {
	var errs []error
	for _, v := range strictNameViolations(c) {
		errs = append(errs, fmt.Errorf("%s: %s", v.Path, strictNameRule))
	}
	return errors.Join(errs...)
}

const strictNameRule = "must be 1 to 64 characters: letters, digits, '.', '_' or '-', starting with a letter or digit"

// validOrigin reports whether o is an exact browser origin: scheme://host[:port]
// with an http, https or tauri scheme and nothing else (no wildcard, path,
// query, fragment or credentials; the round trip rejects a trailing slash and
// upper-case schemes or hosts, which a browser would never send; a port, when
// present, is 1..65535).
func validOrigin(o string) bool {
	if strings.ContainsAny(o, "*?#@ ") {
		return false
	}
	u, err := url.Parse(o)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		return false
	}
	switch u.Scheme {
	case "http", "https", "tauri":
	default:
		return false
	}
	if o != u.Scheme+"://"+u.Host || u.Host != strings.ToLower(u.Host) || strings.HasSuffix(u.Host, ":") {
		return false
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		return err == nil && n >= 1 && n <= 65535
	}
	return true
}

// validCost reports whether a USD amount is finite and not negative.
func validCost(x float64) bool { return x >= 0 && !math.IsInf(x, 0) }

// IsSecretRef reports whether s is a keychain:, env: or file: reference.
func IsSecretRef(s string) bool { return validSecretRef(s) }

func validSecretRef(s string) bool {
	for _, p := range []string{"keychain:", "env:", "file:"} {
		if strings.HasPrefix(s, p) && len(s) > len(p) {
			return true
		}
	}
	return false
}
