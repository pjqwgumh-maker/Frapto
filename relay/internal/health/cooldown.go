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
	// StateDisabled is set by the operator (persisted by the store) and beats
	// every other state. A disabled key is never used, even when every key of
	// a target is cooling.
	StateDisabled State = "disabled"
)

type entry struct {
	failures  int       // consecutive rate-limit failures
	until     time.Time // cooldown end
	invalid   bool
	lastClass chat.ErrClass // class of the last key-related failure; never its message
	lastAt    time.Time
}

// Tracker records per-key failures and cooldowns. It is safe for concurrent use.
type Tracker struct {
	mu     sync.Mutex
	policy config.Policy
	now    func() time.Time
	keys   map[KeyID]*entry
	// disabled holds secret references ("keychain:x") the operator disabled.
	// It applies to every provider that uses the reference.
	disabled map[string]struct{}
}

// NewTracker creates a Tracker. now may be nil to use time.Now.
func NewTracker(p config.Policy, now func() time.Time) *Tracker {
	if now == nil {
		now = time.Now
	}
	return &Tracker{policy: p, now: now, keys: make(map[KeyID]*entry), disabled: map[string]struct{}{}}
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
	return s == StateOK
}

// State returns the key's state; for cooling keys it also returns the end time.
func (t *Tracker) State(k KeyID) (State, time.Time) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.state(k)
}

// state must be called with t.mu held. Disabled is one extra map lookup, and
// only while some key is disabled.
func (t *Tracker) state(k KeyID) (State, time.Time) {
	if len(t.disabled) > 0 {
		if _, dis := t.disabled[refOf(k)]; dis {
			return StateDisabled, time.Time{}
		}
	}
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

// refOf returns the secret reference of a KeyID ("<providerID>/<ref>"; a
// provider ID never contains "/").
func refOf(k KeyID) string {
	_, ref, _ := strings.Cut(string(k), "/")
	return ref
}

// SetDisabled disables or enables every key that uses the reference ref
// ("keychain:x"), across all providers. It does not touch cooldown or invalid
// state; use ResetKey for that.
func (t *Tracker) SetDisabled(ref string, disabled bool) {
	if ref == "" { // the keyless placeholder is never disabled
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if disabled {
		t.disabled[ref] = struct{}{}
	} else {
		delete(t.disabled, ref)
	}
}

// SetDisabledAll replaces the set of disabled references (start-up, from the
// store).
func (t *Tracker) SetDisabledAll(refs []string) {
	m := make(map[string]struct{}, len(refs))
	for _, r := range refs {
		if r != "" {
			m[r] = struct{}{}
		}
	}
	t.mu.Lock()
	t.disabled = m
	t.mu.Unlock()
}

// Disabled reports whether the operator disabled the reference.
func (t *Tracker) Disabled(ref string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	_, ok := t.disabled[ref]
	return ok
}

// ResetKey forgets the key's invalid state, cooldown, failure count and last
// error (for :enable). It does not change disabled.
func (t *Tracker) ResetKey(k KeyID) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.keys, k)
}

// KeyDetail is a key's health for the Admin API. LastClass is the error
// class only; messages from upstream are never kept.
type KeyDetail struct {
	State     State
	Until     time.Time // cooldown end while cooling
	Failures  int       // consecutive rate-limit failures
	LastClass chat.ErrClass
	LastAt    time.Time // when LastClass was recorded
}

// Detail returns the key's state (disabled first) and what the tracker knows
// about its last failure.
func (t *Tracker) Detail(k KeyID) KeyDetail {
	t.mu.Lock()
	defer t.mu.Unlock()
	st, until := t.state(k)
	d := KeyDetail{State: st, Until: until}
	if e, ok := t.keys[k]; ok {
		d.Failures = e.failures
		d.LastClass = e.lastClass
		d.LastAt = e.lastAt
		if st == StateDisabled && d.Until.IsZero() && t.now().Before(e.until) {
			d.Until = e.until
		}
	}
	return d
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
	case chat.ClassAuth, chat.ClassQuotaExhausted, chat.ClassRateLimited, chat.ClassServer, chat.ClassTimeout:
		e := t.entry(k)
		e.lastClass = ue.Class
		e.lastAt = t.now()
	}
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
