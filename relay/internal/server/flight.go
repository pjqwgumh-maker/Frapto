// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"sync"
)

// flight runs at most one call of a function at a time; callers that arrive
// while it runs wait for it and share its result.
type flight struct {
	mu   sync.Mutex
	call *flightCall
}

type flightCall struct {
	done chan struct{}
	err  error
}

// do runs fn, or joins the run already in flight. A waiting caller returns
// ctx.Err() if ctx ends first; the run itself goes on.
func (f *flight) do(ctx context.Context, fn func() error) error {
	f.mu.Lock()
	c := f.call
	if c == nil {
		c = &flightCall{done: make(chan struct{})}
		f.call = c
		f.mu.Unlock()
		c.err = fn()
		f.mu.Lock()
		f.call = nil
		f.mu.Unlock()
		close(c.done)
		return c.err
	}
	f.mu.Unlock()
	select {
	case <-c.done:
		return c.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (f *flight) busy() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.call != nil
}
