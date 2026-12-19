// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"fmt"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestRecorderObserverAfterInsert(t *testing.T) {
	s := openTemp(t)
	r := NewRecorder(s, slog.New(slog.DiscardHandler))
	seen := make(chan RequestRecord, 1)
	var found atomic.Bool
	r.SetObserver(func(rec RequestRecord) {
		// The row is readable by the time the observer runs.
		_, ok, err := s.GetRequest(context.Background(), rec.ID)
		found.Store(ok && err == nil)
		seen <- rec
	})
	r.Record(rec("req_obs", time.Now().UTC(), "b/m", 200))
	select {
	case got := <-seen:
		require.Equal(t, "req_obs", got.ID)
		require.Len(t, got.Attempts, 2)
	case <-time.After(2 * time.Second):
		t.Fatal("observer not called")
	}
	require.True(t, found.Load(), "GetRequest must find the row when the observer runs")
	require.NoError(t, r.Close())
}

func TestRecorderObserverPanicRecovered(t *testing.T) {
	s := openTemp(t)
	var buf syncBuf
	r := NewRecorder(s, slog.New(slog.NewTextHandler(&buf, nil)))
	var calls atomic.Int32
	r.SetObserver(func(RequestRecord) {
		calls.Add(1)
		panic("observer boom")
	})
	r.Record(rec("p1", time.Now().UTC(), "b/m", 200))
	r.Record(rec("p2", time.Now().UTC(), "b/m", 200))
	require.NoError(t, r.Close())
	require.Equal(t, int32(2), calls.Load(), "the writer survives a panicking observer")
	got, err := s.ListRequests(context.Background(), RequestFilter{Limit: 10})
	require.NoError(t, err)
	require.Len(t, got, 2)
	require.Contains(t, buf.String(), "level=WARN")
	require.NotContains(t, buf.String(), "boom", "the panic value is not logged")
}

func TestRecorderObserverNotCalledOnDrop(t *testing.T) {
	s := openTemp(t)
	r := newRecorder(s, slog.New(slog.DiscardHandler), false)
	var calls atomic.Int32
	r.SetObserver(func(RequestRecord) { calls.Add(1) })
	for i := 0; i < queueSize+500; i++ {
		r.Record(rec(fmt.Sprint("x", i), time.Now().UTC(), "b/m", 200))
	}
	r.start()
	require.NoError(t, r.Close())
	require.Equal(t, int32(queueSize), calls.Load(), "dropped records are never observed")
}

func TestRecorderObserverNotCalledOnInsertFailure(t *testing.T) {
	s := openTemp(t)
	r := newRecorder(s, slog.New(slog.DiscardHandler), false)
	var calls atomic.Int32
	r.SetObserver(func(RequestRecord) { calls.Add(1) })
	require.NoError(t, s.insert(rec("dup", time.Now().UTC(), "b/m", 200)))
	r.Record(rec("dup", time.Now().UTC(), "b/m", 200)) // primary key conflict
	r.start()
	require.NoError(t, r.Close())
	require.Zero(t, calls.Load())
}

func TestRecorderWithoutObserver(t *testing.T) {
	s := openTemp(t)
	r := NewRecorder(s, nil)
	r.Record(rec("n1", time.Now().UTC(), "b/m", 200))
	require.NoError(t, r.Close())
}
