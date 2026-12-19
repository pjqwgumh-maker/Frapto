// SPDX-License-Identifier: Apache-2.0
package health

import (
	"sync"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// BreakerState is the state of one target's circuit.
type BreakerState string

// Circuit states.
const (
	BreakerClosed   BreakerState = "closed"
	BreakerOpen     BreakerState = "open"
	BreakerHalfOpen BreakerState = "half_open"
)

type circuit struct {
	failures  []time.Time // failures inside the sliding window
	openUntil time.Time   // zero while closed
	probing   bool        // a half-open probe is in flight
}

func (c *circuit) tripped() bool { return !c.openUntil.IsZero() }

// Breaker is a per-target circuit breaker (a target is "provider/model").
// A nil *Breaker is valid and disables breaking. Safe for concurrent use.
type Breaker struct {
	mu     sync.Mutex
	policy config.Policy
	now    func() time.Time
	c      map[string]*circuit
}

// NewBreaker creates a Breaker. now may be nil to use time.Now.
func NewBreaker(p config.Policy, now func() time.Time) *Breaker {
	if now == nil {
		now = time.Now
	}
	return &Breaker{policy: p, now: now, c: make(map[string]*circuit)}
}

// SetPolicy replaces the breaker policy (hot reload).
func (b *Breaker) SetPolicy(p config.Policy) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.policy = p
	b.mu.Unlock()
}

// state must be called with b.mu held.
func (b *Breaker) state(c *circuit) BreakerState {
	switch {
	case c == nil || !c.tripped():
		return BreakerClosed
	case c.probing || !b.now().Before(c.openUntil):
		return BreakerHalfOpen
	default:
		return BreakerOpen
	}
}

// State returns the target's state. An open circuit whose open period has
// passed reports half_open.
func (b *Breaker) State(target string) BreakerState {
	if b == nil {
		return BreakerClosed
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.state(b.c[target])
}

// Allow reports whether a request may go to the target. A closed circuit
// allows with probe=false. Once the open period has passed, exactly one caller
// gets ok=true, probe=true (it owns the half-open probe) until that owner
// reports or releases it. Everyone else gets false.
func (b *Breaker) Allow(target string) (ok, probe bool) {
	if b == nil {
		return true, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	c := b.c[target]
	switch b.state(c) {
	case BreakerClosed:
		return true, false
	case BreakerHalfOpen:
		if c.probing {
			return false, false
		}
		c.probing = true
		return true, true
	default:
		return false, false
	}
}

// Report records the outcome of an attempt; class "" is a success. probe says
// whether the caller owns the half-open probe (from Allow). Only server and
// timeout count as failures.
//
//   - Owner: a success closes the circuit, a failure reopens it. Any other
//     class changes nothing: the owner keeps the probe until it finishes with
//     the target (Release, or a later success/failure).
//   - Not the owner (closed, or tried anyway while open or probe-held):
//     failures count only while closed, never touch the probe; a success
//     closes a tripped circuit.
func (b *Breaker) Report(target string, class chat.ErrClass, probe bool) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	c := b.c[target]
	switch class {
	case "":
		if c != nil && c.tripped() {
			delete(b.c, target)
		}
	case chat.ClassServer, chat.ClassTimeout:
		if c != nil && c.tripped() {
			if probe {
				c.probing = false
				c.openUntil = now.Add(b.policy.BreakerOpen.Duration)
			}
			return // forced failures while open do not extend or reopen it
		}
		if c == nil {
			c = &circuit{}
			b.c[target] = c
		}
		cutoff := now.Add(-b.policy.BreakerWindow.Duration)
		kept := c.failures[:0]
		for _, f := range c.failures {
			if f.After(cutoff) {
				kept = append(kept, f)
			}
		}
		c.failures = append(kept, now)
		if len(c.failures) >= b.policy.BreakerFailures {
			c.failures = nil
			c.openUntil = now.Add(b.policy.BreakerOpen.Duration)
		}
	}
}

// Release ends a half-open probe without recording an outcome. Only the
// owner (Allow returned probe=true) may call it, e.g. after a client cancel.
// The circuit stays half-open so the next request probes again.
func (b *Breaker) Release(target string) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if c := b.c[target]; c != nil {
		c.probing = false
	}
}

// Snapshot returns the state of every target the breaker has recorded a
// failure for and not yet cleared by a success; targets never seen are absent.
func (b *Breaker) Snapshot() map[string]BreakerState {
	out := map[string]BreakerState{}
	if b == nil {
		return out
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for t, c := range b.c {
		out[t] = b.state(c)
	}
	return out
}

// BreakerDetail is one target's circuit for the Admin API.
type BreakerDetail struct {
	State     BreakerState
	Failures  int       // failures inside the sliding window while closed
	OpenUntil time.Time // zero unless the circuit is tripped
}

// Detail returns the target's state, the failures still inside the window and
// when an open circuit may be probed. A nil Breaker reports closed.
func (b *Breaker) Detail(target string) BreakerDetail {
	if b == nil {
		return BreakerDetail{State: BreakerClosed}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	c := b.c[target]
	d := BreakerDetail{State: b.state(c)}
	if c == nil {
		return d
	}
	cutoff := b.now().Add(-b.policy.BreakerWindow.Duration)
	for _, f := range c.failures {
		if f.After(cutoff) {
			d.Failures++
		}
	}
	if c.tripped() {
		d.OpenUntil = c.openUntil
	}
	return d
}
