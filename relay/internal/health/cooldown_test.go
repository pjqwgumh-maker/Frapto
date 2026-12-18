// SPDX-License-Identifier: Apache-2.0

package health

import (
	"net/http"
	"testing"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time { return c.t }

func newTestTracker() (*Tracker, *fakeClock) {
	c := &fakeClock{t: time.Date(2026, 12, 18, 12, 0, 0, 0, time.UTC)}
	p := config.Policy{
		Cooldown429Base: config.Duration{Duration: 30 * time.Second},
		CooldownMax:     config.Duration{Duration: 10 * time.Minute},
	}
	return NewTracker(p, c.now), c
}

func rl(retryAfter string) *chat.UpstreamError {
	return &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, RetryAfter: retryAfter}
}

func untilOf(t *testing.T, tr *Tracker, k KeyID) time.Time {
	t.Helper()
	s, until := tr.State(k)
	if s != StateCooling {
		t.Fatalf("state = %s, want cooling", s)
	}
	return until
}

func TestCooldownExponential(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/env:K")
	for i, want := range []time.Duration{30 * time.Second, 60 * time.Second, 120 * time.Second} {
		tr.ReportFailure(k, rl(""))
		if got := untilOf(t, tr, k).Sub(c.t); got != want {
			t.Fatalf("failure %d: cooldown %v, want %v", i+1, got, want)
		}
	}
}

func TestCooldownRetryAfterSeconds(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/k")
	tr.ReportFailure(k, rl("7"))
	if got := untilOf(t, tr, k).Sub(c.t); got != 7*time.Second {
		t.Fatalf("got %v, want 7s", got)
	}
}

func TestCooldownRetryAfterHTTPDate(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/k")
	tr.ReportFailure(k, rl(c.t.Add(90*time.Second).UTC().Format(http.TimeFormat)))
	if got := untilOf(t, tr, k).Sub(c.t); got != 90*time.Second {
		t.Fatalf("got %v, want 90s", got)
	}
}

func TestCooldownCapped(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/k")
	tr.ReportFailure(k, rl("99999"))
	if got := untilOf(t, tr, k).Sub(c.t); got != 10*time.Minute {
		t.Fatalf("got %v, want 10m", got)
	}
	// exponential also capped
	k2 := KeyID("p/k2")
	for i := 0; i < 70; i++ {
		tr.ReportFailure(k2, rl(""))
	}
	if got := untilOf(t, tr, k2).Sub(c.t); got != 10*time.Minute {
		t.Fatalf("exp got %v, want 10m", got)
	}
}

func TestCooldownExpires(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/k")
	tr.ReportFailure(k, rl(""))
	if tr.Available(k) {
		t.Fatal("should be cooling")
	}
	c.t = c.t.Add(31 * time.Second)
	if !tr.Available(k) {
		t.Fatal("should be available after expiry")
	}
	if s, _ := tr.State(k); s != StateOK {
		t.Fatalf("state = %s, want ok", s)
	}
}

func TestSuccessResetsBackoff(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/k")
	tr.ReportFailure(k, rl(""))
	tr.ReportSuccess(k)
	if !tr.Available(k) {
		t.Fatal("success should clear cooldown")
	}
	tr.ReportFailure(k, rl(""))
	if got := untilOf(t, tr, k).Sub(c.t); got != 30*time.Second {
		t.Fatalf("got %v, want 30s", got)
	}
}

func TestAuthMarksInvalid(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/k")
	tr.ReportFailure(k, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	if s, _ := tr.State(k); s != StateInvalid {
		t.Fatalf("state = %s, want invalid", s)
	}
	c.t = c.t.Add(24 * time.Hour)
	if tr.Available(k) {
		t.Fatal("invalid key must stay unavailable")
	}
}

func TestServerErrorDoesNotCoolKey(t *testing.T) {
	tr, _ := newTestTracker()
	k := KeyID("p/k")
	for _, cl := range []chat.ErrClass{chat.ClassServer, chat.ClassTimeout, chat.ClassContextLength, chat.ClassBadRequest} {
		tr.ReportFailure(k, &chat.UpstreamError{Class: cl})
		if !tr.Available(k) {
			t.Fatalf("class %s must not cool key", cl)
		}
	}
}

func TestRetryAfterFallbacks(t *testing.T) {
	for _, ra := range []string{"-5", "abc", "Mon, 01 Jan 2001 00:00:00 GMT"} {
		tr, c := newTestTracker()
		k := KeyID("p/k")
		tr.ReportFailure(k, rl(ra))
		if got := untilOf(t, tr, k).Sub(c.t); got != 30*time.Second {
			t.Fatalf("Retry-After %q: got %v, want 30s backoff", ra, got)
		}
	}
}

func TestRetryAfterZeroIsImmediatelyAvailableButCountsFailure(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/k")
	tr.ReportFailure(k, rl("0"))
	if !tr.Available(k) {
		t.Fatal("Retry-After 0 should be available immediately")
	}
	tr.ReportFailure(k, rl(""))
	if got := untilOf(t, tr, k).Sub(c.t); got != 60*time.Second {
		t.Fatalf("got %v, want 60s (second consecutive failure)", got)
	}
}

func TestUnknownKeyAvailable(t *testing.T) {
	tr, _ := newTestTracker()
	if !tr.Available("x/y") {
		t.Fatal("unknown key must be available")
	}
	if s, _ := tr.State("x/y"); s != StateOK {
		t.Fatalf("state = %s", s)
	}
}

func TestSetPolicy(t *testing.T) {
	tr, c := newTestTracker()
	tr.SetPolicy(config.Policy{
		Cooldown429Base: config.Duration{Duration: 5 * time.Second},
		CooldownMax:     config.Duration{Duration: time.Minute},
	})
	k := KeyID("p/k")
	tr.ReportFailure(k, rl(""))
	if got := untilOf(t, tr, k).Sub(c.t); got != 5*time.Second {
		t.Fatalf("got %v, want 5s", got)
	}
}

func TestConcurrent(t *testing.T) {
	tr, _ := newTestTracker()
	done := make(chan struct{})
	for i := 0; i < 8; i++ {
		go func() {
			defer func() { done <- struct{}{} }()
			for j := 0; j < 200; j++ {
				tr.ReportFailure("p/k", rl(""))
				tr.Available("p/k")
				tr.State("p/k")
				tr.ReportSuccess("p/k")
			}
		}()
	}
	for i := 0; i < 8; i++ {
		<-done
	}
}

func TestResetInvalid(t *testing.T) {
	tr, c := newTestTracker()
	bad, cool := KeyID("p/bad"), KeyID("p/cool")
	tr.ReportFailure(bad, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	tr.ReportFailure(cool, rl(""))
	tr.ResetInvalid()
	if s, _ := tr.State(bad); s != StateOK {
		t.Fatalf("bad state = %s, want ok", s)
	}
	if got := untilOf(t, tr, cool).Sub(c.t); got != 30*time.Second {
		t.Fatalf("cooldown changed: %v", got)
	}
}

func TestQuotaCoolsUntilUTCMidnight(t *testing.T) {
	tr, c := newTestTracker()
	c.t = time.Date(2026, 12, 19, 15, 0, 0, 0, time.UTC)
	tr.ReportFailure("p/k", &chat.UpstreamError{Class: chat.ClassQuotaExhausted, Status: 429})
	until := untilOf(t, tr, "p/k")
	if want := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC); !until.Equal(want) {
		t.Fatalf("until = %v, want %v (not capped by CooldownMax)", until, want)
	}
}

func TestQuotaDoesNotInflateRateLimitBackoff(t *testing.T) {
	tr, c := newTestTracker()
	c.t = time.Date(2026, 12, 19, 15, 0, 0, 0, time.UTC)
	tr.ReportFailure("p/k", &chat.UpstreamError{Class: chat.ClassQuotaExhausted, Status: 429})
	tr.ReportFailure("p/k", &chat.UpstreamError{Class: chat.ClassQuotaExhausted, Status: 429})
	c.t = time.Date(2026, 12, 20, 0, 0, 1, 0, time.UTC)
	tr.ReportFailure("p/k", rl(""))
	if got := untilOf(t, tr, "p/k").Sub(c.t); got != 30*time.Second {
		t.Fatalf("backoff after quota = %v, want first-step 30s", got)
	}
}

func TestContentFilterDoesNotChangeKey(t *testing.T) {
	tr, _ := newTestTracker()
	tr.ReportFailure("p/k", &chat.UpstreamError{Class: chat.ClassContentFilter, Status: 400})
	if !tr.Available("p/k") {
		t.Fatal("content_filter must not change key state")
	}
	if s, _ := tr.State("p/k"); s != StateOK {
		t.Fatalf("state = %s, want ok", s)
	}
}
