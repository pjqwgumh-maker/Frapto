// SPDX-License-Identifier: Apache-2.0

// Package server is the Relay's HTTP API: auth, Host/Origin checks,
// /v1/chat/completions, /v1/messages (Anthropic-compatible), /v1/models
// /admin/v1/health and the authenticated admin API (admin.go).
package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/jobs"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// MaxBodyBytes is the largest accepted request body (32 MiB).
const MaxBodyBytes = 32 << 20

// Options configures the HTTP handler.
type Options struct {
	Token string
	// TokenSource, if set, returns the current token and takes precedence
	// over Token (serve reloads it on SIGHUP after `token rotate`).
	TokenSource func() string
	Port        int
	Store       *config.Store
	Router      *router.Router
	Log         *slog.Logger
	// Recorder logs finished requests; nil disables recording.
	Recorder *store.Recorder
	// Models supplies synced provider models for /v1/models; nil lists none.
	Models ModelSource
	// Catalog prices recorded requests; nil records cost 0.
	Catalog *catalog.Catalog
	// DB serves /admin/v1/logs and /usage; nil answers 503 not_available.
	// (Named DB because Store is the config store.)
	DB *store.Store
	// Tracker and Breaker serve /admin/v1/health?deep=true; a nil Tracker
	// answers 503, a nil Breaker reports every target closed.
	Tracker *health.Tracker
	Breaker *health.Breaker
	// Syncer serves /admin/v1/models and models:sync; nil answers 503.
	Syncer *catalog.Syncer
	// Media stores generated images and serves /frapto/v1/files; nil makes
	// image generation and file serving answer 503 media_not_configured.
	Media *media.Store
	// Jobs runs video jobs and serves /frapto/v1/videos and /frapto/v1/jobs;
	// nil answers 503 not_available.
	Jobs *jobs.Manager
	// Config is the one writer of the config file; it serves /admin/v1/config
	// (nil answers 503 not_available).
	Config *config.Manager
	// Authenticate maps a bearer token to the principal it stands for. Nil
	// means the Relay's own token (Token / TokenSource), which holds every
	// scope (spec §4.4: client keys, with narrower scopes, come later).
	Authenticate func(token string) (Principal, bool)
	// Probe runs the connectivity checks behind the :test endpoints (nil
	// answers 503 not_available). Secrets resolves key references to warn
	// about ones that do not resolve yet (nil: no such warning).
	Probe   *probe.Prober
	Secrets SecretStore
	// StartedAt and Mode ("daemon", "embedded") describe this Relay process
	// for the status the admin API reports.
	StartedAt time.Time
	Mode      string
	// Subscribers reports how many event-stream clients are connected, for
	// the deep health; nil means none.
	Subscribers func() int
	// Events is the hub behind /admin/v1/events (nil answers 503
	// not_available). The caller publishes to it (EventBridge) and closes it.
	Events *events.Hub
	// Monitor is poked when a key is enabled, disabled or replaced, so the
	// key.state_changed event follows at once (nil: nothing to poke).
	Monitor *HealthMonitor
}

// SecretStore is the key storage the /keys endpoints use (secrets.Resolver
// implements it; a test can wrap it).
type SecretStore interface {
	Store(name, value string) (secrets.Ref, error)
	Delete(name string) error
	List() ([]string, error)
	Backend(name string) secrets.Backend
	Resolve(ref secrets.Ref) (secrets.Secret, error)
	Has(ref secrets.Ref) bool
}

// ModelSource lists synced models (catalog.Syncer implements it).
type ModelSource interface {
	Models(ctx context.Context) ([]catalog.SyncedModel, error)
}

type server struct {
	Options
	syncs flight // one models:sync at a time
	// keychainSlots bounds the key operations that may be stuck on the OS
	// keychain at once; keyWrite serialises stores and deletes (a name is
	// checked, then written); keyState serialises the disabled flag, which lives
	// in the database and the Tracker.
	keychainSlots chan struct{}
	keyWrite      sync.Mutex
	keyState      sync.Mutex
}

// New returns the Relay's HTTP handler.
func New(o Options) http.Handler {
	if o.Log == nil {
		o.Log = slog.Default()
	}
	s := &server{Options: o, keychainSlots: make(chan struct{}, keychainSlotCount)}
	r := chi.NewRouter()
	r.Use(s.checkHost, s.checkOrigin, s.limitBody)
	r.Get("/admin/v1/health", s.health)
	r.Group(func(r chi.Router) {
		r.Use(s.requireToken)
		r.Post("/v1/chat/completions", s.chat)
		r.Get("/v1/models", s.models)
		r.Post("/frapto/v1/search", s.search)
		r.Post("/v1/images/generations", s.images)
		r.Get("/frapto/v1/files/{id}", s.file)
		r.Post("/frapto/v1/videos", s.videos)
		r.Post("/frapto/v1/videos:estimate", s.videoEstimate)
		r.Get("/frapto/v1/jobs", s.jobList)
		r.Get("/frapto/v1/jobs/{id}", s.jobGet)
		r.Post("/frapto/v1/jobs/{id}:cancel", s.jobCancel)
	})
	// Every /admin/v1 route except the shallow health check lives in this
	// group: token, then the admin scope. TestAdminRoutesRequireAdminScope
	// walks the router and fails for a route registered outside it.
	s.adminGroup(r, s.adminRoutes)
	r.With(s.requireMessagesToken).Post("/v1/messages", s.messages)
	return r
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

type apiError struct {
	Type     string           `json:"type"`
	Message  string           `json:"message,omitempty"`
	Attempts []attemptInfo    `json:"attempts,omitempty"`
	Problems []config.Problem `json:"problems,omitempty"`
}

type attemptInfo struct {
	Target string `json:"target"`
	Class  string `json:"class"`
}

func writeError(w http.ResponseWriter, status int, e apiError) {
	writeJSON(w, status, map[string]apiError{"error": e})
}
