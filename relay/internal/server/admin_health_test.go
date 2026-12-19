// SPDX-License-Identifier: Apache-2.0
package server

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
)

const healthTOML = `version = 1

[[providers]]
id = "a"
type = "fake"
keys = ["env:KA1", "env:KA2"]

[[providers]]
id = "b"
type = "fake"
keys = ["env:KB"]

[[providers]]
id = "c"
type = "fake"

[[routes]]
name = "fast"
targets = [{ model = "a/m" }, { model = "b/m" }, { model = "c/m" }]

[defaults]
chat = "fast"
`

type deepBody struct {
	Status  string            `json:"status"`
	Version string            `json:"version"`
	Targets map[string]string `json:"targets"`
	Keys    map[string]struct {
		State string     `json:"state"`
		Until *time.Time `json:"until"`
	} `json:"keys"`
	StartedAt     time.Time `json:"started_at"`
	UptimeSeconds int64     `json:"uptime_seconds"`
	Mode          string    `json:"mode"`
	Config        struct {
		ETag       string `json:"etag"`
		ActiveETag string `json:"active_etag"`
		InSync     bool   `json:"in_sync"`
	} `json:"config"`
	Providers []struct {
		ID       string `json:"id"`
		Type     string `json:"type"`
		Category string `json:"category"`
		Status   string `json:"status"`
		Keys     []struct {
			ID             string     `json:"id"`
			Name           string     `json:"name"`
			Scheme         string     `json:"scheme"`
			State          string     `json:"state"`
			Until          *time.Time `json:"until"`
			Failures       int        `json:"failures"`
			LastErrorClass string     `json:"last_error_class"`
			LastErrorAt    *time.Time `json:"last_error_at"`
			Disabled       bool       `json:"disabled"`
		} `json:"keys"`
	} `json:"providers"`
	Routes []struct {
		Name     string `json:"name"`
		Category string `json:"category"`
		Targets  []struct {
			Target          string     `json:"target"`
			Breaker         string     `json:"breaker"`
			BreakerFailures int        `json:"breaker_failures"`
			OpenUntil       *time.Time `json:"open_until"`
			KeysAvailable   int        `json:"keys_available"`
			KeysTotal       int        `json:"keys_total"`
		} `json:"targets"`
	} `json:"routes"`
	Jobs   struct{ Unfinished int }  `json:"jobs"`
	Events struct{ Subscribers int } `json:"events"`
}

type healthEnv struct {
	*cfgEnv
	tr *health.Tracker
	br *health.Breaker
}

func newHealthEnv(t *testing.T, doc string, opts ...func(*Options)) *healthEnv {
	t.Helper()
	h := &healthEnv{}
	all := append([]func(*Options){func(o *Options) {
		dc := &config.Config{}
		dc.ApplyDefaults()
		pol := dc.Policy
		h.tr = health.NewTracker(pol, nil)
		h.br = health.NewBreaker(pol, nil)
		o.Tracker, o.Breaker = h.tr, h.br
		o.StartedAt = time.Now().Add(-90 * time.Second)
		o.Mode = "daemon"
	}}, opts...)
	h.cfgEnv = newCfgEnv(t, doc, all...)
	return h
}

func (h *healthEnv) deep(t *testing.T) (deepBody, string) {
	t.Helper()
	resp, raw := h.call(t, http.MethodGet, "/admin/v1/health?deep=true", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var b deepBody
	require.NoError(t, json.Unmarshal(raw, &b))
	return b, string(raw)
}

func TestDeepHealthKeepsLegacyFields(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	h.tr.ReportFailure("a/env:KA1", &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429})
	b, _ := h.deep(t)
	require.Equal(t, "ok", b.Status)
	require.NotEmpty(t, b.Version)
	require.Equal(t, "closed", b.Targets["a/m"])
	require.Equal(t, "cooling", b.Keys["a/KA1"].State)
	require.NotNil(t, b.Keys["a/KA1"].Until)
	require.Equal(t, "ok", b.Keys["b/KB"].State)
	require.Equal(t, "daemon", b.Mode)
	require.GreaterOrEqual(t, b.UptimeSeconds, int64(90))
	require.False(t, b.StartedAt.IsZero())
}

func TestDeepHealthProviderStatusDerivation(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	h.tr.ReportFailure("a/env:KA1", &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429}) // degraded
	h.tr.SetDisabled("env:KB", true)                                                                // down
	b, _ := h.deep(t)
	st := map[string]string{}
	for _, p := range b.Providers {
		st[p.ID] = p.Status
	}
	require.Equal(t, map[string]string{"a": "degraded", "b": "down", "c": "ok"}, st)
	require.Equal(t, "fake", b.Providers[0].Type)
	require.NotEmpty(t, b.Providers[0].Category)
	require.Empty(t, b.Providers[2].Keys) // keyless

	// every key unusable (cooling + invalid) is down too.
	h.tr.ReportFailure("a/env:KA2", &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	b, _ = h.deep(t)
	require.Equal(t, "down", b.Providers[0].Status)
}

func TestDeepHealthKeyDetailHasClassNotMessage(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	h.tr.ReportFailure("a/env:KA1", &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, Message: "quota exceeded for org-SECRETTEXT"})
	b, raw := h.deep(t)
	k := b.Providers[0].Keys[0]
	require.Equal(t, "KA1", k.Name)
	require.Equal(t, "env", k.Scheme)
	require.Equal(t, keyID("env:KA1"), k.ID)
	require.Equal(t, "cooling", k.State)
	require.Equal(t, string(chat.ClassRateLimited), k.LastErrorClass)
	require.NotNil(t, k.LastErrorAt)
	require.NotNil(t, k.Until)
	require.Equal(t, 1, k.Failures)
	require.NotContains(t, raw, "SECRETTEXT")
	require.Equal(t, "ok", b.Providers[0].Keys[1].State)
	require.Empty(t, b.Providers[0].Keys[1].LastErrorClass)
}

func TestDeepHealthShowsDisabledKey(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	h.tr.SetDisabled("env:KA1", true)
	b, _ := h.deep(t)
	k := b.Providers[0].Keys[0]
	require.Equal(t, "disabled", k.State)
	require.True(t, k.Disabled)
	require.False(t, b.Providers[0].Keys[1].Disabled)
	require.Equal(t, "disabled", b.Keys["a/KA1"].State)
	require.Equal(t, 1, b.Routes[0].Targets[0].KeysAvailable)
	require.Equal(t, 2, b.Routes[0].Targets[0].KeysTotal)
}

func TestDeepHealthConfigOutOfSync(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	b, _ := h.deep(t)
	require.True(t, b.Config.InSync)
	require.NotEmpty(t, b.Config.ETag)
	require.Equal(t, b.Config.ETag, b.Config.ActiveETag)

	require.NoError(t, os.WriteFile(h.path, []byte("this is [[ not valid toml"), 0o600))
	b, _ = h.deep(t)
	require.False(t, b.Config.InSync)
	require.NotEqual(t, b.Config.ETag, b.Config.ActiveETag)
	require.NotEmpty(t, b.Config.ActiveETag)
	require.Len(t, b.Providers, 3) // the active config still serves

	require.NoError(t, os.Remove(h.path))
	b, _ = h.deep(t)
	require.False(t, b.Config.InSync)
}

func TestDeepHealthBreakerPerTarget(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	for i := 0; i < 20; i++ {
		h.br.Report("b/m", chat.ClassServer, false)
	}
	b, _ := h.deep(t)
	require.Len(t, b.Routes, 1)
	require.Equal(t, "fast", b.Routes[0].Name)
	require.NotEmpty(t, b.Routes[0].Category)
	ts := b.Routes[0].Targets
	require.Len(t, ts, 3)
	require.Equal(t, "a/m", ts[0].Target)
	require.Equal(t, "closed", ts[0].Breaker)
	require.Equal(t, 2, ts[0].KeysTotal)
	require.Equal(t, 2, ts[0].KeysAvailable)
	require.Equal(t, "open", ts[1].Breaker)
	require.NotNil(t, ts[1].OpenUntil)
	require.Equal(t, 1, ts[1].KeysTotal)
	require.Equal(t, 0, ts[2].KeysTotal) // keyless provider
}

func TestDeepHealthNoSecretsOrRefs(t *testing.T) {
	doc := `version = 1

[[providers]]
id = "a"
type = "fake"
keys = ["file:/very/private/dir/keyfile.txt", "keychain:mykey", "env:SECRET_ENV_NAME_X"]
base_url = "https://upstream.invalid/secret-path"

[[routes]]
name = "fast"
targets = [{ model = "a/m" }]

[defaults]
chat = "fast"
`
	h := newHealthEnv(t, doc)
	h.tr.ReportFailure("a/file:/very/private/dir/keyfile.txt", &chat.UpstreamError{Class: chat.ClassServer, Status: 500, Message: "boom https://upstream.invalid/x"})
	b, raw := h.deep(t)
	require.Equal(t, "keyfile.txt", b.Providers[0].Keys[0].Name)
	for _, bad := range []string{"/very/private", "upstream.invalid", "keychain:", "file:", "env:", "boom"} {
		require.NotContains(t, raw, bad)
	}
}

func TestDeepHealthJobsAndSubscribers(t *testing.T) {
	h := newHealthEnv(t, healthTOML, func(o *Options) { o.Subscribers = func() int { return 3 } })
	b, _ := h.deep(t)
	require.Equal(t, 3, b.Events.Subscribers)
	require.Equal(t, 0, b.Jobs.Unfinished)
	// nil Subscribers means zero.
	h2 := newHealthEnv(t, healthTOML)
	b2, _ := h2.deep(t)
	require.Equal(t, 0, b2.Events.Subscribers)
}

func TestDeepHealthStillRequiresToken(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	resp, err := http.Get(h.srv.URL + "/admin/v1/health?deep=true")
	require.NoError(t, err)
	_ = resp.Body.Close()
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)
}

func TestPlainHealthStillMinimal(t *testing.T) {
	h := newHealthEnv(t, healthTOML)
	resp, err := http.Get(h.srv.URL + "/admin/v1/health")
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	var m map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&m))
	require.Len(t, m, 2)
	require.Contains(t, m, "status")
	require.Contains(t, m, "version")
}
