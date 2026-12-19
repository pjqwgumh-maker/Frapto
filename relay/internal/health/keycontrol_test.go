// SPDX-License-Identifier: Apache-2.0

package health

import (
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
)

func TestTrackerDisabledIsUnavailable(t *testing.T) {
	tr, _ := newTestTracker()
	k := KeyID("groq/keychain:main")
	require.True(t, tr.Available(k))
	tr.SetDisabled("keychain:main", true)
	require.True(t, tr.Disabled("keychain:main"))
	require.False(t, tr.Available(k))
	st, until := tr.State(k)
	require.Equal(t, StateDisabled, st)
	require.True(t, until.IsZero())

	// The disabled state is per reference, across every provider.
	require.False(t, tr.Available(KeyID("other/keychain:main")))
	require.True(t, tr.Available(KeyID("groq/keychain:second")))

	tr.SetDisabled("keychain:main", false)
	require.False(t, tr.Disabled("keychain:main"))
	require.True(t, tr.Available(k))
}

func TestTrackerDisabledBeatsOtherStates(t *testing.T) {
	tr, _ := newTestTracker()
	cool, bad := KeyID("p/keychain:cool"), KeyID("p/keychain:bad")
	tr.ReportFailure(cool, rl(""))
	tr.ReportFailure(bad, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	tr.SetDisabledAll([]string{"keychain:cool", "keychain:bad"})
	for _, k := range []KeyID{cool, bad} {
		st, _ := tr.State(k)
		require.Equal(t, StateDisabled, st, k)
		require.Equal(t, StateDisabled, tr.Detail(k).State, k)
	}
	// SetDisabledAll replaces the set.
	tr.SetDisabledAll([]string{"keychain:bad"})
	require.False(t, tr.Disabled("keychain:cool"))
	st, _ := tr.State(cool)
	require.Equal(t, StateCooling, st)
	tr.SetDisabledAll(nil)
	st, _ = tr.State(bad)
	require.Equal(t, StateInvalid, st)
}

func TestTrackerResetKeyKeepsDisabled(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/keychain:k")
	tr.ReportFailure(k, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	other := KeyID("p/keychain:other")
	tr.ReportFailure(other, rl(""))
	tr.SetDisabled("keychain:k", true)

	tr.ResetKey(k)
	require.True(t, tr.Disabled("keychain:k"), "ResetKey does not change disabled")
	require.False(t, tr.Available(k))
	tr.SetDisabled("keychain:k", false)
	require.True(t, tr.Available(k), "invalid state was cleared")
	d := tr.Detail(k)
	require.Equal(t, StateOK, d.State)
	require.Zero(t, d.Failures)
	require.Empty(t, d.LastClass)

	// Other keys are untouched; cooldown and failure count are cleared by reset.
	require.False(t, tr.Available(other))
	tr.ResetKey(other)
	require.True(t, tr.Available(other))
	tr.ReportFailure(other, rl(""))
	require.Equal(t, 30*time.Second, untilOf(t, tr, other).Sub(c.t), "failure count restarted")
}

func TestTrackerLastClassRecorded(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/keychain:k")
	require.Equal(t, KeyDetail{State: StateOK}, tr.Detail(k))

	tr.ReportFailure(k, &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, Message: "secret-looking upstream text sk-live-123"})
	d := tr.Detail(k)
	require.Equal(t, StateCooling, d.State)
	require.Equal(t, chat.ClassRateLimited, d.LastClass)
	require.Equal(t, 1, d.Failures)
	require.Equal(t, c.t, d.LastAt)
	require.Equal(t, c.t.Add(30*time.Second), d.Until)
	require.NotContains(t, fmt.Sprintf("%+v", d), "sk-live", "only the class is kept, never the message")

	c.t = c.t.Add(time.Minute)
	tr.ReportFailure(k, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	d = tr.Detail(k)
	require.Equal(t, StateInvalid, d.State)
	require.Equal(t, chat.ClassAuth, d.LastClass)
	require.Equal(t, c.t, d.LastAt)

	// A key-independent class is not recorded against the key.
	k2 := KeyID("p/keychain:k2")
	tr.ReportFailure(k2, &chat.UpstreamError{Class: chat.ClassBadRequest, Status: 400})
	require.Empty(t, tr.Detail(k2).LastClass)

	// Success forgets the failure record.
	k3 := KeyID("p/keychain:k3")
	tr.ReportFailure(k3, &chat.UpstreamError{Class: chat.ClassServer, Status: 500})
	require.Equal(t, chat.ClassServer, tr.Detail(k3).LastClass)
	tr.ReportSuccess(k3)
	require.Empty(t, tr.Detail(k3).LastClass)
}

func TestBreakerDetail(t *testing.T) {
	b, c := newTestBreaker()
	require.Equal(t, BreakerDetail{State: BreakerClosed}, b.Detail("t"))

	fail(b, "t", 2)
	d := b.Detail("t")
	require.Equal(t, BreakerClosed, d.State)
	require.Equal(t, 2, d.Failures)
	require.True(t, d.OpenUntil.IsZero())

	fail(b, "t", 1)
	d = b.Detail("t")
	require.Equal(t, BreakerOpen, d.State)
	require.Equal(t, c.t.Add(30*time.Second), d.OpenUntil)

	c.advance(31 * time.Second)
	require.Equal(t, BreakerHalfOpen, b.Detail("t").State)

	// Failures outside the sliding window are not counted.
	b2, c2 := newTestBreaker()
	fail(b2, "x", 2)
	c2.advance(2 * time.Minute)
	require.Zero(t, b2.Detail("x").Failures)

	var nilB *Breaker
	require.Equal(t, BreakerDetail{State: BreakerClosed}, nilB.Detail("t"))
}

// A file: reference contains "/" itself; the provider ID is what precedes the first one.
func TestTrackerDisabledMatchesFileRefsAndNeverKeyless(t *testing.T) {
	tr, _ := newTestTracker()
	tr.SetDisabled("file:/home/u/.keys/groq.txt", true)
	require.False(t, tr.Available(KeyID("groq/file:/home/u/.keys/groq.txt")))
	require.True(t, tr.Available(KeyID("groq/file:/home/u/.keys/other.txt")))

	tr.SetDisabled("", true)
	tr.SetDisabledAll([]string{""})
	require.False(t, tr.Disabled(""))
	require.True(t, tr.Available(KeyID("keyless/")), "a keyless provider is never disabled")
}

// Disabled wins the state, but the cooldown that is still running stays visible.
func TestTrackerDetailKeepsCooldownOfDisabledKey(t *testing.T) {
	tr, c := newTestTracker()
	k := KeyID("p/keychain:k")
	tr.ReportFailure(k, rl(""))
	tr.SetDisabled("keychain:k", true)
	d := tr.Detail(k)
	require.Equal(t, StateDisabled, d.State)
	require.Equal(t, c.t.Add(30*time.Second), d.Until)
	require.Equal(t, 1, d.Failures)
	st, until := tr.State(k)
	require.Equal(t, StateDisabled, st)
	require.True(t, until.IsZero(), "State itself reports no end time for a disabled key")

	c.t = c.t.Add(time.Minute) // cooldown over
	require.True(t, tr.Detail(k).Until.IsZero())
}

func TestTrackerLastClassForQuotaAndTimeout(t *testing.T) {
	tr, _ := newTestTracker()
	q, to := KeyID("p/keychain:q"), KeyID("p/keychain:t")
	tr.ReportFailure(q, &chat.UpstreamError{Class: chat.ClassQuotaExhausted, Status: 429})
	tr.ReportFailure(to, &chat.UpstreamError{Class: chat.ClassTimeout})
	require.Equal(t, chat.ClassQuotaExhausted, tr.Detail(q).LastClass)
	require.Equal(t, StateCooling, tr.Detail(q).State)
	require.Zero(t, tr.Detail(q).Failures, "quota is not counted as a rate-limit failure")
	require.Equal(t, chat.ClassTimeout, tr.Detail(to).LastClass)
	require.Equal(t, StateOK, tr.Detail(to).State, "a timeout does not cool the key")
	require.False(t, tr.Detail(to).LastAt.IsZero())
}
