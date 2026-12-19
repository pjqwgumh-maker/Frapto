// SPDX-License-Identifier: Apache-2.0

// Package config defines, loads and validates the Relay configuration file.
package config

import (
	"fmt"
	"time"

	"github.com/invopop/jsonschema"
)

// Config is the root of config.toml.
type Config struct {
	Version   int               `toml:"version,omitempty" jsonschema:"description=Config format version (1)"`
	Server    Server            `toml:"server,omitempty"`
	Providers []Provider        `toml:"providers,omitempty"`
	Routes    []Route           `toml:"routes,omitempty"`
	Defaults  Defaults          `toml:"defaults,omitempty"`
	Aliases   map[string]string `toml:"aliases,omitempty"`
	Policy    Policy            `toml:"policy,omitempty"`
}

// Server holds listener settings.
type Server struct {
	Listen       string   `toml:"listen,omitempty"`
	LogBodies    bool     `toml:"log_bodies,omitempty"`
	AllowedHosts []string `toml:"allowed_hosts,omitempty"`
}

// Provider is an upstream service with its credential references.
type Provider struct {
	ID       string            `toml:"id"`
	Type     string            `toml:"type" jsonschema:"enum=openai-compat,enum=anthropic,enum=gemini,enum=tavily,enum=brave,enum=serper,enum=openai-image,enum=bfl,enum=stability,enum=imagen,enum=luma,enum=veo,enum=fake"`
	BaseURL  string            `toml:"base_url,omitempty"`
	Category string            `toml:"category,omitempty" jsonschema:"enum=chat,enum=search,enum=image,enum=video"`
	Keys     []string          `toml:"keys,omitempty" jsonschema:"description=Secret references: keychain:<name> or env:<VAR> or file:<path>"`
	Headers  map[string]string `toml:"headers,omitempty" jsonschema:"description=Extra request headers. Any value of the form keychain:<name> or env:<VAR> or file:<path> is treated as a secret reference and resolved per request; Authorization and x-api-key and x-goog-api-key must be one."`
	Fake     *FakeSpec         `toml:"fake,omitempty"`
}

// FakeSpec scripts the fake provider used in tests.
type FakeSpec struct {
	Script []string `toml:"script,omitempty"`
	Models []string `toml:"models,omitempty"`
	// PollScript scripts video polls: queued, running:<0..1>, succeeded, failed, 500.
	PollScript []string `toml:"poll_script,omitempty"`
}

// Route is an ordered fallback chain.
type Route struct {
	Name     string   `toml:"name"`
	Category string   `toml:"category,omitempty" jsonschema:"enum=chat,enum=search,enum=image,enum=video"`
	Strategy string   `toml:"strategy,omitempty" jsonschema:"enum=priority"`
	Targets  []Target `toml:"targets"`
}

// Target is one hop in a route. Exactly one of Model or Provider is set.
type Target struct {
	Model    string `toml:"model,omitempty" jsonschema:"description=provider/model"`
	Provider string `toml:"provider,omitempty"`
	// MaxDailyUSD is enforced for search, image and video routes only (it also
	// binds direct requests for the same provider and model); chat does not
	// enforce it yet and `doctor` warns when a chat target sets it.
	MaxDailyUSD float64 `toml:"max_daily_usd,omitempty" jsonschema:"description=Daily spend cap for this target in USD (UTC day); 0 means unlimited. Enforced for search/image/video routes only (also binds direct requests for the same provider/model); chat does not enforce it yet"`
}

// Defaults names the route used per category for the "frapto/auto" model.
type Defaults struct {
	Chat   string `toml:"chat,omitempty"`
	Search string `toml:"search,omitempty"`
	Image  string `toml:"image,omitempty"`
	Video  string `toml:"video,omitempty"`
}

// Policy holds cooldown and timeout settings.
type Policy struct {
	Cooldown429Base   Duration `toml:"cooldown_429_base,omitempty"`
	CooldownMax       Duration `toml:"cooldown_max,omitempty"`
	TTFTTimeout       Duration `toml:"ttft_timeout,omitempty"`
	StreamIdleTimeout Duration `toml:"stream_idle_timeout,omitempty"`
	ConnectTimeout    Duration `toml:"connect_timeout,omitempty"`
	RequestDeadline   Duration `toml:"request_deadline,omitempty"`
	BreakerFailures   int      `toml:"breaker_failures,omitempty" jsonschema:"description=Failures within breaker_window that open the circuit"`
	BreakerWindow     Duration `toml:"breaker_window,omitempty"`
	BreakerOpen       Duration `toml:"breaker_open,omitempty"`
	OnContentFilter   string   `toml:"on_content_filter,omitempty" jsonschema:"enum=fail,enum=fallback"`
	MaxCostUSDPerJob  float64  `toml:"max_cost_usd_per_job,omitempty" jsonschema:"description=Estimated cost cap per search/image/video request in USD; 0 means unlimited"`
	DailyBudgetUSD    float64  `toml:"daily_budget_usd,omitempty" jsonschema:"description=Daily spend cap across search/image/video in USD (UTC day); 0 means unlimited"`
	ImageWait         Duration `toml:"image_wait,omitempty"`
	VideoPollMax      Duration `toml:"video_poll_max,omitempty"`
}

// Duration is a time.Duration written as a string such as "30s" in TOML.
type Duration struct{ time.Duration }

// UnmarshalText parses a Go duration string.
func (d *Duration) UnmarshalText(b []byte) error {
	v, err := time.ParseDuration(string(b))
	if err != nil {
		return fmt.Errorf("invalid duration %q: %w", b, err)
	}
	d.Duration = v
	return nil
}

// MarshalText renders the duration as a Go duration string.
func (d Duration) MarshalText() ([]byte, error) { return []byte(d.String()), nil }

// JSONSchema describes Duration as a string for schema generation.
func (Duration) JSONSchema() *jsonschema.Schema {
	return &jsonschema.Schema{
		Type:        "string",
		Pattern:     `^([0-9]+(\.[0-9]+)?(ns|us|µs|ms|s|m|h))+$`,
		Description: "Go duration, e.g. 30s, 10m",
	}
}

// Provider returns the provider with the given id.
func (c *Config) Provider(id string) (*Provider, bool) {
	for i := range c.Providers {
		if c.Providers[i].ID == id {
			return &c.Providers[i], true
		}
	}
	return nil, false
}

// Route returns the route with the given name.
func (c *Config) Route(name string) (*Route, bool) {
	for i := range c.Routes {
		if c.Routes[i].Name == name {
			return &c.Routes[i], true
		}
	}
	return nil, false
}
