// SPDX-License-Identifier: Apache-2.0
package store

import (
	"log/slog"
	"sync"
	"time"
)

const (
	queueSize    = 1024
	warnInterval = time.Minute
)

// Recorder queues request records and writes them from a single goroutine.
// Record never blocks the caller.
type Recorder struct {
	s   *Store
	log *slog.Logger
	ch  chan RequestRecord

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
	r := &Recorder{s: s, log: log, ch: make(chan RequestRecord, queueSize), done: make(chan struct{})}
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
	for rec := range r.ch {
		if err := r.s.insert(rec); err != nil {
			r.log.Warn("record request failed", "request_id", rec.ID, "error", err)
		}
	}
}

// Record queues rec. If the queue is full (or the recorder is closed) the
// record is dropped; a warning is logged at most once a minute.
func (r *Recorder) Record(rec RequestRecord) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if r.closed {
		return
	}
	select {
	case r.ch <- rec:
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
