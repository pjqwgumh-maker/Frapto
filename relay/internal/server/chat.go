// SPDX-License-Identifier: Apache-2.0
package server

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/oklog/ulid/v2"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

func newRequestID() string {
	return "req_" + ulid.MustNew(ulid.Timestamp(time.Now()), rand.Reader).String()
}

func (s *server) chat(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	id := newRequestID()
	w.Header().Set("X-Frapto-Request-Id", id)
	log := s.Log.With("request_id", id)

	var req ir.ChatRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, apiError{Type: "request_too_large", Message: "request body exceeds 32 MiB"})
			return
		}
		writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "request body is not valid JSON"})
		return
	}

	base := store.RequestRecord{ID: id, ReceivedAt: start.UTC(), Client: clientName(r)}

	res, err := s.Router.Do(r.Context(), req)
	if err != nil {
		status := s.writeRouteError(w, r, err)
		log.Info("chat", "status", status, "duration", time.Since(start))
		rec := s.failureRecord(base, req, err, status)
		rec.Latency = time.Since(start)
		s.record(rec)
		return
	}
	base.Route, base.Target, base.Attempts = res.Route, res.Target, attemptRecords(res.Attempts)
	var scan usageScan
	setResultHeaders(w, res)
	logDone := func(status int, partial bool) {
		log.Info("chat", "route", res.Route, "target", res.Target, "attempts", len(res.Attempts),
			"status", status, "stream", req.Stream, "partial", partial, "duration", time.Since(start))
	}

	if res.Stream == nil {
		body, err := withFrapto(res)
		if err != nil {
			writeError(w, http.StatusBadGateway, apiError{Type: "upstream_invalid_response", Message: "upstream returned a non-object body"})
			logDone(http.StatusBadGateway, false)
			base.Status, base.Class, base.Latency = http.StatusBadGateway, "upstream_invalid_response", time.Since(start)
			s.record(base)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(body)
		logDone(http.StatusOK, false)
		scan.observe(res.Response.Raw)
		base.Status, base.Latency = http.StatusOK, time.Since(start)
		base.TTFT = base.Latency
		applyUsage(&base, &scan, req, res.Response.Usage)
		s.record(base)
		return
	}

	st := res.Stream
	defer func() { _ = st.Close() }()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	sw := newSSEWriter(w)
	ctx := r.Context()
	base.Status = http.StatusOK
	finish := func(class string) {
		base.Class, base.Latency = class, time.Since(start)
		applyUsage(&base, &scan, req, nil)
		s.record(base)
	}
	first := true
	for {
		c, err := st.Next(ctx)
		switch {
		case err == nil:
			if first {
				base.TTFT, first = time.Since(start), false
			}
			scan.observe(c.Data)
			if sw.event(c.Data) != nil {
				logDone(http.StatusOK, true)
				finish("client_canceled")
				return
			}
			continue
		case errors.Is(err, io.EOF):
			_ = sw.done()
			logDone(http.StatusOK, false)
			finish("")
		case ctx.Err() != nil: // client went away; deferred Close cancels upstream
			logDone(http.StatusOK, true)
			finish("client_canceled")
		default:
			_ = sw.streamError(streamErrorMessage(err))
			logDone(http.StatusOK, true)
			finish("stream_error")
		}
		return
	}
}

// genericStreamError is sent to clients when a mid-stream error did not carry
// a message provided by the upstream itself.
const genericStreamError = "upstream stream interrupted"

// streamErrorMessage returns the message safe to show the client: only text
// the upstream provided (an HTTP status error) is forwarded; transport and
// context errors may embed the upstream URL and are replaced by a generic text.
func streamErrorMessage(err error) string {
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.Status != 0 && ue.Message != "" {
		return ue.Message
	}
	return genericStreamError
}

func setResultHeaders(w http.ResponseWriter, res *router.Result) {
	h := w.Header()
	h.Set("X-Frapto-Route", res.Route)
	h.Set("X-Frapto-Target", res.Target)
	h.Set("X-Frapto-Attempts", strconv.Itoa(len(res.Attempts)))
	for _, a := range res.Attempts {
		if a.Class != "" {
			pid, _, _ := strings.Cut(a.Target, "/")
			h.Set("X-Frapto-Fallback-Reason", pid+":"+string(a.Class))
			break
		}
	}
}

// withFrapto adds the "frapto" object to the upstream JSON body.
func withFrapto(res *router.Result) ([]byte, error) {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(res.Response.Raw, &obj); err != nil || obj == nil {
		return nil, errors.New("upstream body is not a JSON object")
	}
	f, err := json.Marshal(map[string]any{"route": res.Route, "target": res.Target, "attempts": len(res.Attempts)})
	if err != nil {
		return nil, err
	}
	obj["frapto"] = f
	return json.Marshal(obj)
}

// writeRouteError maps router errors to HTTP responses and returns the status.
func (s *server) writeRouteError(w http.ResponseWriter, r *http.Request, err error) int {
	var af *router.AllFailedError
	switch {
	case errors.Is(err, router.ErrUnknownModel):
		writeError(w, http.StatusNotFound, apiError{Type: "model_not_found", Message: "unknown model or route"})
		return http.StatusNotFound
	case errors.As(err, &af):
		if af.Last != nil && af.Last.Class == chat.ClassBadRequest {
			writeError(w, http.StatusBadRequest, apiError{Type: "bad_request", Message: af.Last.Message})
			return http.StatusBadRequest
		}
		e := apiError{Type: "all_targets_failed", Attempts: []attemptInfo{}}
		for _, a := range af.Attempts {
			e.Attempts = append(e.Attempts, attemptInfo{Target: a.Target, Class: string(a.Class)})
		}
		if len(af.Attempts) == 0 {
			e.Message = "no target could be tried (no adapter for the provider type, or no key could be resolved)"
		} else {
			e.Message = "all targets failed"
		}
		writeError(w, http.StatusServiceUnavailable, e)
		return http.StatusServiceUnavailable
	case r.Context().Err() != nil:
		return 499 // client closed request; nothing to write
	default:
		writeError(w, http.StatusBadGateway, apiError{Type: "upstream_error", Message: "upstream request failed"})
		return http.StatusBadGateway
	}
}
