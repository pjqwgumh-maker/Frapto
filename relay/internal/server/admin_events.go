// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/version"
)

const (
	eventsPath = "/admin/v1/events"
	// wsProtocol is the one subprotocol the server selects. The token rides in
	// a second offered subprotocol, "frapto.token.<token>", which is never
	// echoed back.
	wsProtocol       = "frapto.v1"
	wsTokenProtocol  = "frapto.token."
	maxClientMessage = 1024
	// Close reasons clients see (a token rotation passes its own, see
	// events.Hub.CloseAll).
	closeSlowConsumer = "slow consumer"
	closeGoingAway    = "relay shutting down"
)

// atomicDuration is a duration that tests can change while a connection's
// goroutine, which outlives the HTTP server, still reads it.
type atomicDuration struct{ ns atomic.Int64 }

func newAtomicDuration(d time.Duration) *atomicDuration {
	a := &atomicDuration{}
	a.ns.Store(int64(d))
	return a
}

func (a *atomicDuration) Load() time.Duration   { return time.Duration(a.ns.Load()) }
func (a *atomicDuration) Store(d time.Duration) { a.ns.Store(int64(d)) }

// Timings of the event stream: a ping every 25 s, 5 s to answer it, 5 s to
// write one frame. Tests shorten them.
var (
	pingInterval = newAtomicDuration(25 * time.Second)
	pingTimeout  = newAtomicDuration(5 * time.Second)
	writeTimeout = newAtomicDuration(5 * time.Second)
)

func (s *server) eventRoutes(r chi.Router) {
	r.Get(eventsPath, s.events)
}

// subprotocolToken extracts the token from "Sec-WebSocket-Protocol:
// frapto.v1, frapto.token.<token>". The header is never logged.
func subprotocolToken(r *http.Request) (string, bool) {
	for _, v := range r.Header.Values("Sec-WebSocket-Protocol") {
		for _, p := range strings.Split(v, ",") {
			if tok, ok := strings.CutPrefix(strings.TrimSpace(p), wsTokenProtocol); ok && tok != "" {
				return tok, true
			}
		}
	}
	return "", false
}

// parseEventTypes reads ?types=a,b. Absent means every type; an empty or
// unknown entry is an error.
func parseEventTypes(r *http.Request) ([]events.Type, bool) {
	q := r.URL.Query()
	if !q.Has("types") {
		return nil, true
	}
	var out []events.Type
	for _, p := range strings.Split(q.Get("types"), ",") {
		t := events.Type(strings.TrimSpace(p))
		if !t.Valid() {
			return nil, false
		}
		out = append(out, t)
	}
	return out, true
}

// events serves GET /admin/v1/events: a WebSocket that streams events as JSON
// text frames, after a hello frame. It is registered inside adminGroup, so the
// token and the admin scope are already checked, and Host and Origin were
// checked by the middleware before it.
func (s *server) events(w http.ResponseWriter, r *http.Request) {
	if s.Events == nil {
		notAvailable(w, "the event stream")
		return
	}
	types, ok := parseEventTypes(r)
	if !ok {
		badQuery(w, "types must be a comma-separated list of: request.completed, key.state_changed, breaker.changed, config.reloaded, job.updated")
		return
	}
	sub, err := s.Events.Subscribe(types...)
	if errors.Is(err, events.ErrTooManySubscribers) {
		writeError(w, http.StatusServiceUnavailable, apiError{Type: "too_many_subscribers", Message: "too many event subscribers"})
		return
	}
	if err != nil {
		notAvailable(w, "the event stream")
		return
	}
	defer sub.Close()
	// A token reload closes every subscription (Hub.CloseAll) right after it
	// swaps the token. A handshake that passed requireToken just before the
	// swap and subscribed just after the close would outlive the old token, so
	// check the token again now that the subscription exists: either this sees
	// the new token, or the close that follows sees the subscription.
	if tok, ok := requestToken(r); !ok {
		writeError(w, http.StatusUnauthorized, apiError{Type: "unauthorized", Message: "missing or invalid token"})
		return
	} else if _, ok := s.authenticate(tok); !ok {
		writeError(w, http.StatusUnauthorized, apiError{Type: "unauthorized", Message: "missing or invalid token"})
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols: []string{wsProtocol},
		// The Origin was checked by checkOrigin (Tauri origins and
		// [server] allowed_origins) before this handler ran. Do not verify it
		// a second time here: the library's own check only knows the Host.
		InsecureSkipVerify: true,
		// Small JSON frames: compression would only cost memory per socket.
		CompressionMode: websocket.CompressionDisabled,
	})
	if err != nil {
		return // Accept has answered
	}
	// The client sends nothing. A reader goroutine keeps reading so that pings
	// are answered and a closed socket is noticed; a data message closes the
	// connection with 1008. The goroutine ends when the connection does, and
	// the handler waits for it.
	conn.SetReadLimit(maxClientMessage)
	ctx, cancel := context.WithCancel(r.Context())
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer cancel()
		if _, _, err := conn.Read(ctx); err == nil {
			_ = conn.Close(websocket.StatusPolicyViolation, "unexpected message")
		}
	}()
	defer func() {
		_ = conn.CloseNow()
		cancel()
		<-readDone
	}()

	if !s.sendEvent(ctx, conn, events.Event{Seq: sub.StartSeq(), Type: "hello", Time: time.Now().UTC(), Data: helloData()}) {
		return
	}
	ping := time.NewTicker(pingInterval.Load())
	defer ping.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ping.C:
			pctx, cancel := context.WithTimeout(ctx, pingTimeout.Load())
			err := conn.Ping(pctx)
			cancel()
			if err != nil {
				return
			}
		case ev, open := <-sub.C:
			if !open || sub.Dropped() {
				closeEvents(conn, sub)
				return
			}
			if !s.sendEvent(ctx, conn, ev) {
				return
			}
		}
	}
}

func helloData() json.RawMessage {
	b, _ := json.Marshal(map[string]any{"relay_version": version.Version, "server_time": time.Now().UTC()})
	return b
}

// sendEvent writes one frame, giving up after writeTimeout.
func (s *server) sendEvent(ctx context.Context, conn *websocket.Conn, ev events.Event) bool {
	b, err := json.Marshal(ev)
	if err != nil {
		return true // cannot happen for hub events; skip rather than drop the socket
	}
	wctx, cancel := context.WithTimeout(ctx, writeTimeout.Load())
	defer cancel()
	return conn.Write(wctx, websocket.MessageText, b) == nil
}

// closeEvents closes the socket with the code that matches why the
// subscription ended.
func closeEvents(conn *websocket.Conn, sub *events.Subscription) {
	switch reason := sub.Reason(); {
	case sub.Dropped():
		_ = conn.Close(websocket.StatusTryAgainLater, closeSlowConsumer)
	case reason != "":
		_ = conn.Close(websocket.StatusPolicyViolation, reason)
	default:
		_ = conn.Close(websocket.StatusGoingAway, closeGoingAway)
	}
}
