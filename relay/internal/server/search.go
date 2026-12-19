// SPDX-License-Identifier: Apache-2.0
package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
)

const (
	defaultMaxResults = 5
	maxMaxResults     = 20
)

type searchRequest struct {
	Query          string `json:"query"`
	MaxResults     *int   `json:"max_results"`
	RecencyDays    int    `json:"recency_days"`
	IncludeContent bool   `json:"include_content"`
	Route          string `json:"route"`
}

type searchHit struct {
	Title       string  `json:"title"`
	URL         string  `json:"url"`
	Snippet     string  `json:"snippet"`
	Content     *string `json:"content"`
	PublishedAt string  `json:"published_at,omitempty"`
}

func (s *server) search(w http.ResponseWriter, r *http.Request) {
	rs := s.begin(w)
	rec := toolRecord(r, rs)
	var req searchRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, apiError{Type: "request_too_large", Message: "request body exceeds 32 MiB"})
			return
		}
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "request body is not valid JSON"})
		return
	}
	n := defaultMaxResults
	if req.MaxResults != nil {
		n = *req.MaxResults
	}
	switch {
	case strings.TrimSpace(req.Query) == "":
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "query is required"})
		return
	case n < 1 || n > maxMaxResults:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "max_results must be between 1 and 20"})
		return
	case len(req.Query) > maxQueryBytes:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "query must be at most 2048 bytes"})
		return
	case req.RecencyDays < 0 || req.RecencyDays > maxRecencyDays:
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "recency_days must be between 0 and 3650"})
		return
	}

	res, err := s.Router.Search(r.Context(), req.Route, tool.SearchRequest{
		Query: req.Query, MaxResults: n, RecencyDays: req.RecencyDays, IncludeContent: req.IncludeContent,
	})
	if err != nil {
		status, class := s.writeToolError(w, r, err)
		rec.Attempts = errAttempts(err)
		rs.log.Info("search", "status", status, "class", class, "duration", time.Since(rs.start))
		finishTool(s, rs, rec, status, class)
		return
	}
	defer res.Reservation.Release()
	usd := commitCost(rs, res.Reservation)

	hits := make([]searchHit, 0, len(res.Value))
	for _, h := range res.Value {
		hit := searchHit{Title: h.Title, URL: h.URL, Snippet: h.Snippet, PublishedAt: h.PublishedAt}
		if req.IncludeContent {
			hit.Content = h.Content
		}
		hits = append(hits, hit)
	}
	setToolHeaders(w, res.Route, res.Target, res.Attempts)
	writeJSON(w, http.StatusOK, map[string]any{
		"results": hits,
		"frapto":  map[string]any{"target": res.Target, "attempts": len(res.Attempts), "route": res.Route, "cost_usd": usd},
	})
	rs.log.Info("search", "route", res.Route, "target", res.Target, "attempts", len(res.Attempts), "status", http.StatusOK, "duration", time.Since(rs.start))
	rec.Route, rec.Target, rec.Attempts, rec.CostUSD = res.Route, res.Target, attemptRecords(res.Attempts), usd
	finishTool(s, rs, rec, http.StatusOK, "")
}
