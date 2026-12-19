// SPDX-License-Identifier: Apache-2.0

// Package config defines, loads and validates the Relay configuration file.
package config

import (
	"errors"
	"time"

	"github.com/invopop/jsonschema"
)

// Config is the root of config.toml.
type Config struct {
	Version   int               `toml:"version,omitempty" json:"version,omitempty" jsonschema:"description=Config format version (1)"`
	Server    Server            `toml:"server,omitempty" json:"server,omitzero"`
	Providers []Provider        `toml:"providers,omitempty" json:"providers,omitempty"`
	Routes    []Route           `toml:"routes,omitempty" json:"routes,omitempty"`
	Defaults  Defaults          `toml:"defaults,omitempty" json:"defaults,omitzero"`
	Aliases   map[string]string `toml:"aliases,omitempty" json:"aliases,omitempty"`
	Policy    Policy            `toml:"policy,omitempty" json:"policy,omitzero"`
}

// Server holds listener settings.
type Server struct {
	Listen       string   `toml:"listen,omitempty" json:"listen,omitempty"`
	LogBodies    bool     `toml:"log_bodies,omitempty" json:"log_bodies,omitempty"`
	AllowedHosts []string `toml:"allowed_hosts,omitempty" json:"allowed_hosts,omitempty"`
	// AllowedOrigins extends the browser origins the admin API accepts beyond
	// the Tauri defaults. Exact scheme://host[:port] matches only.
	AllowedOrigins []string `toml:"allowed_origins,omitempty" json:"allowed_origins,omitempty" jsonschema:"description=Extra browser origins allowed to call the admin API (exact scheme://host[:port] with no wildcard or path). tauri://localhost and http://tauri.localhost are always allowed"`
}

// Provider is an upstream service with its credential references.
type Provider struct {
	ID       string            `toml:"id" json:"id"`
	Type     string            `toml:"type" json:"type" jsonschema:"enum=openai-compat,enum=anthropic,enum=gemini,enum=tavily,enum=brave,enum=serper,enum=openai-image,enum=bfl,enum=stability,enum=imagen,enum=luma,enum=veo,enum=fake"`
	BaseURL  string            `toml:"base_url,omitempty" json:"base_url,omitempty"`
	Category string            `toml:"category,omitempty" json:"category,omitempty" jsonschema:"enum=chat,enum=search,enum=image,enum=video"`
	Keys     []string          `toml:"keys,omitempty" json:"keys,omitempty" jsonschema:"description=Secret references: keychain:<name> or env:<VAR> or file:<path>"`
	Headers  map[string]string `toml:"headers,omitempty" json:"headers,omitempty" jsonschema:"description=Extra request headers. Any value of the form keychain:<name> or env:<VAR> or file:<path> is treated as a secret reference and resolved per request; Authorization and x-api-key and x-goog-api-key must be one."`
	Fake     *FakeSpec         `toml:"fake,omitempty" json:"fake,omitempty"`
}

// FakeSpec scripts the fake provider used in tests.
type FakeSpec struct {
	Script []string `toml:"script,omitempty" json:"script,omitempty"`
	Models []string `toml:"models,omitempty" json:"models,omitempty"`
	// PollScript scripts video polls: queued, running:<0..1>, succeeded, failed, 500.
	PollScript []string `toml:"poll_script,omitempty" json:"poll_script,omitempty"`
}

// Route is an ordered fallback chain.
type Route struct {
	Name     string   `toml:"name" json:"name"`
	Category string   `toml:"category,omitempty" json:"category,omitempty" jsonschema:"enum=chat,enum=search,enum=image,enum=video"`
	Strategy string   `toml:"strategy,omitempty" json:"strategy,omitempty" jsonschema:"enum=priority"`
	Targets  []Target `toml:"targets" json:"targets"`
}

// Target is one hop in a route. Exactly one of Model or Provider is set.
type Target struct {
	Model    string `toml:"model,omitempty" json:"model,omitempty" jsonschema:"description=provider/model"`
	Provider string `toml:"provider,omitempty" json:"provider,omitempty"`
	// MaxDailyUSD is enforced for search, image and video routes only (it also
	// binds direct requests for the same provider and model); chat does not
	// enforce it yet and `doctor` warns when a chat target sets it.
	MaxDailyUSD float64 `toml:"max_daily_usd,omitempty" json:"max_daily_usd,omitempty" jsonschema:"description=Daily spend cap for this target in USD (UTC day); 0 means unlimited. Enforced for search/image/video routes only (also binds direct requests for the same provider/model); chat does not enforce it yet"`
}

// Defaults names the route used per category for the "frapto/auto" model.
type Defaults struct {
	Chat   string `toml:"chat,omitempty" json:"chat,omitempty"`
	Search string `toml:"search,omitempty" json:"search,omitempty"`
	Image  string `toml:"image,omitempty" json:"image,omitempty"`
	Video  string `toml:"video,omitempty" json:"video,omitempty"`
}

// Policy holds cooldown and timeout settings.
type Policy struct {
	Cooldown429Base   Duration `toml:"cooldown_429_base,omitempty" json:"cooldown_429_base,omitzero"`
	CooldownMax       Duration `toml:"cooldown_max,omitempty" json:"cooldown_max,omitzero"`
	TTFTTimeout       Duration `toml:"ttft_timeout,omitempty" json:"ttft_timeout,omitzero"`
	StreamIdleTimeout Duration `toml:"stream_idle_timeout,omitempty" json:"stream_idle_timeout,omitzero"`
	ConnectTimeout    Duration `toml:"connect_timeout,omitempty" json:"connect_timeout,omitzero"`
	RequestDeadline   Duration `toml:"request_deadline,omitempty" json:"request_deadline,omitzero"`
	BreakerFailures   int      `toml:"breaker_failures,omitempty" json:"breaker_failures,omitempty" jsonschema:"description=Failures within breaker_window that open the circuit"`
	BreakerWindow     Duration `toml:"breaker_window,omitempty" json:"breaker_window,omitzero"`
	BreakerOpen       Duration `toml:"breaker_open,omitempty" json:"breaker_open,omitzero"`
	OnContentFilter   string   `toml:"on_content_filter,omitempty" json:"on_content_filter,omitempty" jsonschema:"enum=fail,enum=fallback"`
	MaxCostUSDPerJob  float64  `toml:"max_cost_usd_per_job,omitempty" json:"max_cost_usd_per_job,omitempty" jsonschema:"description=Estimated cost cap per search/image/video request in USD; 0 means unlimited"`
	DailyBudgetUSD    float64  `toml:"daily_budget_usd,omitempty" json:"daily_budget_usd,omitempty" jsonschema:"description=Daily spend cap across search/image/video in USD (UTC day); 0 means unlimited"`
	ImageWait         Duration `toml:"image_wait,omitempty" json:"image_wait,omitzero"`
	VideoPollMax      Duration `toml:"video_poll_max,omitempty" json:"video_poll_max,omitzero"`
}

// Duration is a time.Duration written as a string such as "30s" in TOML.
type Duration struct{ time.Duration }

// ErrInvalidDuration is what Duration.UnmarshalText returns. It never repeats
// the input.
var ErrInvalidDuration = errors.New("invalid duration: use a Go duration such as 30s or 10m")

// UnmarshalText parses a Go duration string.
func (d *Duration) UnmarshalText(b []byte) error {
	v, err := time.ParseDuration(string(b))
	if err != nil {
		// Neither the input nor time's own message (which quotes it) is repeated.
		return ErrInvalidDuration
	}
	d.Duration = v
	return nil
}

// IsZero reports whether d is unset; encoding/json's omitzero uses it.
func (d Duration) IsZero() bool { return d.Duration == 0 }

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
