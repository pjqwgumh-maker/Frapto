// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// EventBridge turns what the Relay does into events on the hub. Its methods
// are called from the Recorder's writer goroutine and from the config
// Manager's reload path, never from a request's own goroutine, and none of
// them blocks (Hub.Publish does not). Events carry no prompts, bodies, key
// values or URLs. A job.updated event is the same object as GET
// /frapto/v1/jobs/{id}, so a failed job carries error.message (URL-stripped,
// capped at 200 bytes when stored), exactly as that endpoint does.
type EventBridge struct {
	hub   *events.Hub
	media *media.Store
	log   *slog.Logger

	mu        sync.Mutex
	pending   map[string]pendingJob
	published map[string]publishedJob
	order     []string // published ids, oldest first
	n         uint64
	wake      chan struct{}
}

// NewEventBridge returns a bridge publishing to h. m (may be nil) is the media
// store, which job events need to name outputs.
func NewEventBridge(h *events.Hub, m *media.Store, log *slog.Logger) *EventBridge {
	if log == nil {
		log = slog.Default()
	}
	return &EventBridge{
		hub: h, media: m, log: log,
		pending: map[string]pendingJob{}, published: map[string]publishedJob{}, wake: make(chan struct{}, 1),
	}
}

// RequestRecorded announces a request whose row is stored (it is the
// Recorder's observer): request.completed with the same JSON as /logs/{id}.
func (b *EventBridge) RequestRecorded(rec store.RequestRecord) {
	b.hub.Publish(events.RequestCompleted, RequestJSONOf(rec))
}

type configReloadedData struct {
	OK       bool             `json:"ok"`
	Source   string           `json:"source"`
	ETag     string           `json:"etag"`
	Problems []config.Problem `json:"problems,omitempty"`
}

// ConfigReloaded announces a reload (it is a Manager.OnReload hook). A failed
// reload carries its problems, which hold paths and messages but no values
// (config.ScrubbedProblems).
func (b *EventBridge) ConfigReloaded(ev config.ReloadEvent) {
	d := configReloadedData{OK: ev.Err == nil, Source: ev.Source, ETag: ev.ETag}
	if ev.Err != nil {
		d.Problems = config.ScrubbedProblems(ev.Err)
	}
	b.hub.Publish(events.ConfigReloaded, d)
}

// Job events. OnUpdate of the job manager calls JobUpdated from a poller
// goroutine, so it must return at once: it only files the newest state of the
// job in a bounded map, and Run (its own goroutine) publishes from there.
// Updates of one job are coalesced, and because updates can reach us out of
// order (a poller and a cancel write at nearly the same time), a job's events
// follow its UpdatedAt and never leave a terminal state.
const (
	maxPendingJobs   = 1024
	maxPublishedJobs = 4096
)

type pendingJob struct {
	rec store.JobRecord
	n   uint64 // arrival order, to drop the oldest
}

type publishedJob struct {
	at       time.Time
	terminal bool
}

func terminalJob(state string) bool {
	return state == "succeeded" || state == "failed" || state == "canceled"
}

// JobUpdated records j as the job's latest state. It never blocks and never
// calls the hub.
func (b *EventBridge) JobUpdated(j store.JobRecord) {
	b.mu.Lock()
	if p, ok := b.published[j.ID]; ok {
		if !j.UpdatedAt.After(p.at) || (p.terminal && !terminalJob(j.State)) {
			b.mu.Unlock()
			return
		}
	}
	if e, ok := b.pending[j.ID]; ok {
		et, nt := terminalJob(e.rec.State), terminalJob(j.State)
		switch {
		case et && !nt:
			b.mu.Unlock()
			return
		case j.UpdatedAt.Before(e.rec.UpdatedAt):
			b.mu.Unlock()
			return
		case j.UpdatedAt.Equal(e.rec.UpdatedAt) && (!nt || et):
			b.mu.Unlock()
			return
		}
	} else if len(b.pending) >= maxPendingJobs {
		b.dropOldestLocked()
	}
	b.n++
	b.pending[j.ID] = pendingJob{rec: j, n: b.n}
	b.mu.Unlock()
	select {
	case b.wake <- struct{}{}:
	default:
	}
}

// dropOldestLocked makes room for one more pending job: the oldest that is not
// finished goes first, a finished one only when nothing else is left.
func (b *EventBridge) dropOldestLocked() {
	var victim string
	var oldest uint64
	for pass := 0; pass < 2 && victim == ""; pass++ {
		for id, e := range b.pending {
			if pass == 0 && terminalJob(e.rec.State) {
				continue
			}
			if victim == "" || e.n < oldest {
				victim, oldest = id, e.n
			}
		}
	}
	delete(b.pending, victim)
}

// Run publishes the pending job states as job.updated until ctx is done.
func (b *EventBridge) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-b.wake:
		}
		for _, j := range b.take() {
			if ctx.Err() != nil {
				return
			}
			b.hub.Publish(events.JobUpdated, jobToJSON(b.media, j))
		}
	}
}

// take empties pending, oldest update first, and notes what is about to be
// published so that nothing older follows it.
func (b *EventBridge) take() []store.JobRecord {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]store.JobRecord, 0, len(b.pending))
	for id, e := range b.pending {
		out = append(out, e.rec)
		delete(b.pending, id)
	}
	sort.Slice(out, func(i, k int) bool {
		if !out[i].UpdatedAt.Equal(out[k].UpdatedAt) {
			return out[i].UpdatedAt.Before(out[k].UpdatedAt)
		}
		return out[i].ID < out[k].ID
	})
	for _, j := range out {
		if _, ok := b.published[j.ID]; !ok {
			b.order = append(b.order, j.ID)
		}
		b.published[j.ID] = publishedJob{at: j.UpdatedAt, terminal: terminalJob(j.State)}
	}
	for len(b.order) > maxPublishedJobs {
		delete(b.published, b.order[0])
		b.order = b.order[1:]
	}
	return out
}
