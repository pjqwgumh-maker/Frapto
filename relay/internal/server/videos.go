// SPDX-License-Identifier: Apache-2.0
package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/jobs"
)

const (
	defaultVideoSeconds = 5
	maxVideoSeconds     = 300
	defaultAspectRatio  = "16:9"
)

var aspectRe = regexp.MustCompile(`^[0-9]{1,3}:[0-9]{1,3}$`)

type videoRequest struct {
	Prompt      string   `json:"prompt"`
	Model       string   `json:"model"`
	Route       string   `json:"route"`
	DurationSec *int     `json:"duration_sec"`
	AspectRatio string   `json:"aspect_ratio"`
	Resolution  string   `json:"resolution"`
	MaxCostUSD  *float64 `json:"max_cost_usd"`
}

func (s *server) videos(w http.ResponseWriter, r *http.Request) {
	rs := s.begin(w)
	rec := toolRecord(r, rs)
	if !s.jobsReady(w) {
		return
	}
	var req videoRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, apiError{Type: "request_too_large", Message: "request body exceeds 32 MiB"})
			return
		}
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "request body is not valid JSON"})
		return
	}
	dur := defaultVideoSeconds
	if req.DurationSec != nil {
		dur = *req.DurationSec
	}
	if req.AspectRatio == "" {
		req.AspectRatio = defaultAspectRatio
	}
	spec := req.Model
	if spec == "" {
		spec = req.Route
	}
	reqCap, capOK := validCap(req.MaxCostUSD)
	switch {
	case req.Prompt == "":
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "prompt is required"})
		return
	case len(req.Prompt) > maxPromptBytes:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "prompt must be at most 32 KiB"})
		return
	case dur < 1 || dur > maxVideoSeconds:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "duration_sec must be between 1 and 300"})
		return
	case !aspectRe.MatchString(req.AspectRatio):
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "aspect_ratio must look like 16:9"})
		return
	case !validQuality(req.Resolution):
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "resolution must be a token of at most 32 characters"})
		return
	case !capOK:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "max_cost_usd must be a non-negative number"})
		return
	case req.Model != "" && req.Route != "" && req.Model != req.Route:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "give either model or route, not both"})
		return
	}

	res, err := s.Jobs.Submit(r.Context(), spec, tool.VideoRequest{Prompt: req.Prompt, DurationSec: dur, AspectRatio: req.AspectRatio, Resolution: req.Resolution}, reqCap)
	if err != nil {
		var status int
		var class string
		switch {
		case errors.Is(err, jobs.ErrClosed):
			status, class = http.StatusServiceUnavailable, "shutting_down"
			writeError(w, status, apiError{Type: class, Message: "the relay is shutting down"})
		case errors.Is(err, jobs.ErrStore):
			status, class = http.StatusInternalServerError, "job_store_error"
			writeError(w, status, apiError{Type: class, Message: "the job could not be stored"})
		default:
			status, class = s.writeToolError(w, r, err)
			rec.Attempts = errAttempts(err)
		}
		rs.log.Info("videos", "status", status, "class", class, "duration", time.Since(rs.start))
		finishTool(s, rs, rec, status, class)
		return
	}
	j := res.Job
	rec.Route, rec.Target, rec.CostUSD = res.Route, j.Target, j.EstCostUSD
	setToolHeaders(w, res.Route, j.Target, nil)
	w.Header().Set("X-Frapto-Attempts", strconv.Itoa(res.Attempts))
	w.Header().Set("Location", "/frapto/v1/jobs/"+j.ID)
	writeJSON(w, http.StatusAccepted, map[string]any{
		"job_id": j.ID,
		"state":  j.State,
		"frapto": map[string]any{"target": j.Target, "attempts": res.Attempts, "route": res.Route, "est_cost_usd": j.EstCostUSD},
	})
	rs.log.Info("videos", "job", j.ID, "route", res.Route, "target", j.Target, "attempts", res.Attempts, "status", http.StatusAccepted, "duration", time.Since(rs.start))
	finishTool(s, rs, rec, http.StatusAccepted, "")
}
