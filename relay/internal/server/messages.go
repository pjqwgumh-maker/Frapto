// SPDX-License-Identifier: Apache-2.0
package server

import (
	"crypto/subtle"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/anthropic"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
)

// Anthropic Messages API error types.
const (
	errInvalidRequest = "invalid_request_error"
	errAuthentication = "authentication_error"
	errNotFound       = "not_found_error"
	errTooLarge       = "request_too_large"
	errAPI            = "api_error"
	errOverloaded     = "overloaded_error"
)

func writeAnthropicError(w http.ResponseWriter, status int, typ, msg string) {
	writeJSON(w, status, map[string]any{"type": "error", "error": map[string]string{"type": typ, "message": msg}})
}

// tokenValid compares got with the Relay token in constant time.
func (s *server) tokenValid(got string) bool {
	tok := s.Token
	if s.TokenSource != nil {
		tok = s.TokenSource()
	}
	return tok != "" && subtle.ConstantTimeCompare([]byte(got), []byte(tok)) == 1
}

// requireMessagesToken accepts the token as a Bearer token or, as Anthropic
// clients send it, in x-api-key. The anthropic-version header is accepted
// and not checked.
func (s *server) requireMessagesToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || got == "" {
			got = r.Header.Get("X-Api-Key")
		}
		if !s.tokenValid(got) {
			writeAnthropicError(w, http.StatusUnauthorized, errAuthentication, "missing or invalid token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// messages serves the Anthropic-compatible /v1/messages endpoint: the body
// is converted to the IR, routed like /v1/chat/completions, and the answer
// converted back.
func (s *server) messages(w http.ResponseWriter, r *http.Request) {
	rs := s.begin(w)
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeAnthropicError(w, http.StatusRequestEntityTooLarge, errTooLarge, "request body exceeds 32 MiB")
			return
		}
		writeAnthropicError(w, http.StatusBadRequest, errInvalidRequest, "request body could not be read")
		return
	}
	req, err := anthropic.RequestToIR(body)
	if err != nil {
		writeAnthropicError(w, http.StatusBadRequest, errInvalidRequest, err.Error())
		return
	}
	s.serve(w, r, rs, req, messagesProtocol{})
}

// messagesProtocol is the Anthropic Messages API wire format.
type messagesProtocol struct{}

func (messagesProtocol) name() string { return "messages" }

func (messagesProtocol) routeError(w http.ResponseWriter, r *http.Request, err error) int {
	var af *router.AllFailedError
	switch {
	case errors.Is(err, router.ErrUnknownModel):
		writeAnthropicError(w, http.StatusNotFound, errNotFound, "unknown model or route")
		return http.StatusNotFound
	case errors.As(err, &af):
		if af.Last != nil && (af.Last.Class == chat.ClassBadRequest || af.Last.Class == chat.ClassContentFilter) {
			writeAnthropicError(w, http.StatusBadRequest, errInvalidRequest, upstreamMessage(af.Last, rejectedFallback))
			return http.StatusBadRequest
		}
		msg := "all targets failed"
		if len(af.Attempts) == 0 {
			msg = "no target could be tried (no adapter for the provider type, or no key could be resolved)"
		}
		writeAnthropicError(w, http.StatusServiceUnavailable, errOverloaded, msg)
		return http.StatusServiceUnavailable
	case r.Context().Err() != nil:
		return 499 // client closed request; nothing to write
	default:
		writeAnthropicError(w, http.StatusBadGateway, errAPI, "upstream request failed")
		return http.StatusBadGateway
	}
}

func (messagesProtocol) body(res *router.Result, req ir.ChatRequest) ([]byte, error) {
	return anthropic.ResponseFromIR(res.Response.Raw, req.Model)
}

func (messagesProtocol) invalidUpstream(w http.ResponseWriter) {
	writeAnthropicError(w, http.StatusBadGateway, errAPI, "upstream returned an invalid response")
}

func (messagesProtocol) stream(w http.ResponseWriter, req ir.ChatRequest) streamWriter {
	return newMessagesStream(w, req.Model)
}
