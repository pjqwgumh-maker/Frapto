// SPDX-License-Identifier: Apache-2.0
package events

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"
)

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func recv(t *testing.T, s *Subscription) Event {
	t.Helper()
	select {
	case ev, ok := <-s.C:
		require.True(t, ok, "subscription closed")
		return ev
	case <-time.After(2 * time.Second):
		t.Fatal("no event")
	}
	return Event{}
}

func TestHubPublishNeverBlocks(t *testing.T) {
	h := NewHub(Options{})
	defer h.Close()
	for i := 0; i < 3; i++ {
		_, err := h.Subscribe()
		require.NoError(t, err)
	}
	done := make(chan struct{})
	go func() {
		for i := 0; i < 100000; i++ {
			h.Publish(RequestCompleted, map[string]int{"i": i})
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Publish blocked on subscribers that never read")
	}
}

func TestHubDropsSlowSubscriber(t *testing.T) {
	h := NewHub(Options{Buffer: 4})
	defer h.Close()
	slow, err := h.Subscribe()
	require.NoError(t, err)
	fast, err := h.Subscribe()
	require.NoError(t, err)
	var got atomic.Int32
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range fast.C {
			got.Add(1)
		}
	}()
	for i := 0; i < 50; i++ {
		h.Publish(RequestCompleted, i)
		// Give the fast reader time to keep its small buffer empty.
		require.Eventually(t, func() bool { return int(got.Load()) >= i+1 }, time.Second, time.Millisecond)
	}
	require.True(t, slow.Dropped())
	require.False(t, fast.Dropped())
	require.Equal(t, 1, h.Subscribers(), "the dropped subscriber is gone")
	// The dropped channel is closed after its buffered events.
	n := 0
	for range slow.C {
		n++
	}
	require.LessOrEqual(t, n, 4)
	fast.Close()
	wg.Wait()
	require.Equal(t, 50, int(got.Load()))
}

func TestHubFiltersByType(t *testing.T) {
	h := NewHub(Options{})
	defer h.Close()
	all, _ := h.Subscribe()
	only, err := h.Subscribe(JobUpdated, ConfigReloaded)
	require.NoError(t, err)
	h.Publish(RequestCompleted, 1)
	h.Publish(JobUpdated, 2)
	h.Publish(KeyStateChanged, 3)
	h.Publish(ConfigReloaded, 4)
	require.Equal(t, RequestCompleted, recv(t, all).Type)
	require.Equal(t, JobUpdated, recv(t, all).Type)
	require.Equal(t, KeyStateChanged, recv(t, all).Type)
	require.Equal(t, ConfigReloaded, recv(t, all).Type)
	require.Equal(t, JobUpdated, recv(t, only).Type)
	require.Equal(t, ConfigReloaded, recv(t, only).Type)
	select {
	case ev := <-only.C:
		t.Fatalf("unexpected %v", ev)
	default:
	}
}

func TestHubSeqMonotonic(t *testing.T) {
	h := NewHub(Options{Buffer: 1024})
	defer h.Close()
	s, _ := h.Subscribe()
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				h.Publish(BreakerChanged, i)
			}
		}()
	}
	wg.Wait()
	var last uint64
	for i := 0; i < 400; i++ {
		ev := recv(t, s)
		require.Greater(t, ev.Seq, last)
		last = ev.Seq
	}
	require.Equal(t, uint64(400), last)
	require.Equal(t, last, h.Seq())
	// Events carry a timestamp and JSON data; the JSON uses the wire names.
	h.Publish(JobUpdated, map[string]string{"id": "j"})
	ev := recv(t, s)
	b, err := json.Marshal(ev)
	require.NoError(t, err)
	var m map[string]any
	require.NoError(t, json.Unmarshal(b, &m))
	require.Equal(t, "job.updated", m["type"])
	require.Contains(t, m, "seq")
	require.Contains(t, m, "ts")
	require.Equal(t, map[string]any{"id": "j"}, m["data"])
}

func TestHubStartSeq(t *testing.T) {
	h := NewHub(Options{})
	defer h.Close()
	h.Publish(RequestCompleted, 1)
	h.Publish(RequestCompleted, 2)
	s, _ := h.Subscribe()
	require.Equal(t, uint64(2), s.StartSeq())
	h.Publish(RequestCompleted, 3)
	require.Equal(t, uint64(3), recv(t, s).Seq)
}

func TestHubMaxSubscribers(t *testing.T) {
	h := NewHub(Options{MaxSubscribers: 2})
	defer h.Close()
	a, err := h.Subscribe()
	require.NoError(t, err)
	_, err = h.Subscribe()
	require.NoError(t, err)
	_, err = h.Subscribe()
	require.ErrorIs(t, err, ErrTooManySubscribers)
	a.Close()
	a.Close() // idempotent
	require.Equal(t, 1, h.Subscribers())
	_, err = h.Subscribe()
	require.NoError(t, err)
	d := NewHub(Options{})
	defer d.Close()
	for i := 0; i < 16; i++ {
		_, err = d.Subscribe()
		require.NoError(t, err)
	}
	_, err = d.Subscribe()
	require.ErrorIs(t, err, ErrTooManySubscribers, "default limit is 16")
}

func TestHubCloseAllClosesSubscribers(t *testing.T) {
	h := NewHub(Options{})
	defer h.Close()
	a, _ := h.Subscribe()
	b, _ := h.Subscribe()
	h.CloseAll("token rotated")
	for _, s := range []*Subscription{a, b} {
		select {
		case _, ok := <-s.C:
			require.False(t, ok)
		case <-time.After(time.Second):
			t.Fatal("not closed")
		}
		require.Equal(t, "token rotated", s.Reason())
		require.False(t, s.Dropped())
	}
	require.Equal(t, 0, h.Subscribers())
	// The hub still serves new subscribers after CloseAll.
	c, err := h.Subscribe()
	require.NoError(t, err)
	h.Publish(RequestCompleted, 1)
	recv(t, c)
}

func TestHubCloseStopsEverything(t *testing.T) {
	h := NewHub(Options{})
	s, _ := h.Subscribe()
	h.Close()
	h.Close() // idempotent
	_, ok := <-s.C
	require.False(t, ok)
	require.Empty(t, s.Reason(), "a plain Close has no reason")
	h.Publish(RequestCompleted, 1) // no panic
	_, err := h.Subscribe()
	require.ErrorIs(t, err, ErrClosed)
	s.Close() // after hub close: no panic
}

type countingMarshaler struct{ n *atomic.Int32 }

func (c countingMarshaler) MarshalJSON() ([]byte, error) {
	c.n.Add(1)
	return []byte(`1`), nil
}

func TestHubPublishWithoutSubscribersDoesNotMarshal(t *testing.T) {
	h := NewHub(Options{})
	defer h.Close()
	var n atomic.Int32
	h.Publish(RequestCompleted, countingMarshaler{&n})
	require.Zero(t, n.Load())
	s, _ := h.Subscribe()
	h.Publish(RequestCompleted, countingMarshaler{&n})
	require.Equal(t, int32(1), n.Load(), "marshalled once, however many subscribers")
	recv(t, s)
	// A value that cannot be marshalled is dropped, not delivered.
	h.Publish(RequestCompleted, func() {})
	select {
	case ev := <-s.C:
		t.Fatalf("unexpected %v", ev)
	default:
	}
}

func TestHubNoGoroutineLeak(t *testing.T) {
	for i := 0; i < 20; i++ {
		h := NewHub(Options{})
		a, _ := h.Subscribe()
		b, _ := h.Subscribe(JobUpdated)
		h.Publish(JobUpdated, i)
		a.Close()
		h.CloseAll("x")
		_ = b
		h.Close()
	}
	goleak.VerifyNone(t)
}

func BenchmarkPublishNoSubscribers(b *testing.B) {
	h := NewHub(Options{})
	defer h.Close()
	rec := map[string]any{"id": "req_1", "route": "fast", "status": 200}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		h.Publish(RequestCompleted, rec)
	}
}
