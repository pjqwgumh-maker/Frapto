// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestFlightSharesConcurrentCalls(t *testing.T) {
	var f flight
	var calls atomic.Int32
	release := make(chan struct{})
	fn := func() error {
		calls.Add(1)
		<-release
		return errors.New("shared")
	}
	var wg sync.WaitGroup
	errs := make([]error, 5)
	for i := range errs {
		wg.Add(1)
		go func() { defer wg.Done(); errs[i] = f.do(context.Background(), fn) }()
	}
	require.Eventually(t, func() bool { return calls.Load() == 1 }, time.Second, 5*time.Millisecond)
	time.Sleep(20 * time.Millisecond) // let the others join
	close(release)
	wg.Wait()
	require.Equal(t, int32(1), calls.Load())
	for _, err := range errs {
		require.EqualError(t, err, "shared")
	}
	// A later call runs fn again.
	require.Error(t, f.do(context.Background(), fn))
	require.Equal(t, int32(2), calls.Load())
}

func TestFlightWaiterHonoursContext(t *testing.T) {
	var f flight
	release := make(chan struct{})
	defer close(release)
	go func() { _ = f.do(context.Background(), func() error { <-release; return nil }) }()
	require.Eventually(t, func() bool { return f.busy() }, time.Second, 5*time.Millisecond)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	require.ErrorIs(t, f.do(ctx, func() error { return nil }), context.Canceled)
}

func TestFlightRecoversAfterPanic(t *testing.T) {
	var f flight
	require.Panics(t, func() { _ = f.do(context.Background(), func() error { panic("boom") }) })
	require.False(t, f.busy())
	require.NoError(t, f.do(context.Background(), func() error { return nil }))
}
