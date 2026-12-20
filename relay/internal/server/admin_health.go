// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/version"
)

// keyHealth is the legacy per-key entry of the deep health, keyed by
// "<provider>/<key name>".
type keyHealth struct {
	State string     `json:"state"`
	Until *time.Time `json:"until,omitempty"`
}

type healthDeep struct {
	// Legacy fields, unchanged.
	Status  string               `json:"status"`
	Version string               `json:"version"`
	Targets map[string]string    `json:"targets"`
	Keys    map[string]keyHealth `json:"keys"`

	StartedAt     time.Time        `json:"started_at"`
	UptimeSeconds int64            `json:"uptime_seconds"`
	Mode          string           `json:"mode"`
	Config        healthConfig     `json:"config"`
	Providers     []providerHealth `json:"providers"`
	Routes        []routeHealth    `json:"routes"`
	Jobs          struct {
		Unfinished int `json:"unfinished"`
	} `json:"jobs"`
	Events struct {
		Subscribers int `json:"subscribers"`
	} `json:"events"`
}

// healthConfig compares the file on disk with the config in memory: they
// differ while a hand edit that failed validation sits on disk.
type healthConfig struct {
	ETag       string `json:"etag"`
	ActiveETag string `json:"active_etag"`
	InSync     bool   `json:"in_sync"`
}

type providerHealth struct {
	ID       string            `json:"id"`
	Type     string            `json:"type"`
	Category string            `json:"category"`
	Status   string            `json:"status"` // ok | degraded | down
	Keys     []keyHealthDetail `json:"keys"`
}

type keyHealthDetail struct {
	ID             string     `json:"id"`
	Name           string     `json:"name"`
	Scheme         string     `json:"scheme"`
	State          string     `json:"state"` // ok | cooling | invalid | disabled
	Until          *time.Time `json:"until,omitempty"`
	Failures       int        `json:"failures"`
	LastErrorClass string     `json:"last_error_class,omitempty"`
	LastErrorAt    *time.Time `json:"last_error_at,omitempty"`
	Disabled       bool       `json:"disabled"`
}

type routeHealth struct {
	Name     string         `json:"name"`
	Category string         `json:"category"`
	Targets  []targetHealth `json:"targets"`
}

type targetHealth struct {
	Target          string     `json:"target"`
	Breaker         string     `json:"breaker"`
	BreakerFailures int        `json:"breaker_failures"`
	OpenUntil       *time.Time `json:"open_until,omitempty"`
	KeysAvailable   int        `json:"keys_available"`
	KeysTotal       int        `json:"keys_total"`
}

func utcPtr(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	u := t.UTC()
	return &u
}

// deepHealth reports circuit state per target and health per key and
// provider. Keys are identified by the same id as in /keys and named; values,
// references, upstream URLs and error text are never included.
func (s *server) deepHealth(w http.ResponseWriter, r *http.Request) {
	if s.Tracker == nil {
		notAvailable(w, "health tracking")
		return
	}
	c := s.Store.Current()
	out := healthDeep{
		Status: "ok", Version: version.Version, Mode: s.Mode,
		Targets: map[string]string{}, Keys: map[string]keyHealth{},
		Providers: []providerHealth{}, Routes: []routeHealth{},
	}
	if !s.StartedAt.IsZero() {
		out.StartedAt = s.StartedAt.UTC()
		out.UptimeSeconds = max(0, int64(time.Since(s.StartedAt).Seconds()))
	}
	out.Config = s.healthConfig()
	out.Jobs.Unfinished = s.unfinishedJobs(r.Context())
	if s.Subscribers != nil {
		out.Events.Subscribers = s.Subscribers()
	}

	for _, rt := range c.Routes {
		for _, t := range rt.Targets {
			out.Targets[t.Model] = string(health.BreakerClosed)
		}
	}
	if s.Breaker != nil {
		for t := range out.Targets {
			out.Targets[t] = string(s.Breaker.State(t))
		}
		for t := range s.Breaker.Snapshot() {
			out.Targets[t] = string(s.Breaker.State(t))
		}
	}

	type avail struct{ ok, total int }
	perProvider := map[string]avail{}
	for _, p := range c.Providers {
		ph := providerHealth{ID: p.ID, Type: p.Type, Category: p.Category, Keys: []keyHealthDetail{}}
		usable := 0
		for _, ref := range p.Keys {
			pr, err := secrets.ParseRef(ref)
			if err != nil {
				continue
			}
			name := pr.Name
			if pr.Scheme == "file" {
				name = filepath.Base(name)
			}
			d := s.Tracker.Detail(health.KeyID(p.ID + "/" + ref))
			kd := keyHealthDetail{
				ID: refKeyID(pr), Name: name, Scheme: pr.Scheme, State: string(d.State),
				Until: utcPtr(d.Until), Failures: d.Failures, LastErrorClass: string(d.LastClass),
				LastErrorAt: utcPtr(d.LastAt), Disabled: d.State == health.StateDisabled,
			}
			if d.State == health.StateOK {
				usable++
			}
			ph.Keys = append(ph.Keys, kd)
			lk := keyHealth{State: string(d.State)}
			if d.State == health.StateCooling {
				lk.Until = utcPtr(d.Until)
			}
			out.Keys[p.ID+"/"+name] = lk
		}
		switch {
		case len(ph.Keys) == 0 || usable == len(ph.Keys):
			ph.Status = "ok"
		case usable == 0:
			ph.Status = "down"
		default:
			ph.Status = "degraded"
		}
		perProvider[p.ID] = avail{usable, len(ph.Keys)}
		out.Providers = append(out.Providers, ph)
	}

	for _, rt := range c.Routes {
		rh := routeHealth{Name: rt.Name, Category: rt.Category, Targets: []targetHealth{}}
		for _, t := range rt.Targets {
			name, pid := t.Model, t.Provider
			if name != "" {
				pid, _, _ = strings.Cut(name, "/")
			} else {
				name = t.Provider
			}
			bd := s.Breaker.Detail(name) // a nil Breaker reports closed
			a := perProvider[pid]
			rh.Targets = append(rh.Targets, targetHealth{
				Target: name, Breaker: string(bd.State), BreakerFailures: bd.Failures,
				OpenUntil: utcPtr(bd.OpenUntil), KeysAvailable: a.ok, KeysTotal: a.total,
			})
		}
		out.Routes = append(out.Routes, rh)
	}
	writeJSON(w, http.StatusOK, out)
}

// healthConfig reads the file on disk and compares its tag with the active
// one. An unreadable file is out of sync; it never blocks the report.
func (s *server) healthConfig() healthConfig {
	if s.Config == nil {
		return healthConfig{InSync: true}
	}
	hc := healthConfig{ActiveETag: s.Config.ActiveETag()}
	if snap, err := s.Config.Read(); err == nil {
		hc.ETag = snap.ETag
	}
	hc.InSync = hc.ETag == hc.ActiveETag
	return hc
}

func (s *server) unfinishedJobs(ctx context.Context) int {
	if s.DB == nil {
		return 0
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	n, err := s.DB.CountUnfinishedJobs(ctx)
	if err != nil {
		return 0
	}
	return n
}
