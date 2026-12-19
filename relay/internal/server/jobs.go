// SPDX-License-Identifier: Apache-2.0
package server

import (
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/jobs"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

var jobIDRe = regexp.MustCompile(`^job_[0-9A-HJKMNP-TV-Z]{26}$`)

type jobResult struct {
	URL  string `json:"url"`
	MIME string `json:"mime"`
}

type jobError struct {
	Class   string `json:"class"`
	Message string `json:"message"`
}

// jobJSON is the body of GET /frapto/v1/jobs/{id} (and of job.updated events).
// It never carries an upstream URL or an upstream job id.
type jobJSON struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	State      string     `json:"state"`
	Progress   float64    `json:"progress"`
	Target     string     `json:"target"`
	CreatedAt  time.Time  `json:"created_at"`
	UpdatedAt  time.Time  `json:"updated_at"`
	Result     *jobResult `json:"result"`
	Error      *jobError  `json:"error"`
	EstCostUSD float64    `json:"est_cost_usd"`
}

// jobJSON renders j for the API.
func (s *server) jobJSON(j store.JobRecord) jobJSON { return jobToJSON(s.Media, j) }

// jobToJSON renders j for the API and for job.updated events: no upstream job
// id, URL or key is ever part of it. m (may be nil) names the output's type.
func jobToJSON(m *media.Store, j store.JobRecord) jobJSON {
	out := jobJSON{
		ID: j.ID, Kind: j.Kind, State: j.State, Progress: j.Progress, Target: j.Target,
		CreatedAt: j.CreatedAt, UpdatedAt: j.UpdatedAt, EstCostUSD: j.EstCostUSD,
	}
	if j.State == "succeeded" && j.FileID != "" {
		mt := "video/mp4"
		if m != nil {
			if f, t, err := m.Open(j.FileID); err == nil {
				_ = f.Close()
				mt = t
			}
		}
		out.Result = &jobResult{URL: "/frapto/v1/files/" + j.FileID, MIME: mt}
	}
	if j.State == "failed" {
		out.Error = &jobError{Class: j.ErrClass, Message: j.ErrMessage}
	}
	return out
}

func (s *server) jobsReady(w http.ResponseWriter) bool {
	if s.Jobs == nil {
		notAvailable(w, "video jobs")
		return false
	}
	return true
}

func jobNotFound(w http.ResponseWriter) {
	writeError(w, http.StatusNotFound, apiError{Type: "not_found", Message: "no such job"})
}

func (s *server) jobGet(w http.ResponseWriter, r *http.Request) {
	if !s.jobsReady(w) {
		return
	}
	id := chi.URLParam(r, "id")
	if !jobIDRe.MatchString(id) {
		jobNotFound(w)
		return
	}
	j, ok, err := s.Jobs.Get(r.Context(), id)
	if err != nil {
		s.Log.Warn("jobs: read failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "job_store_error", Message: "the job could not be read"})
		return
	}
	if !ok {
		jobNotFound(w)
		return
	}
	writeJSON(w, http.StatusOK, s.jobJSON(j))
}

const (
	defaultJobList = 50
	maxJobList     = 50
)

var jobStates = map[string]bool{"queued": true, "running": true, "succeeded": true, "failed": true, "canceled": true}

// jobList serves GET /frapto/v1/jobs: the latest jobs, newest first, optionally
// filtered by ?state=a,b. At most 50 are returned (?limit= only lowers that),
// so the response and the query stay bounded however many jobs exist.
func (s *server) jobList(w http.ResponseWriter, r *http.Request) {
	if !s.jobsReady(w) {
		return
	}
	q := r.URL.Query()
	var states []string
	if v := q.Get("state"); v != "" {
		seen := map[string]bool{}
		for _, st := range strings.Split(v, ",") {
			if seen[st] {
				continue
			}
			seen[st] = true
			if !jobStates[st] || len(seen) > len(jobStates) {
				writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "state must be a comma-separated list of queued, running, succeeded, failed, canceled"})
				return
			}
			states = append(states, st)
		}
	}
	limit := defaultJobList
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxJobList {
			writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "limit must be between 1 and 50"})
			return
		}
		limit = n
	}
	recs, err := s.Jobs.List(r.Context(), states, limit)
	if err != nil {
		s.Log.Warn("jobs: list failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "job_store_error", Message: "the jobs could not be read"})
		return
	}
	out := make([]jobJSON, 0, len(recs))
	for _, j := range recs {
		out = append(out, s.jobJSON(j))
	}
	writeJSON(w, http.StatusOK, map[string]any{"jobs": out})
}

// jobCancel stops the Relay's polling; the upstream job is not cancelled.
func (s *server) jobCancel(w http.ResponseWriter, r *http.Request) {
	if !s.jobsReady(w) {
		return
	}
	id := chi.URLParam(r, "id")
	if !jobIDRe.MatchString(id) {
		jobNotFound(w)
		return
	}
	j, err := s.Jobs.Cancel(r.Context(), id)
	switch {
	case errors.Is(err, jobs.ErrNotFound):
		jobNotFound(w)
	case err != nil:
		s.Log.Warn("jobs: cancel failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "job_store_error", Message: "the job could not be canceled"})
	default:
		writeJSON(w, http.StatusOK, s.jobJSON(j))
	}
}
