// SPDX-License-Identifier: Apache-2.0
package health

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time          { return c.t }
func (c *clock) advance(d time.Duration) { c.t = c.t.Add(d) }

func newTestBreaker() (*Breaker, *clock) {
	c := &clock{t: time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)}
	b := NewBreaker(config.Policy{
		BreakerFailures: 3,
		BreakerWindow:   config.Duration{Duration: 60 * time.Second},
		BreakerOpen:     config.Duration{Duration: 30 * time.Second},
	}, c.now)
	return b, c
}

func fail(b *Breaker, target string, n int) {
	for i := 0; i < n; i++ {
		b.Report(target, chat.ClassServer)
	}
}

func openIt(b *Breaker, c *clock) {
	fail(b, "t", 3)
	c.advance(31 * time.Second)
}

func TestBreakerOpensAfterFailures(t *testing.T) {
	b, _ := newTestBreaker()
	fail(b, "t", 2)
	require.Equal(t, BreakerClosed, b.State("t"))
	require.True(t, b.Allow("t"))
	b.Report("t", chat.ClassTimeout)
	require.Equal(t, BreakerOpen, b.State("t"))
	require.False(t, b.Allow("t"))
	require.Equal(t, BreakerClosed, b.State("other"))
}

func TestBreakerIgnoresOtherClasses(t *testing.T) {
	b, _ := newTestBreaker()
	for _, c := range []chat.ErrClass{chat.ClassRateLimited, chat.ClassAuth, chat.ClassBadRequest, chat.ClassContextLength, chat.ClassQuotaExhausted, chat.ClassContentFilter} {
		for i := 0; i < 5; i++ {
			b.Report("t", c)
		}
	}
	require.Equal(t, BreakerClosed, b.State("t"))
}

func TestBreakerHalfOpenSingleProbe(t *testing.T) {
	b, c := newTestBreaker()
	openIt(b, c)
	require.Equal(t, BreakerHalfOpen, b.State("t"))
	require.True(t, b.Allow("t"))
	require.False(t, b.Allow("t"))
	require.Equal(t, BreakerHalfOpen, b.State("t"))
}

func TestBreakerHalfOpenSuccessCloses(t *testing.T) {
	b, c := newTestBreaker()
	openIt(b, c)
	require.True(t, b.Allow("t"))
	b.Report("t", "")
	require.Equal(t, BreakerClosed, b.State("t"))
	require.True(t, b.Allow("t"))
	// failure history was cleared: two failures do not reopen
	fail(b, "t", 2)
	require.Equal(t, BreakerClosed, b.State("t"))
}

func TestBreakerHalfOpenFailureReopens(t *testing.T) {
	b, c := newTestBreaker()
	openIt(b, c)
	require.True(t, b.Allow("t"))
	b.Report("t", chat.ClassServer)
	require.Equal(t, BreakerOpen, b.State("t"))
	require.False(t, b.Allow("t"))
	c.advance(31 * time.Second)
	require.True(t, b.Allow("t"))
}

func TestBreakerWindowSlides(t *testing.T) {
	b, c := newTestBreaker()
	fail(b, "t", 2)
	c.advance(61 * time.Second)
	b.Report("t", chat.ClassServer)
	require.Equal(t, BreakerClosed, b.State("t"))
	fail(b, "t", 2)
	require.Equal(t, BreakerOpen, b.State("t"))
}

func TestBreakerReleaseFreesProbe(t *testing.T) {
	b, c := newTestBreaker()
	openIt(b, c)
	require.True(t, b.Allow("t"))
	require.False(t, b.Allow("t"))
	b.Release("t") // e.g. the probe ended by client cancel
	require.Equal(t, BreakerHalfOpen, b.State("t"))
	require.True(t, b.Allow("t"))
}

func TestBreakerNonFailureClassReleasesProbe(t *testing.T) {
	b, c := newTestBreaker()
	openIt(b, c)
	require.True(t, b.Allow("t"))
	b.Report("t", chat.ClassRateLimited)
	require.Equal(t, BreakerHalfOpen, b.State("t"))
	require.True(t, b.Allow("t"))
}

func TestBreakerSuccessOnForcedOpenTargetCloses(t *testing.T) {
	b, _ := newTestBreaker()
	fail(b, "t", 3)
	b.Report("t", "") // tried anyway because every target was open
	require.Equal(t, BreakerClosed, b.State("t"))
}

func TestBreakerSetPolicyAndSnapshot(t *testing.T) {
	b, _ := newTestBreaker()
	b.SetPolicy(config.Policy{BreakerFailures: 1, BreakerWindow: config.Duration{Duration: time.Minute}, BreakerOpen: config.Duration{Duration: time.Minute}})
	b.Report("t", chat.ClassServer)
	require.Equal(t, map[string]BreakerState{"t": BreakerOpen}, b.Snapshot())
}

func TestNilBreakerIsNoop(t *testing.T) {
	var b *Breaker
	require.True(t, b.Allow("t"))
	b.Report("t", chat.ClassServer)
	b.Release("t")
	require.Equal(t, BreakerClosed, b.State("t"))
	require.Empty(t, b.Snapshot())
}
