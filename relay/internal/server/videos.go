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
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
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

// parsedVideo is a validated video request.
type parsedVideo struct {
	req    tool.VideoRequest
	spec   string  // model or route
	reqCap float64 // the request's max_cost_usd (0 = none)
}

// parseVideoRequest reads and validates a video request body (shared by submit
// and estimate, so the two accept exactly the same requests). On failure it has
// written the error response and returns false.
func parseVideoRequest(w http.ResponseWriter, r *http.Request) (parsedVideo, bool) {
	var req videoRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, apiError{Type: "request_too_large", Message: "request body exceeds 32 MiB"})
			return parsedVideo{}, false
		}
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "request body is not valid JSON"})
		return parsedVideo{}, false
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
		return parsedVideo{}, false
	case len(req.Prompt) > maxPromptBytes:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "prompt must be at most 32 KiB"})
		return parsedVideo{}, false
	case dur < 1 || dur > maxVideoSeconds:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "duration_sec must be between 1 and 300"})
		return parsedVideo{}, false
	case !aspectRe.MatchString(req.AspectRatio):
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "aspect_ratio must look like 16:9"})
		return parsedVideo{}, false
	case !validQuality(req.Resolution):
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "resolution must be a token of at most 32 characters"})
		return parsedVideo{}, false
	case !capOK:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "max_cost_usd must be a non-negative number"})
		return parsedVideo{}, false
	case req.Model != "" && req.Route != "" && req.Model != req.Route:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "give either model or route, not both"})
		return parsedVideo{}, false
	}
	return parsedVideo{
		req:    tool.VideoRequest{Prompt: req.Prompt, DurationSec: dur, AspectRatio: req.AspectRatio, Resolution: req.Resolution},
		spec:   spec,
		reqCap: reqCap,
	}, true
}

// videoEstimate serves POST /frapto/v1/videos:estimate: what a submit of the
// same body would cost, per target, with the cost policy applied. It is a
// separate path (not a flag on /videos) so a client can never submit, and be
// billed, by mistake: it reserves nothing, creates no job and calls no upstream.
func (s *server) videoEstimate(w http.ResponseWriter, r *http.Request) {
	if !s.jobsReady(w) {
		return
	}
	pv, ok := parseVideoRequest(w, r)
	if !ok {
		return
	}
	est, err := s.Router.EstimateVideo(r.Context(), pv.spec, pv.req, pv.reqCap)
	if err != nil {
		s.writeToolError(w, r, err)
		return
	}
	type target struct {
		Target      string  `json:"target"`
		EstCostUSD  float64 `json:"est_cost_usd"`
		Known       bool    `json:"known"`
		DurationSec int     `json:"duration_sec"`
		Excluded    string  `json:"excluded,omitempty"`
	}
	targets := make([]target, 0, len(est.Targets))
	var worst float64
	known := true
	for _, t := range est.Targets {
		tj := target{Target: t.Target, Known: t.Known, DurationSec: t.DurationSec, Excluded: string(t.Excluded)}
		if t.Known {
			tj.EstCostUSD = t.USD
		}
		targets = append(targets, tj)
		if t.Excluded != "" {
			continue // the submit would skip this target
		}
		if !t.Known {
			known = false
		} else if t.USD > worst {
			worst = t.USD
		}
	}
	// est_cost_usd is the most the submit could reserve (the dearest admitted
	// target; a fallback may land on any of them). It includes cost.SafetyMargin.
	writeJSON(w, http.StatusOK, map[string]any{
		"est_cost_usd":  worst,
		"known":         known,
		"route":         est.Route,
		"targets":       targets,
		"safety_margin": cost.SafetyMargin,
	})
}

func (s *server) videos(w http.ResponseWriter, r *http.Request) {
	rs := s.begin(w)
	rec := toolRecord(r, rs)
	if !s.jobsReady(w) {
		return
	}
	pv, ok := parseVideoRequest(w, r)
	if !ok {
		return
	}

	res, err := s.Jobs.Submit(r.Context(), pv.spec, pv.req, pv.reqCap)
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
