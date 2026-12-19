// SPDX-License-Identifier: Apache-2.0
package server

import (
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// setToolHeaders sets the X-Frapto-* routing headers of a tool response.
func setToolHeaders(w http.ResponseWriter, route, target string, attempts []router.Attempt) {
	h := w.Header()
	h.Set("X-Frapto-Route", route)
	h.Set("X-Frapto-Target", target)
	h.Set("X-Frapto-Attempts", strconv.Itoa(len(attempts)))
	for _, a := range attempts {
		if a.Class != "" {
			pid, _, _ := strings.Cut(a.Target, "/")
			h.Set("X-Frapto-Fallback-Reason", pid+":"+string(a.Class))
			break
		}
	}
}

// toolRecord starts the record of a tool request. Tool=true is required on
// every one: it keeps the cost out of the token-based usage_daily path.
func toolRecord(r *http.Request, rs requestStart) store.RequestRecord {
	return store.RequestRecord{ID: rs.id, ReceivedAt: rs.start.UTC(), Client: clientName(r), Tool: true}
}

// writeToolError maps a router error of a tool request to an HTTP response and
// returns the status and the record class. Client-visible messages are fixed
// strings, or an upstream message the adapter already scrubbed.
func (s *server) writeToolError(w http.ResponseWriter, r *http.Request, err error) (int, string) {
	var af *router.AllFailedError
	var cr *router.CostRefusedError
	switch {
	case errors.Is(err, router.ErrUnknownModel):
		writeError(w, http.StatusNotFound, apiError{Type: "model_not_found", Message: "unknown model or route"})
		return http.StatusNotFound, "model_not_found"
	case errors.Is(err, router.ErrCategoryMismatch):
		writeError(w, http.StatusBadRequest, apiError{Type: "category_mismatch", Message: "the route or provider is not of the category this endpoint serves"})
		return http.StatusBadRequest, "category_mismatch"
	case errors.Is(err, router.ErrToolsNotConfigured):
		writeError(w, http.StatusServiceUnavailable, apiError{Type: "tools_not_configured", Message: "tool routing is not available"})
		return http.StatusServiceUnavailable, "tools_not_configured"
	case errors.As(err, &cr):
		typ := string(cost.CostCapExceeded) // price_unknown reports as a cost cap
		if cr.Reason == cost.DailyBudgetExceeded {
			typ = string(cost.DailyBudgetExceeded)
		}
		e := apiError{Type: typ, Message: "every target was excluded by the cost policy", Attempts: []attemptInfo{}}
		for _, a := range cr.Attempts {
			e.Attempts = append(e.Attempts, attemptInfo{Target: a.Target, Class: string(a.Class)})
		}
		writeError(w, http.StatusPaymentRequired, e)
		return http.StatusPaymentRequired, typ
	case errors.As(err, &af):
		if af.Last != nil && (af.Last.Class == chat.ClassBadRequest || af.Last.Class == chat.ClassContentFilter) {
			writeError(w, http.StatusBadRequest, apiError{Type: "bad_request", Message: upstreamMessage(af.Last, rejectedFallback)})
			return http.StatusBadRequest, string(chat.ClassBadRequest)
		}
		e := apiError{Type: "all_targets_failed", Message: "all targets failed", Attempts: []attemptInfo{}}
		for _, a := range af.Attempts {
			e.Attempts = append(e.Attempts, attemptInfo{Target: a.Target, Class: string(a.Class)})
		}
		if len(af.Attempts) == 0 {
			e.Message = "no target could be tried (no adapter for the provider type, or no key could be resolved)"
		}
		writeError(w, http.StatusServiceUnavailable, e)
		return http.StatusServiceUnavailable, "all_targets_failed"
	case r.Context().Err() != nil:
		return 499, "client_canceled" // client closed request; nothing to write
	default:
		writeError(w, http.StatusBadGateway, apiError{Type: "upstream_error", Message: "upstream request failed"})
		return http.StatusBadGateway, "upstream_error"
	}
}

// validCap reports whether a request's max_cost_usd is usable: absent, or a
// finite non-negative number. 0 means "no request cap".
func validCap(p *float64) (float64, bool) {
	if p == nil {
		return 0, true
	}
	if math.IsNaN(*p) || math.IsInf(*p, 0) || *p < 0 {
		return 0, false
	}
	return *p, true
}

// commitCost settles res with the held estimate and returns the amount. That
// estimate includes cost.SafetyMargin, so the cost_usd reported to clients and
// the spend written to usage_daily are conservative (they err high). A
// failed write is logged without any request content; the reservation is
// released by the caller's deferred Release either way.
func commitCost(rs requestStart, res *cost.Reservation) float64 {
	usd := res.Held()
	if err := res.Commit(usd); err != nil {
		rs.log.Warn("tool cost could not be recorded", "err", err)
	}
	return usd
}

func finishTool(s *server, rs requestStart, rec store.RequestRecord, status int, class string) {
	rec.Status, rec.Class, rec.Latency = status, class, time.Since(rs.start)
	s.record(rec)
}

// maxToolBodyBytes is the largest request body of the search, image and video
// endpoints (their requests are small JSON documents).
const maxToolBodyBytes = 256 << 10

// decodeToolBody reads a tool request's JSON body, at most maxToolBodyBytes. On
// failure it has written the error response (413 request_too_large, or 400)
// and returns false.
func decodeToolBody(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxToolBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, apiError{Type: "request_too_large", Message: "request body exceeds 256 KiB"})
			return false
		}
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "request body is not valid JSON"})
		return false
	}
	return true
}

// Request limits shared by the tool endpoints.
const (
	maxQueryBytes  = 2048
	maxPromptBytes = 32 << 10
	maxRecencyDays = 3650
	maxImageSide   = 8192
	maxQualityLen  = 32
)

var (
	sizeRe    = regexp.MustCompile(`^([0-9]{1,5})x([0-9]{1,5})$`)
	qualityRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)
)

// validSize accepts "" (provider default) or WxH with each side 1..8192.
func validSize(s string) bool {
	if s == "" {
		return true
	}
	m := sizeRe.FindStringSubmatch(s)
	if m == nil {
		return false
	}
	for _, d := range m[1:] {
		n, err := strconv.Atoi(d)
		if err != nil || n < 1 || n > maxImageSide {
			return false
		}
	}
	return true
}

// validQuality accepts "" or a short token.
func validQuality(q string) bool {
	return q == "" || (len(q) <= maxQualityLen && qualityRe.MatchString(q))
}

// errAttempts returns the attempts carried by a router failure.
func errAttempts(err error) []store.AttemptRecord {
	var af *router.AllFailedError
	var cr *router.CostRefusedError
	switch {
	case errors.As(err, &af):
		return attemptRecords(af.Attempts)
	case errors.As(err, &cr):
		return attemptRecords(cr.Attempts)
	}
	return nil
}
