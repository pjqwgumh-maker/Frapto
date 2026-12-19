// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
	"github.com/pjqwgumh-maker/frapto/relay/internal/version"
)

const (
	defaultLogsLimit = 100
	maxLogsLimit     = 1000
	defaultUsageDays = 7 * 24 * time.Hour
)

// adminRoutes mounts the admin API. It is called inside adminGroup: the token
// and the admin scope are already checked.
func (s *server) adminRoutes(r chi.Router) {
	s.configRoutes(r)
	s.providerRoutes(r)
	s.keyRoutes(r)
	r.Get("/admin/v1/logs", s.adminLogs)
	r.Get("/admin/v1/logs/{id}", s.adminLog)
	r.Get("/admin/v1/usage", s.adminUsage)
	r.Get("/admin/v1/models", s.adminModels)
	r.Post("/admin/v1/models:sync", s.adminModelsSync)
	r.Post("/admin/v1/routes/{name}:simulate", s.adminSimulate)
}

func notAvailable(w http.ResponseWriter, what string) {
	writeError(w, http.StatusServiceUnavailable, apiError{Type: "not_available", Message: what + " is not available"})
}

func badQuery(w http.ResponseWriter, msg string) {
	writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: msg})
}

type keyHealth struct {
	State string     `json:"state"`
	Until *time.Time `json:"until,omitempty"`
}

// deepHealth reports circuit state per target and health per key. Keys are
// named "<provider>/<key name>"; values and references are never included.
func (s *server) deepHealth(w http.ResponseWriter, _ *http.Request) {
	if s.Tracker == nil {
		notAvailable(w, "health tracking")
		return
	}
	c := s.Store.Current()
	targets := map[string]string{}
	for _, rt := range c.Routes {
		for _, t := range rt.Targets {
			targets[t.Model] = string(health.BreakerClosed)
		}
	}
	if s.Breaker != nil {
		for t := range targets {
			targets[t] = string(s.Breaker.State(t))
		}
		for t := range s.Breaker.Snapshot() {
			targets[t] = string(s.Breaker.State(t))
		}
	}
	keys := map[string]keyHealth{}
	for _, p := range c.Providers {
		for _, ref := range p.Keys {
			pr, err := secrets.ParseRef(ref)
			if err != nil {
				continue
			}
			st, until := s.Tracker.State(health.KeyID(p.ID + "/" + ref))
			kh := keyHealth{State: string(st)}
			if !until.IsZero() {
				u := until.UTC()
				kh.Until = &u
			}
			keys[p.ID+"/"+pr.Name] = kh
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"status": "ok", "version": version.Version, "targets": targets, "keys": keys,
	})
}

// maxSinceDays bounds "<N>d" so that N days cannot overflow a Duration.
const maxSinceDays = 3650

// parseSince accepts "<N>d", a Go duration ("1h30m", both meaning that long
// ago) or an RFC 3339 time. Empty returns def.
func parseSince(v string, def time.Time) (time.Time, error) {
	if v == "" {
		return def, nil
	}
	if n, ok := strings.CutSuffix(v, "d"); ok {
		days, err := strconv.Atoi(n)
		if err == nil && days > maxSinceDays {
			return time.Time{}, fmt.Errorf("since must be at most %dd", maxSinceDays)
		}
		if err == nil && days >= 0 {
			return time.Now().UTC().Add(-time.Duration(days) * 24 * time.Hour), nil
		}
	}
	if d, err := time.ParseDuration(v); err == nil && d >= 0 {
		return time.Now().UTC().Add(-d), nil
	}
	if t, err := time.Parse(time.RFC3339, v); err == nil {
		return t.UTC(), nil
	}
	return time.Time{}, errors.New("since must be like 7d, 1h or an RFC 3339 time")
}

type attemptJSON struct {
	Seq        int    `json:"seq"`
	Target     string `json:"target"`
	KeyName    string `json:"key_name"`
	Class      string `json:"class,omitempty"`
	DurationMS int64  `json:"duration_ms"`
}

type requestJSON struct {
	ID               string        `json:"id"`
	ReceivedAt       time.Time     `json:"received_at"`
	Client           string        `json:"client"`
	Route            string        `json:"route"`
	Target           string        `json:"target"`
	Status           int           `json:"status"`
	Class            string        `json:"class,omitempty"`
	LatencyMS        int64         `json:"latency_ms"`
	TTFTMS           int64         `json:"ttft_ms"`
	PromptTokens     int           `json:"prompt_tokens"`
	CompletionTokens int           `json:"completion_tokens"`
	UsageEstimated   bool          `json:"usage_estimated"`
	CostUSD          float64       `json:"cost_usd"`
	Attempts         []attemptJSON `json:"attempts"`
}

func toRequestJSON(r store.RequestRecord) requestJSON {
	out := requestJSON{
		ID: r.ID, ReceivedAt: r.ReceivedAt, Client: r.Client, Route: r.Route, Target: r.Target,
		Status: r.Status, Class: r.Class, LatencyMS: r.Latency.Milliseconds(), TTFTMS: r.TTFT.Milliseconds(),
		PromptTokens: r.PromptTokens, CompletionTokens: r.CompletionTokens, UsageEstimated: r.UsageEstimated,
		CostUSD: r.CostUSD, Attempts: []attemptJSON{},
	}
	for _, a := range r.Attempts {
		out.Attempts = append(out.Attempts, attemptJSON{
			Seq: a.Seq, Target: a.Target, KeyName: a.KeyName, Class: a.Class, DurationMS: a.Duration.Milliseconds(),
		})
	}
	return out
}

func (s *server) adminLogs(w http.ResponseWriter, r *http.Request) {
	if s.DB == nil {
		notAvailable(w, "the request log")
		return
	}
	q := r.URL.Query()
	f := store.RequestFilter{Route: q.Get("route"), Limit: defaultLogsLimit}
	var err error
	if f.Since, err = parseSince(q.Get("since"), time.Time{}); err != nil {
		badQuery(w, err.Error())
		return
	}
	if v := q.Get("errors"); v != "" {
		if f.ErrorsOnly, err = strconv.ParseBool(v); err != nil {
			badQuery(w, "errors must be a boolean")
			return
		}
	}
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			badQuery(w, "limit must be a positive integer")
			return
		}
		f.Limit = min(n, maxLogsLimit)
	}
	recs, err := s.DB.ListRequests(r.Context(), f)
	if err != nil {
		s.Log.Error("list requests failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "internal_error"})
		return
	}
	out := make([]requestJSON, 0, len(recs))
	for _, rec := range recs {
		out = append(out, toRequestJSON(rec))
	}
	writeJSON(w, http.StatusOK, map[string]any{"requests": out})
}

func (s *server) adminLog(w http.ResponseWriter, r *http.Request) {
	if s.DB == nil {
		notAvailable(w, "the request log")
		return
	}
	rec, ok, err := s.DB.GetRequest(r.Context(), chi.URLParam(r, "id"))
	if err != nil {
		s.Log.Error("get request failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "internal_error"})
		return
	}
	if !ok {
		writeError(w, http.StatusNotFound, apiError{Type: "not_found", Message: "no such request"})
		return
	}
	writeJSON(w, http.StatusOK, toRequestJSON(rec))
}

type usageJSON struct {
	Day              string  `json:"day"`
	Provider         string  `json:"provider"`
	Model            string  `json:"model"`
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	CostUSD          float64 `json:"cost_usd"`
	// Tool is true for search, image and video spend (no tokens).
	Tool bool `json:"tool"`
}

func (s *server) adminUsage(w http.ResponseWriter, r *http.Request) {
	if s.DB == nil {
		notAvailable(w, "usage")
		return
	}
	since, err := parseSince(r.URL.Query().Get("since"), time.Now().UTC().Add(-defaultUsageDays))
	if err != nil {
		badQuery(w, err.Error())
		return
	}
	rows, err := s.DB.UsageDaily(r.Context(), since)
	if err != nil {
		s.Log.Error("usage query failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "internal_error"})
		return
	}
	out := make([]usageJSON, 0, len(rows))
	for _, u := range rows {
		out = append(out, usageJSON{Day: u.Day, Provider: u.Provider, Model: u.Model,
			PromptTokens: u.PromptTokens, CompletionTokens: u.CompletionTokens, CostUSD: u.CostUSD, Tool: u.Tool})
	}
	writeJSON(w, http.StatusOK, map[string]any{"usage": out})
}

type adminModelJSON struct {
	Provider      string    `json:"provider"`
	Model         string    `json:"model"`
	SyncedAt      time.Time `json:"synced_at"`
	Known         bool      `json:"known"`
	ContextWindow int       `json:"context_window,omitempty"`
	Tools         string    `json:"tools,omitempty"`
	Vision        bool      `json:"vision,omitempty"`
}

func (s *server) writeAdminModels(w http.ResponseWriter, r *http.Request) {
	ms, err := s.Syncer.Models(r.Context())
	if err != nil {
		s.Log.Error("list synced models failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "internal_error"})
		return
	}
	out := make([]adminModelJSON, 0, len(ms))
	for _, m := range ms {
		out = append(out, adminModelJSON{Provider: m.Provider, Model: m.Model, SyncedAt: m.SyncedAt, Known: m.Known,
			ContextWindow: m.Info.ContextWindow, Tools: m.Info.Tools, Vision: m.Info.Vision})
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": out})
}

func (s *server) adminModels(w http.ResponseWriter, r *http.Request) {
	if s.Syncer == nil {
		notAvailable(w, "model sync")
		return
	}
	s.writeAdminModels(w, r)
}

// adminModelsSync syncs every provider now, then lists the stored models.
// Providers that fail are skipped (and logged) by the Syncer.
func (s *server) adminModelsSync(w http.ResponseWriter, r *http.Request) {
	if s.Syncer == nil {
		notAvailable(w, "model sync")
		return
	}
	// Concurrent requests share one sync. The run is detached from the first
	// caller's context so that its disconnect does not fail the others.
	runSync := func() error { return s.Syncer.SyncAll(context.WithoutCancel(r.Context()), s.Store.Current()) }
	if err := s.syncs.do(r.Context(), runSync); err != nil {
		writeError(w, http.StatusServiceUnavailable, apiError{Type: "sync_failed", Message: syncErrorMessage(err)})
		return
	}
	s.writeAdminModels(w, r)
}

func (s *server) adminSimulate(w http.ResponseWriter, r *http.Request) {
	if s.Router == nil {
		notAvailable(w, "the router")
		return
	}
	name := chi.URLParam(r, "name")
	attempts, err := s.Router.Simulate(s.Store.Current(), name)
	if errors.Is(err, router.ErrUnknownModel) {
		writeError(w, http.StatusNotFound, apiError{Type: "not_found", Message: "unknown model or route"})
		return
	}
	if err != nil {
		s.Log.Debug("simulate: cannot resolve route", "route", name, "err", err)
		badQuery(w, "cannot resolve route")
		return
	}
	if attempts == nil {
		attempts = []router.PlannedAttempt{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"route": name, "attempts": attempts})
}

// syncErrorMessage is the client message for a failed model sync. SyncAll
// returns only ctx errors, but the shared flight can also fail on its own
// (errFlightPanicked), which is not an interruption.
func syncErrorMessage(err error) string {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return "model sync was interrupted"
	}
	return "model sync failed"
}
