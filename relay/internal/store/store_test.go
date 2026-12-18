// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func openTemp(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func rec(id string, at time.Time, target string, status int) RequestRecord {
	return RequestRecord{
		ID: id, ReceivedAt: at, Client: "test", Route: "fast", Target: target,
		Status: status, Latency: 120 * time.Millisecond, TTFT: 40 * time.Millisecond,
		PromptTokens: 10, CompletionTokens: 5,
		Attempts: []AttemptRecord{
			{Seq: 1, Target: "a/m", KeyName: "k1", Class: "rate_limited", Duration: 10 * time.Millisecond},
			{Seq: 2, Target: target, KeyName: "k2", Duration: 90 * time.Millisecond},
		},
	}
}

func TestMigrateIdempotent(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.db")
	s, err := Open(path)
	require.NoError(t, err)
	require.NoError(t, s.Close())
	s, err = Open(path)
	require.NoError(t, err)
	defer func() { _ = s.Close() }()
	var n int
	require.NoError(t, s.db.QueryRow(`SELECT COUNT(*) FROM schema_version`).Scan(&n))
	require.Equal(t, len(migrations), n)
}

func TestRecordAndList(t *testing.T) {
	s := openTemp(t)
	now := time.Now().UTC().Truncate(time.Millisecond)
	require.NoError(t, s.insert(rec("req_1", now.Add(-time.Minute), "b/m", 200)))
	r2 := rec("req_2", now, "b/m", 503)
	r2.Class = "all_targets_failed"
	require.NoError(t, s.insert(r2))

	got, err := s.ListRequests(context.Background(), RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 2)
	require.Equal(t, "req_2", got[0].ID) // newest first
	require.Equal(t, "b/m", got[1].Target)
	require.Equal(t, 120*time.Millisecond, got[1].Latency)
	require.Equal(t, 40*time.Millisecond, got[1].TTFT)
	require.Equal(t, 10, got[1].PromptTokens)
	require.True(t, now.Add(-time.Minute).Equal(got[1].ReceivedAt))
	require.Len(t, got[1].Attempts, 2)
	require.Equal(t, AttemptRecord{Seq: 1, Target: "a/m", KeyName: "k1", Class: "rate_limited", Duration: 10 * time.Millisecond}, got[1].Attempts[0])

	errs, err := s.ListRequests(context.Background(), RequestFilter{ErrorsOnly: true})
	require.NoError(t, err)
	require.Len(t, errs, 1)
	require.Equal(t, "req_2", errs[0].ID)

	byRoute, err := s.ListRequests(context.Background(), RequestFilter{Route: "nope"})
	require.NoError(t, err)
	require.Empty(t, byRoute)

	since, err := s.ListRequests(context.Background(), RequestFilter{Since: now.Add(-30 * time.Second), Limit: 1})
	require.NoError(t, err)
	require.Len(t, since, 1)
}

func TestUsageDailyAggregates(t *testing.T) {
	s := openTemp(t)
	day := time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)
	require.NoError(t, s.insert(rec("r1", day, "b/m", 200)))
	require.NoError(t, s.insert(rec("r2", day.Add(time.Hour), "b/m", 200)))
	require.NoError(t, s.insert(rec("r3", day.Add(24*time.Hour), "c/x", 200)))
	require.NoError(t, s.insert(rec("r4", day, "b/m", 503))) // failures are not usage

	rows, err := s.UsageDaily(context.Background(), day.Add(-time.Hour))
	require.NoError(t, err)
	require.Equal(t, []UsageRow{
		{Day: "2026-12-18", Provider: "b", Model: "m", PromptTokens: 20, CompletionTokens: 10},
		{Day: "2026-12-19", Provider: "c", Model: "x", PromptTokens: 10, CompletionTokens: 5},
	}, rows)
}

func TestPrune(t *testing.T) {
	s := openTemp(t)
	now := time.Now().UTC()
	require.NoError(t, s.insert(rec("old", now.Add(-40*24*time.Hour), "b/m", 200)))
	require.NoError(t, s.insert(rec("new", now.Add(-time.Hour), "b/m", 200)))
	require.NoError(t, s.Prune(context.Background(), 30*24*time.Hour))
	got, err := s.ListRequests(context.Background(), RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, "new", got[0].ID)
	var n int
	require.NoError(t, s.db.QueryRow(`SELECT COUNT(*) FROM attempts WHERE request_id='old'`).Scan(&n))
	require.Zero(t, n)
	// usage_daily is permanent
	rows, err := s.UsageDaily(context.Background(), now.Add(-60*24*time.Hour))
	require.NoError(t, err)
	require.Len(t, rows, 2)
}

func TestRecorderDropsWhenFull(t *testing.T) {
	s := openTemp(t)
	var buf syncBuf
	r := newRecorder(s, slog.New(slog.NewTextHandler(&buf, nil)), false) // writer not started
	done := make(chan struct{})
	go func() {
		for i := 0; i < 2000; i++ {
			r.Record(rec(fmt.Sprint("x", i), time.Now(), "b/m", 200))
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Record blocked")
	}
	require.Len(t, r.ch, queueSize)
	require.Equal(t, 1, strings.Count(buf.String(), "level=WARN"), "one warning per rate-limit window")
	r.start()
	require.NoError(t, r.Close())
}

func TestRecorderCloseFlushes(t *testing.T) {
	s := openTemp(t)
	r := NewRecorder(s, slog.New(slog.DiscardHandler))
	for i := 0; i < 50; i++ {
		r.Record(rec("id"+string(rune('A'+i)), time.Now(), "b/m", 200))
	}
	require.NoError(t, r.Close())
	got, err := s.ListRequests(context.Background(), RequestFilter{Limit: 100})
	require.NoError(t, err)
	require.Len(t, got, 50)
	r.Record(rec("late", time.Now(), "b/m", 200)) // after Close: no panic
	require.NoError(t, r.Close())                 // idempotent
}

type syncBuf struct {
	mu sync.Mutex
	b  strings.Builder
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestRecorderPruneRunsOnWriter(t *testing.T) {
	s := openTemp(t)
	now := time.Now().UTC()
	require.NoError(t, s.insert(rec("old", now.Add(-40*24*time.Hour), "b/m", 200)))
	r := newRecorder(s, slog.New(slog.DiscardHandler), false)
	r.Record(rec("new", now, "b/m", 200))
	r.Prune(30 * 24 * time.Hour)
	// Nothing runs until the writer starts: Prune is queued, not executed inline.
	got, err := s.ListRequests(context.Background(), RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, "old", got[0].ID)
	r.start()
	require.NoError(t, r.Close())
	got, err = s.ListRequests(context.Background(), RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, "new", got[0].ID)
}

func TestGetRequest(t *testing.T) {
	s := openTemp(t)
	require.NoError(t, s.insert(rec("req_1", time.Now().UTC(), "b/m", 200)))
	got, ok, err := s.GetRequest(context.Background(), "req_1")
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, "req_1", got.ID)
	require.Len(t, got.Attempts, 2)
	_, ok, err = s.GetRequest(context.Background(), "nope")
	require.NoError(t, err)
	require.False(t, ok)
}
