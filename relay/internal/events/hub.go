// SPDX-License-Identifier: Apache-2.0

// Package events is the Relay's in-process event hub: a non-blocking fan-out
// of what happened (requests finished, keys and breakers changed, the config
// reloaded, jobs updated) to the admin WebSocket (/admin/v1/events).
//
// Publish never blocks its caller. A subscriber that does not keep up is
// dropped instead of slowing anything down: its channel is closed and Dropped
// reports why. Nothing is replayed; a client that reconnects reads the current
// state over REST.
package events

import (
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"time"
)

// Type names an event on the wire.
type Type string

// The events a client can subscribe to.
const (
	RequestCompleted Type = "request.completed"
	KeyStateChanged  Type = "key.state_changed"
	BreakerChanged   Type = "breaker.changed"
	ConfigReloaded   Type = "config.reloaded"
	JobUpdated       Type = "job.updated"
)

// Valid reports whether t is one of the event types.
func (t Type) Valid() bool {
	switch t {
	case RequestCompleted, KeyStateChanged, BreakerChanged, ConfigReloaded, JobUpdated:
		return true
	}
	return false
}

// Event is one message on the stream.
type Event struct {
	Seq  uint64          `json:"seq"`
	Type Type            `json:"type"`
	Time time.Time       `json:"ts"`
	Data json.RawMessage `json:"data"`
}

// Options configures a Hub.
type Options struct {
	Buffer         int // events queued per subscriber before it is dropped (default 256)
	MaxSubscribers int // concurrent subscribers (default 16)
	Now            func() time.Time
}

const (
	defaultBuffer         = 256
	defaultMaxSubscribers = 16
)

var (
	// ErrTooManySubscribers is returned by Subscribe at the subscriber limit.
	ErrTooManySubscribers = errors.New("too many event subscribers")
	// ErrClosed is returned by Subscribe after Close.
	ErrClosed = errors.New("event hub closed")
)

// Hub fans events out to subscribers.
type Hub struct {
	o      Options
	n      atomic.Int64 // subscribers; lets Publish skip all work when it is 0
	seq    atomic.Uint64
	mu     sync.Mutex
	subs   map[*Subscription]struct{}
	closed bool
}

// NewHub returns an empty hub.
func NewHub(o Options) *Hub {
	if o.Buffer <= 0 {
		o.Buffer = defaultBuffer
	}
	if o.MaxSubscribers <= 0 {
		o.MaxSubscribers = defaultMaxSubscribers
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return &Hub{o: o, subs: map[*Subscription]struct{}{}}
}

// Subscription is one consumer's view of the stream. Read events from C until
// it is closed, then ask Dropped and Reason why.
type Subscription struct {
	C <-chan Event

	h        *Hub
	ch       chan Event
	types    map[Type]bool // nil: every type
	startSeq uint64

	// guarded by h.mu
	closed bool
	reason string
	// dropped is set before ch is closed.
	dropped atomic.Bool
}

// Dropped reports that the subscriber was cut off for being too slow.
func (s *Subscription) Dropped() bool { return s.dropped.Load() }

// Reason is the reason given to CloseAll that closed the subscription ("" for
// a drop, a Close of the hub or of the subscription).
func (s *Subscription) Reason() string {
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	return s.reason
}

// Ended reports that the hub ended the subscription (dropped, CloseAll or
// Close). Events still buffered on C then belong to a connection that must
// not be served any more.
func (s *Subscription) Ended() bool {
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	return s.closed
}

// StartSeq is the sequence number of the last event published before the
// subscription began; every event on C is newer.
func (s *Subscription) StartSeq() uint64 { return s.startSeq }

// Close ends the subscription. It is safe to call more than once and after the
// hub closed.
func (s *Subscription) Close() {
	h := s.h
	h.mu.Lock()
	defer h.mu.Unlock()
	h.removeLocked(s, "")
}

func (h *Hub) removeLocked(s *Subscription, reason string) {
	if s.closed {
		return
	}
	s.closed = true
	s.reason = reason
	delete(h.subs, s)
	h.n.Add(-1)
	close(s.ch)
}

// Subscribe starts a subscription to the given types (all of them if none).
func (h *Hub) Subscribe(types ...Type) (*Subscription, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, ErrClosed
	}
	if len(h.subs) >= h.o.MaxSubscribers {
		return nil, ErrTooManySubscribers
	}
	ch := make(chan Event, h.o.Buffer)
	s := &Subscription{C: ch, h: h, ch: ch, startSeq: h.seq.Load()}
	if len(types) > 0 {
		s.types = make(map[Type]bool, len(types))
		for _, t := range types {
			s.types[t] = true
		}
	}
	h.subs[s] = struct{}{}
	h.n.Add(1)
	return s, nil
}

// Publish delivers an event to every subscriber of its type. It never blocks:
// a subscriber whose buffer is full is dropped. With no subscribers it does
// nothing but number the event, and data is not even marshalled. A value that
// cannot be marshalled is not delivered.
func (h *Hub) Publish(t Type, data any) {
	if h.n.Load() == 0 {
		h.seq.Add(1)
		return
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	ev := Event{Seq: h.seq.Add(1), Type: t, Time: h.o.Now().UTC(), Data: raw}
	for s := range h.subs {
		if s.types != nil && !s.types[t] {
			continue
		}
		select {
		case s.ch <- ev:
		default:
			s.dropped.Store(true)
			h.removeLocked(s, "")
		}
	}
}

// Seq is the sequence number of the latest event.
func (h *Hub) Seq() uint64 { return h.seq.Load() }

// Subscribers reports how many subscriptions are open.
func (h *Hub) Subscribers() int { return int(h.n.Load()) }

// CloseAll ends every subscription; each can read reason with Reason. The hub
// keeps accepting new subscribers (token rotation: clients reconnect with the
// new token).
func (h *Hub) CloseAll(reason string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for s := range h.subs {
		h.removeLocked(s, reason)
	}
}

// Close ends every subscription and makes Publish and Subscribe do nothing.
func (h *Hub) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	for s := range h.subs {
		h.removeLocked(s, "")
	}
}
