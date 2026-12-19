// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

var jobT0 = time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)

func jobRec(id, state string, at int) store.JobRecord {
	return store.JobRecord{
		ID: id, Kind: "video", State: state, Target: "v1/m", ProviderID: "v1", KeyName: "KEY",
		UpstreamID: "up-secret-id", Progress: 0.5, CreatedAt: jobT0,
		UpdatedAt: jobT0.Add(time.Duration(at) * time.Second),
	}
}

type jobEnv struct {
	hub *events.Hub
	b   *EventBridge
	sub *events.Subscription
}

// newJobEnv starts a bridge whose Run stops with the test.
func newJobEnv(t *testing.T, started bool) *jobEnv {
	t.Helper()
	hub := events.NewHub(events.Options{Buffer: 1024})
	sub, err := hub.Subscribe(events.JobUpdated)
	require.NoError(t, err)
	b := NewEventBridge(hub, nil, nil)
	e := &jobEnv{hub: hub, b: b, sub: sub}
	if started {
		e.run(t)
	}
	t.Cleanup(hub.Close)
	return e
}

func (e *jobEnv) run(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { e.b.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
}

func (e *jobEnv) next(t *testing.T) (jobJSON, string) {
	t.Helper()
	select {
	case ev, ok := <-e.sub.C:
		require.True(t, ok)
		require.Equal(t, events.JobUpdated, ev.Type)
		var j jobJSON
		require.NoError(t, json.Unmarshal(ev.Data, &j))
		return j, string(ev.Data)
	case <-time.After(3 * time.Second):
		t.Fatal("no job event")
	}
	return jobJSON{}, ""
}

func (e *jobEnv) none(t *testing.T) {
	t.Helper()
	select {
	case ev := <-e.sub.C:
		t.Fatalf("unexpected event %s", ev.Data)
	case <-time.After(80 * time.Millisecond):
	}
}

func TestJobUpdatedEventUsesJobJSON(t *testing.T) {
	e := newJobEnv(t, true)
	j := jobRec("job_A", "succeeded", 1)
	j.FileID = "file_X"
	j.UpstreamID = "https://up.example/dl?sig=SECRET"
	j.ErrMessage = ""
	e.b.JobUpdated(j)
	got, raw := e.next(t)
	require.Equal(t, "job_A", got.ID)
	require.Equal(t, "succeeded", got.State)
	require.NotNil(t, got.Result)
	require.Equal(t, "/frapto/v1/files/file_X", got.Result.URL)
	for _, bad := range []string{"SECRET", "up.example", "up-secret-id", "sig="} {
		require.NotContains(t, raw, bad)
	}
	want, err := json.Marshal(jobToJSON(nil, j))
	require.NoError(t, err)
	require.JSONEq(t, string(want), raw)
}

func TestJobEventsCoalescePerJob(t *testing.T) {
	e := newJobEnv(t, false)
	for i := 1; i <= 100; i++ {
		e.b.JobUpdated(jobRec("job_A", "running", i))
	}
	e.run(t)
	got, _ := e.next(t)
	require.Equal(t, jobT0.Add(100*time.Second), got.UpdatedAt)
	e.none(t)
}

func TestJobEventsIgnoreOlderUpdatedAt(t *testing.T) {
	e := newJobEnv(t, true)
	e.b.JobUpdated(jobRec("job_A", "running", 5))
	got, _ := e.next(t)
	require.Equal(t, jobT0.Add(5*time.Second), got.UpdatedAt)
	e.b.JobUpdated(jobRec("job_A", "running", 3)) // late
	e.b.JobUpdated(jobRec("job_A", "running", 5)) // same: already published
	e.none(t)
	e.b.JobUpdated(jobRec("job_A", "running", 6))
	got, _ = e.next(t)
	require.Equal(t, jobT0.Add(6*time.Second), got.UpdatedAt)
}

func TestJobTerminalStateNeverOverwritten(t *testing.T) {
	// Pending: a terminal state is not replaced by a later non-terminal one.
	e := newJobEnv(t, false)
	e.b.JobUpdated(jobRec("job_A", "succeeded", 5))
	e.b.JobUpdated(jobRec("job_A", "running", 9))
	e.run(t)
	got, _ := e.next(t)
	require.Equal(t, "succeeded", got.State)
	// Published: a terminal state is not followed by a non-terminal one.
	e.b.JobUpdated(jobRec("job_A", "running", 12))
	e.none(t)
}

func TestJobSameUpdatedAtPrefersTerminal(t *testing.T) {
	for _, order := range [][]string{{"running", "failed"}, {"failed", "running"}} {
		e := newJobEnv(t, false)
		for _, st := range order {
			e.b.JobUpdated(jobRec("job_A", st, 4))
		}
		e.run(t)
		got, _ := e.next(t)
		require.Equal(t, "failed", got.State, order)
		e.none(t)
	}
}

func TestOnUpdateNeverBlocks(t *testing.T) {
	hub := events.NewHub(events.Options{Buffer: 1})
	sub, err := hub.Subscribe() // never read: the hub is stuck for it
	require.NoError(t, err)
	defer sub.Close()
	b := NewEventBridge(hub, nil, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { b.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	start := time.Now()
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 5000; i++ {
				b.JobUpdated(jobRec(fmt.Sprintf("job_%d", i%2000), "running", i))
			}
		}()
	}
	wg.Wait()
	require.Less(t, time.Since(start), 3*time.Second)
}

func TestJobPendingBounded(t *testing.T) {
	e := newJobEnv(t, false)
	e.b.JobUpdated(jobRec("job_term", "succeeded", 1))
	for i := 0; i < maxPendingJobs+500; i++ {
		e.b.JobUpdated(jobRec(fmt.Sprintf("job_%d", i), "running", 2))
	}
	e.b.mu.Lock()
	n := len(e.b.pending)
	_, kept := e.b.pending["job_term"]
	_, oldest := e.b.pending["job_0"]
	e.b.mu.Unlock()
	require.LessOrEqual(t, n, maxPendingJobs)
	require.True(t, kept, "terminal states are dropped last")
	require.False(t, oldest, "the oldest non-terminal is dropped first")
}

func TestJobPublishedBounded(t *testing.T) {
	e := newJobEnv(t, true)
	for i := 0; i < maxPublishedJobs+50; i++ {
		e.b.JobUpdated(jobRec(fmt.Sprintf("job_%d", i), "succeeded", 1))
		if i%100 == 99 {
			for k := 0; k < 100; k++ {
				e.next(t)
			}
		}
	}
	for k := 0; k < (maxPublishedJobs+50)%100; k++ {
		e.next(t)
	}
	e.b.mu.Lock()
	n := len(e.b.published)
	e.b.mu.Unlock()
	require.LessOrEqual(t, n, maxPublishedJobs)
}

func TestJobBridgeNoGoroutineLeak(t *testing.T) {
	ignore := goleak.IgnoreCurrent()
	hub := events.NewHub(events.Options{})
	b := NewEventBridge(hub, nil, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { b.Run(ctx); close(done) }()
	b.JobUpdated(jobRec("job_A", "running", 1))
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not return")
	}
	b.JobUpdated(jobRec("job_A", "running", 2)) // after Run: still never blocks
	hub.Close()
	require.NoError(t, goleak.Find(ignore))
}
