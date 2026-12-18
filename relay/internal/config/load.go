// SPDX-License-Identifier: Apache-2.0

package config

import (
	"errors"
	"fmt"
	"os"
	"sort"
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
		return nil, fmt.Errorf("parse config: %w", err)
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
		if c.Providers[i].Category == "" {
			c.Providers[i].Category = "chat"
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
	if c.Policy.BreakerFailures == 0 {
		c.Policy.BreakerFailures = 5
	}
	if c.Policy.OnContentFilter == "" {
		c.Policy.OnContentFilter = "fail"
	}
}

// credentialHeaders must never hold a plaintext value in the config.
var credentialHeaders = map[string]bool{"authorization": true, "x-api-key": true, "x-goog-api-key": true}

var categories = map[string]bool{"chat": true, "search": true, "image": true, "video": true}

// Validate checks the config and returns every problem found, joined.
func (c *Config) Validate() error {
	var errs []error
	add := func(format string, a ...any) { errs = append(errs, fmt.Errorf(format, a...)) }

	if c.Version != currentVersion {
		add("unsupported config version %d", c.Version)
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
		case "anthropic", "gemini", "fake":
		default:
			add("providers[%d].type %q: not supported yet", i, p.Type)
		}
		if !categories[p.Category] {
			add("providers[%d].category: unknown category %q", i, p.Category)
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
	if c.Policy.BreakerFailures <= 0 {
		add("policy.breaker_failures: must be positive")
	}
	if c.Policy.OnContentFilter != "fail" && c.Policy.OnContentFilter != "fallback" {
		add("policy.on_content_filter %q: must be \"fail\" or \"fallback\"", c.Policy.OnContentFilter)
	}
	return errors.Join(errs...)
}

func (c *Config) validateTarget(where, category string, t Target, add func(string, ...any)) {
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
}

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
