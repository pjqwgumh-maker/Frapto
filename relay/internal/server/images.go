// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
)

const maxImages = 10

// maxImageBytes caps one stored image; adapters already cap their bodies.
const maxImageBytes = 64 << 20

type imageRequest struct {
	Model          string   `json:"model"`
	Prompt         string   `json:"prompt"`
	N              *int     `json:"n"`
	Size           string   `json:"size"`
	Quality        string   `json:"quality"`
	ResponseFormat string   `json:"response_format"`
	MaxCostUSD     *float64 `json:"max_cost_usd"`
}

func (s *server) images(w http.ResponseWriter, r *http.Request) {
	rs := s.begin(w)
	rec := toolRecord(r, rs)
	var req imageRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, apiError{Type: "request_too_large", Message: "request body exceeds 32 MiB"})
			return
		}
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "request body is not valid JSON"})
		return
	}
	n := 1
	if req.N != nil {
		n = *req.N
	}
	reqCap, capOK := validCap(req.MaxCostUSD)
	switch {
	case req.Prompt == "":
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "prompt is required"})
		return
	case len(req.Prompt) > maxPromptBytes:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "prompt must be at most 32 KiB"})
		return
	case !validSize(req.Size):
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "size must be WxH with each side from 1 to 8192"})
		return
	case !validQuality(req.Quality):
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "quality must be a token of at most 32 characters"})
		return
	case n < 1 || n > maxImages:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "n must be between 1 and 10"})
		return
	case req.ResponseFormat != "" && req.ResponseFormat != "url" && req.ResponseFormat != "b64_json":
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "response_format must be url or b64_json"})
		return
	case !capOK:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "max_cost_usd must be a non-negative number"})
		return
	case s.Media == nil:
		writeError(w, http.StatusServiceUnavailable, apiError{Type: "media_not_configured", Message: "generated media cannot be stored"})
		return
	}

	res, err := s.Router.Image(r.Context(), req.Model, tool.ImageRequest{Prompt: req.Prompt, N: n, Size: req.Size, Quality: req.Quality}, reqCap)
	if err != nil {
		status, class := s.writeToolError(w, r, err)
		rec.Attempts = errAttempts(err)
		rs.log.Info("images", "status", status, "class", class, "duration", time.Since(rs.start))
		finishTool(s, rs, rec, status, class)
		return
	}
	defer res.Reservation.Release()
	if len(res.Value.Images) == 0 {
		// An adapter that succeeds without an image is an upstream fault:
		// nothing is committed (the deferred Release drops the hold).
		rec.Route, rec.Target, rec.Attempts = res.Route, res.Target, attemptRecords(res.Attempts)
		writeError(w, http.StatusServiceUnavailable, apiError{Type: "upstream_error", Message: "the provider returned no image"})
		rs.log.Warn("images: adapter returned no image", "target", res.Target)
		finishTool(s, rs, rec, http.StatusServiceUnavailable, "upstream_error")
		return
	}
	// The upstream was called and billed: settle the cost whatever happens next.
	// cost_usd is the reservation's held estimate including cost.SafetyMargin, so
	// reported spend is conservative. Every result, b64_json ones too, is saved
	// to media and removed only by the retention sweep (Task 7 must provide it).
	usd := commitCost(rs, res.Reservation)
	rec.Route, rec.Target, rec.Attempts, rec.CostUSD = res.Route, res.Target, attemptRecords(res.Attempts), usd

	var ids []string
	data := make([]map[string]string, 0, len(res.Value.Images))
	for _, img := range res.Value.Images {
		id, err := s.Media.Save(bytes.NewReader(img.Data), img.MIME, maxImageBytes)
		if err != nil {
			for _, saved := range ids {
				_ = s.Media.Remove(saved)
			}
			rs.log.Warn("images: storing the result failed", "err", err)
			writeError(w, http.StatusInternalServerError, apiError{Type: "media_error", Message: "the generated image could not be stored"})
			finishTool(s, rs, rec, http.StatusInternalServerError, "media_error")
			return
		}
		ids = append(ids, id)
		if req.ResponseFormat == "b64_json" {
			data = append(data, map[string]string{"b64_json": base64.StdEncoding.EncodeToString(img.Data)})
		} else {
			data = append(data, map[string]string{"url": "/frapto/v1/files/" + id})
		}
	}
	fr := map[string]any{"target": res.Target, "attempts": len(res.Attempts), "route": res.Route, "cost_usd": usd}
	if len(res.Value.Adjusted) > 0 {
		fr["adjusted"] = res.Value.Adjusted
	}
	setToolHeaders(w, res.Route, res.Target, res.Attempts)
	writeJSON(w, http.StatusOK, map[string]any{"created": time.Now().Unix(), "data": data, "frapto": fr})
	rs.log.Info("images", "route", res.Route, "target", res.Target, "attempts", len(res.Attempts), "images", len(ids), "status", http.StatusOK, "duration", time.Since(rs.start))
	finishTool(s, rs, rec, http.StatusOK, "")
}
