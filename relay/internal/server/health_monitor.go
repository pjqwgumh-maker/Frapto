// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"path/filepath"
	"sync"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const defaultMonitorInterval = time.Second

// HealthMonitor turns changes of key and breaker state into events. It polls
// the Tracker and the Breaker and publishes the differences, so nothing is
// hooked into the request path, and the changes that come from time passing (a
// cooldown ending, an open circuit becoming half-open) are found too. The
// clocks that decide those are the Tracker's and the Breaker's own, which
// tests set.
//
// The first Tick only records a baseline. A key or target seen for the first
// time later starts from the default (ok, closed), so a transition into
// another state is announced; a circuit exists only once a target failed.
// State of keys and targets that left the config is forgotten.
type HealthMonitor struct {
	cfg      *config.Store
	tr       *health.Tracker
	br       *health.Breaker
	hub      *events.Hub
	interval time.Duration
	poke     chan struct{}

	mu        sync.Mutex // serialises Tick; guards the maps
	baselined bool
	keys      map[health.KeyID]health.State
	targets   map[string]health.BreakerState
}

// NewHealthMonitor returns a monitor. interval is the period of the poll (0:
// 1 s).
func NewHealthMonitor(cfg *config.Store, tr *health.Tracker, br *health.Breaker, hub *events.Hub, interval time.Duration) *HealthMonitor {
	if interval <= 0 {
		interval = defaultMonitorInterval
	}
	return &HealthMonitor{
		cfg: cfg, tr: tr, br: br, hub: hub, interval: interval, poke: make(chan struct{}, 1),
		keys: map[health.KeyID]health.State{}, targets: map[string]health.BreakerState{},
	}
}

// Run ticks every interval, and at once after a Poke, until ctx is done. Call
// Tick first to take the baseline.
func (m *HealthMonitor) Run(ctx context.Context) {
	t := time.NewTicker(m.interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-m.poke:
		}
		m.Tick()
	}
}

// Poke asks Run for a Tick now (after :enable / :disable and a config
// reload). It never blocks, and pokes made before Run takes one count once.
// A nil monitor ignores it.
func (m *HealthMonitor) Poke() {
	if m == nil {
		return
	}
	select {
	case m.poke <- struct{}{}:
	default:
	}
}

type keyStateData struct {
	KeyID          string     `json:"key_id"`
	ProviderID     string     `json:"provider_id"`
	Name           string     `json:"name"`
	From           string     `json:"from"`
	To             string     `json:"to"`
	Until          *time.Time `json:"until,omitempty"`
	LastErrorClass string     `json:"last_error_class,omitempty"`
}

type breakerData struct {
	Target    string     `json:"target"`
	From      string     `json:"from"`
	To        string     `json:"to"`
	OpenUntil *time.Time `json:"open_until,omitempty"`
}

// Tick compares the current state with the last one seen and publishes what
// changed.
func (m *HealthMonitor) Tick() {
	c := m.cfg.Current()
	m.mu.Lock()
	defer m.mu.Unlock()
	first := !m.baselined
	m.baselined = true

	keys := map[health.KeyID]health.State{}
	for _, p := range c.Providers {
		for _, ref := range p.Keys {
			pr, err := secrets.ParseRef(ref)
			if err != nil {
				continue
			}
			id := health.KeyID(p.ID + "/" + ref)
			d := m.tr.Detail(id)
			keys[id] = d.State
			prev, seen := m.keys[id]
			if !seen {
				prev = health.StateOK // a key first seen after the baseline starts from ok
			}
			if first || prev == d.State {
				continue
			}
			name := pr.Name
			if pr.Scheme == "file" {
				name = filepath.Base(name) // never the path
			}
			ev := keyStateData{
				KeyID: refKeyID(pr), ProviderID: p.ID, Name: name, From: string(prev), To: string(d.State),
				LastErrorClass: string(d.LastClass),
			}
			if d.State == health.StateCooling {
				ev.Until = utcPtr(d.Until)
			}
			m.hub.Publish(events.KeyStateChanged, ev)
		}
	}
	m.keys = keys

	names := map[string]bool{}
	for _, rt := range c.Routes {
		for _, t := range rt.Targets {
			n := t.Model
			if n == "" {
				n = t.Provider // provider-only target of a tool route, as the router names it
			}
			if n != "" {
				names[n] = true
			}
		}
	}
	for t := range m.br.Snapshot() {
		if t != "" {
			names[t] = true // direct and alias requests name targets the routes do not
		}
	}
	targets := make(map[string]health.BreakerState, len(names))
	for t := range names {
		d := m.br.Detail(t)
		targets[t] = d.State
		prev, seen := m.targets[t]
		if !seen {
			prev = health.BreakerClosed // the Breaker has no circuit for a target until it fails
		}
		if first || prev == d.State {
			continue
		}
		ev := breakerData{Target: t, From: string(prev), To: string(d.State)}
		if d.State == health.BreakerOpen {
			ev.OpenUntil = utcPtr(d.OpenUntil)
		}
		m.hub.Publish(events.BreakerChanged, ev)
	}
	m.targets = targets
}
