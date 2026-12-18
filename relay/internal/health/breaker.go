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
// always allows. Once the open period has passed, exactly one caller gets true
// (the half-open probe) until that probe is reported or released.
func (b *Breaker) Allow(target string) bool {
	if b == nil {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	c := b.c[target]
	switch b.state(c) {
	case BreakerClosed:
		return true
	case BreakerHalfOpen:
		if c.probing {
			return false
		}
		c.probing = true
		return true
	default:
		return false
	}
}

// Report records the outcome of an attempt; class "" is a success. Only
// server and timeout count as failures. Any report ends a half-open probe: a
// success closes the circuit, a failure reopens it, and any other class leaves
// it half-open for the next probe. A success also closes an open circuit that
// was tried anyway because every target was open.
func (b *Breaker) Report(target string, class chat.ErrClass) {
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
		if c == nil {
			c = &circuit{}
			b.c[target] = c
		}
		if c.tripped() {
			if c.probing || !now.Before(c.openUntil) { // failed probe: reopen
				c.probing = false
				c.openUntil = now.Add(b.policy.BreakerOpen.Duration)
			}
			return // failures while open do not extend it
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
	default:
		if c != nil {
			c.probing = false
		}
	}
}

// Release ends a half-open probe without recording an outcome, e.g. when the
// client cancelled. The circuit stays half-open so the next request probes
// again. It is a no-op when no probe is in flight.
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

// Snapshot returns the state of every target that has failures or a tripped
// circuit.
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
