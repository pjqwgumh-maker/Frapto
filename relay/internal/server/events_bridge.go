// SPDX-License-Identifier: Apache-2.0
package server

import (
	"log/slog"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// EventBridge turns what the Relay does into events on the hub. Its methods
// are called from the Recorder's writer goroutine and from the config
// Manager's reload path, never from a request's own goroutine, and none of
// them blocks (Hub.Publish does not). Events carry no prompts, bodies, key
// values, URLs or error messages.
type EventBridge struct {
	hub   *events.Hub
	media *media.Store
	log   *slog.Logger
}

// NewEventBridge returns a bridge publishing to h. m (may be nil) is the media
// store, which job events need to name outputs.
func NewEventBridge(h *events.Hub, m *media.Store, log *slog.Logger) *EventBridge {
	if log == nil {
		log = slog.Default()
	}
	return &EventBridge{hub: h, media: m, log: log}
}

// RequestRecorded announces a request whose row is stored (it is the
// Recorder's observer): request.completed with the same JSON as /logs/{id}.
func (b *EventBridge) RequestRecorded(rec store.RequestRecord) {
	if b.hub.Subscribers() == 0 {
		b.hub.Publish(events.RequestCompleted, nil) // keeps the numbering; builds nothing
		return
	}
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
