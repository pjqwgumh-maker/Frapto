// SPDX-License-Identifier: Apache-2.0

// Package health tracks per-key cooldown state for upstream providers.
package health

import (
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// KeyID identifies an API key as "<providerID>/<keyRef string>".
type KeyID string

// State is the health state of a key.
type State string

// Key states.
const (
	StateOK      State = "ok"
	StateCooling State = "cooling"
	StateInvalid State = "invalid"
)

type entry struct {
	failures int       // consecutive rate-limit failures
	until    time.Time // cooldown end
	invalid  bool
}

// Tracker records per-key failures and cooldowns. It is safe for concurrent use.
type Tracker struct {
	mu     sync.Mutex
	policy config.Policy
	now    func() time.Time
	keys   map[KeyID]*entry
}

// NewTracker creates a Tracker. now may be nil to use time.Now.
func NewTracker(p config.Policy, now func() time.Time) *Tracker {
	if now == nil {
		now = time.Now
	}
	return &Tracker{policy: p, now: now, keys: make(map[KeyID]*entry)}
}

// SetPolicy replaces the cooldown policy (hot reload).
func (t *Tracker) SetPolicy(p config.Policy) {
	t.mu.Lock()
	t.policy = p
	t.mu.Unlock()
}

// Available reports whether the key may be used now.
func (t *Tracker) Available(k KeyID) bool {
	s, _ := t.State(k)
	return s != StateCooling && s != StateInvalid
}

// State returns the key's state; for cooling keys it also returns the end time.
func (t *Tracker) State(k KeyID) (State, time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	e, ok := t.keys[k]
	if !ok {
		return StateOK, time.Time{}
	}
	if e.invalid {
		return StateInvalid, time.Time{}
	}
	if t.now().Before(e.until) {
		return StateCooling, e.until
	}
	return StateOK, time.Time{}
}

// ReportSuccess resets the key's failure count and cooldown.
func (t *Tracker) ReportSuccess(k KeyID) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if e, ok := t.keys[k]; ok && !e.invalid {
		delete(t.keys, k)
	}
}

// ReportFailure updates the key's state according to the error class.
func (t *Tracker) ReportFailure(k KeyID, ue *chat.UpstreamError) {
	if ue == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	switch ue.Class {
	case chat.ClassAuth:
		e := t.entry(k)
		e.invalid = true
	case chat.ClassQuotaExhausted:
		// Not counted in e.failures: the cooldown is a fixed daily reset, and a
		// leftover count would inflate the 429 backoff once the quota returns.
		e := t.entry(k)
		now := t.now().UTC()
		e.until = time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
	case chat.ClassRateLimited:
		e := t.entry(k)
		e.failures++
		now := t.now()
		d, ok := parseRetryAfter(ue.RetryAfter, now)
		if !ok {
			d = t.backoff(e.failures)
		}
		if max := t.policy.CooldownMax.Duration; max > 0 && d > max {
			d = max
		}
		e.until = now.Add(d)
	}
}

// ResetInvalid clears the invalid state of every key (e.g. after a config
// reload in which keys may have been replaced). Cooldowns are kept.
func (t *Tracker) ResetInvalid() {
	t.mu.Lock()
	defer t.mu.Unlock()
	for k, e := range t.keys {
		if !e.invalid {
			continue
		}
		e.invalid = false
		if e.failures == 0 && e.until.IsZero() {
			delete(t.keys, k)
		}
	}
}

func (t *Tracker) entry(k KeyID) *entry {
	e, ok := t.keys[k]
	if !ok {
		e = &entry{}
		t.keys[k] = e
	}
	return e
}

// backoff returns base × 2^(n-1), capped at CooldownMax without overflow.
func (t *Tracker) backoff(n int) time.Duration {
	d := t.policy.Cooldown429Base.Duration
	max := t.policy.CooldownMax.Duration
	for i := 1; i < n; i++ {
		if max > 0 && d >= max {
			return max
		}
		d *= 2
	}
	return d
}

// parseRetryAfter parses seconds or an HTTP-date. Negative, unparsable, or
// past values report ok=false so the caller falls back to backoff.
func parseRetryAfter(s string, now time.Time) (time.Duration, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		if n < 0 {
			return 0, false
		}
		const maxSecs = int64(1<<62) / int64(time.Second)
		if n > maxSecs {
			n = maxSecs
		}
		return time.Duration(n) * time.Second, true
	}
	if at, err := http.ParseTime(s); err == nil {
		d := at.Sub(now)
		if d < 0 {
			return 0, false
		}
		return d, true
	}
	return 0, false
}
