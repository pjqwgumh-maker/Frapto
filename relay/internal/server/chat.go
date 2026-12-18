// SPDX-License-Identifier: Apache-2.0
package server

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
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

// protocol is the client-facing wire format of a chat endpoint: how routing
// failures, complete responses and streams are written.
type protocol interface {
	// name labels log lines.
	name() string
	// routeError writes a router failure and returns the HTTP status.
	routeError(w http.ResponseWriter, r *http.Request, err error) int
	// body renders a non-streaming response; an error means the upstream
	// body was unusable.
	body(res *router.Result, req ir.ChatRequest) ([]byte, error)
	// invalidUpstream writes the 502 for an unusable upstream body.
	invalidUpstream(w http.ResponseWriter)
	// stream returns the writer for a streaming response (headers sent).
	stream(w http.ResponseWriter, req ir.ChatRequest) streamWriter
}

// errClientGone wraps stream write failures: the client went away.
var errClientGone = errors.New("client gone")

// streamWriter writes one streamed response.
type streamWriter interface {
	// chunk forwards one upstream chunk. A write failure wraps
	// errClientGone; any other error means the chunk could not be converted.
	chunk(data []byte) error
	// done ends a complete stream; usage is the final token count.
	done(usage ir.Usage) error
	// fail ends an interrupted stream with a client-safe message.
	fail(msg string) error
}

// requestStart is set up by each handler before decoding its body.
type requestStart struct {
	start time.Time
	id    string
	log   *slog.Logger
}

func (s *server) begin(w http.ResponseWriter) requestStart {
	id := newRequestID()
	w.Header().Set("X-Frapto-Request-Id", id)
	return requestStart{start: time.Now(), id: id, log: s.Log.With("request_id", id)}
}

func (s *server) chat(w http.ResponseWriter, r *http.Request) {
	rs := s.begin(w)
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
	s.serve(w, r, rs, req, openAIProtocol{s})
}

// serve routes req and writes the outcome in protocol p's format, recording
// the request and setting the X-Frapto-* headers.
func (s *server) serve(w http.ResponseWriter, r *http.Request, rs requestStart, req ir.ChatRequest, p protocol) {
	start, log := rs.start, rs.log
	base := store.RequestRecord{ID: rs.id, ReceivedAt: start.UTC(), Client: clientName(r)}

	res, err := s.Router.Do(r.Context(), req)
	if err != nil {
		status := p.routeError(w, r, err)
		log.Info(p.name(), "status", status, "duration", time.Since(start))
		rec := s.failureRecord(base, req, err, status)
		rec.Latency = time.Since(start)
		s.record(rec)
		return
	}
	base.Route, base.Target, base.Attempts = res.Route, res.Target, attemptRecords(res.Attempts)
	var scan usageScan
	setResultHeaders(w, res)
	logDone := func(status int, partial bool) {
		log.Info(p.name(), "route", res.Route, "target", res.Target, "attempts", len(res.Attempts),
			"status", status, "stream", req.Stream, "partial", partial, "duration", time.Since(start))
	}

	if res.Stream == nil {
		body, err := p.body(res, req)
		if err != nil {
			p.invalidUpstream(w)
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
	sw := p.stream(w, req)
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
			if err := sw.chunk(c.Data); err != nil {
				logDone(http.StatusOK, true)
				if errors.Is(err, errClientGone) {
					finish("client_canceled")
					return
				}
				// The chunk could not be converted for the client.
				_ = sw.fail(genericStreamError)
				finish("stream_error")
				return
			}
			continue
		case errors.Is(err, io.EOF):
			usage, _ := finalUsage(&scan, req, nil)
			_ = sw.done(usage)
			logDone(http.StatusOK, false)
			finish("")
		case ctx.Err() != nil: // client went away; deferred Close cancels upstream
			logDone(http.StatusOK, true)
			finish("client_canceled")
		default:
			_ = sw.fail(streamErrorMessage(err))
			logDone(http.StatusOK, true)
			finish("stream_error")
		}
		return
	}
}

// openAIProtocol is the /v1/chat/completions wire format.
type openAIProtocol struct{ s *server }

func (openAIProtocol) name() string { return "chat" }

func (p openAIProtocol) routeError(w http.ResponseWriter, r *http.Request, err error) int {
	return p.s.writeRouteError(w, r, err)
}

func (openAIProtocol) body(res *router.Result, _ ir.ChatRequest) ([]byte, error) {
	return withFrapto(res)
}

func (openAIProtocol) invalidUpstream(w http.ResponseWriter) {
	writeError(w, http.StatusBadGateway, apiError{Type: "upstream_invalid_response", Message: "upstream returned a non-object body"})
}

func (openAIProtocol) stream(w http.ResponseWriter, _ ir.ChatRequest) streamWriter {
	return openAIStream{newSSEWriter(w)}
}

type openAIStream struct{ *sseWriter }

func (o openAIStream) chunk(data []byte) error {
	if err := o.event(data); err != nil {
		return fmt.Errorf("%w: %w", errClientGone, err)
	}
	return nil
}
func (o openAIStream) done(ir.Usage) error   { return o.sseWriter.done() }
func (o openAIStream) fail(msg string) error { return o.streamError(msg) }

// genericStreamError is sent to clients when a mid-stream error did not carry
// a message provided by the upstream itself.
const genericStreamError = "upstream stream interrupted"

// streamErrorMessage is upstreamMessage for mid-stream failures.
func streamErrorMessage(err error) string { return upstreamMessage(err, genericStreamError) }

// upstreamMessage returns the message safe to show the client: only text
// the upstream provided (an HTTP status error) is forwarded; transport and
// context errors may embed the upstream URL and are replaced by fallback.
func upstreamMessage(err error, fallback string) string {
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.Status != 0 && ue.Message != "" {
		return ue.Message
	}
	return fallback
}

// rejectedFallback is shown for a rejected request without a safe message.
const rejectedFallback = "upstream rejected the request"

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
		if af.Last != nil && (af.Last.Class == chat.ClassBadRequest || af.Last.Class == chat.ClassContentFilter) {
			writeError(w, http.StatusBadRequest, apiError{Type: "bad_request", Message: upstreamMessage(af.Last, rejectedFallback)})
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
