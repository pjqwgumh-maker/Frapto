// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

const (
	queueSize    = 1024
	warnInterval = time.Minute
)

// op is one queued unit of work for the writer goroutine: a request to
// insert, a provider's synced model list to store, or (both nil) a prune of
// rows older than keep.
type op struct {
	rec    *RequestRecord
	models *ProviderModels
	keep   time.Duration
}

// Recorder queues request records and writes them from a single goroutine.
// Record never blocks the caller.
type Recorder struct {
	s   *Store
	log *slog.Logger
	ch  chan op

	mu      sync.RWMutex // guards closed, started and sends on ch
	closed  bool
	started bool
	done    chan struct{}

	warnMu   sync.Mutex
	lastWarn time.Time
}

// NewRecorder starts the writer goroutine.
func NewRecorder(s *Store, log *slog.Logger) *Recorder {
	return newRecorder(s, log, true)
}

func newRecorder(s *Store, log *slog.Logger, start bool) *Recorder {
	if log == nil {
		log = slog.Default()
	}
	r := &Recorder{s: s, log: log, ch: make(chan op, queueSize), done: make(chan struct{})}
	if start {
		r.start()
	}
	return r
}

func (r *Recorder) start() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.startLocked()
}

func (r *Recorder) startLocked() {
	if r.started {
		return
	}
	r.started = true
	go r.run()
}

func (r *Recorder) run() {
	defer close(r.done)
	for o := range r.ch {
		if o.models != nil {
			if err := r.s.ReplaceModels(context.Background(), *o.models); err != nil {
				r.log.Warn("store synced models failed", "provider", o.models.Provider, "error", err)
			}
			continue
		}
		if o.rec == nil {
			if err := r.s.Prune(context.Background(), o.keep); err != nil {
				r.log.Warn("prune request log failed", "error", err)
			}
			continue
		}
		if err := r.s.insert(*o.rec); err != nil {
			r.log.Warn("record request failed", "request_id", o.rec.ID, "error", err)
		}
	}
}

// Record queues rec. If the queue is full (or the recorder is closed) the
// record is dropped; a warning is logged at most once a minute.
func (r *Recorder) Record(rec RequestRecord) { r.enqueue(op{rec: &rec}) }

// Prune queues deletion of requests and attempts older than keep, run by the
// writer goroutine so the database has a single writer. Like Record it never
// blocks and is dropped if the queue is full (the next call retries).
func (r *Recorder) Prune(keep time.Duration) { r.enqueue(op{keep: keep}) }

// ReplaceModels queues storing pm as the provider's synced model list. Like
// Record it never blocks and is dropped if the queue is full.
func (r *Recorder) ReplaceModels(pm ProviderModels) { r.enqueue(op{models: &pm}) }

func (r *Recorder) enqueue(o op) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.closed {
		return
	}
	select {
	case r.ch <- o:
	default:
		r.warnDropped()
	}
}

func (r *Recorder) warnDropped() {
	r.warnMu.Lock()
	defer r.warnMu.Unlock()
	if now := time.Now(); now.Sub(r.lastWarn) >= warnInterval {
		r.lastWarn = now
		r.log.Warn("request log queue full; dropping records")
	}
}

// Close stops accepting records, writes the queued ones and returns.
// It is safe to call more than once.
func (r *Recorder) Close() error {
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		close(r.ch)
	}
	r.startLocked() // drain even if the writer was never started
	r.mu.Unlock()
	<-r.done
	return nil
}
