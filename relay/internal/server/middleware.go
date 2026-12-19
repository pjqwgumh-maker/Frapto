// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"net"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
)

// allowedOrigins are the browser origins that may always call the API: the
// Tauri WebView on its two platforms. [server] allowed_origins adds more
// (originAllowed).
var allowedOrigins = map[string]bool{"tauri://localhost": true, "http://tauri.localhost": true}

// originAllowed reports whether a browser may call the API from origin: one of
// the Tauri origins, or an exact entry of [server] allowed_origins in the
// config now in force (a reload takes effect at once).
func (s *server) originAllowed(origin string) bool {
	if allowedOrigins[origin] {
		return true
	}
	if s.Store == nil {
		return false
	}
	for _, o := range s.Store.Current().Server.AllowedOrigins {
		if o == origin {
			return true
		}
	}
	return false
}

func (s *server) hostAllowed(host string) bool {
	p := strconv.Itoa(s.Port)
	for _, h := range []string{"127.0.0.1", "localhost", "::1"} {
		if host == net.JoinHostPort(h, p) {
			return true
		}
	}
	if s.Store != nil {
		for _, h := range s.Store.Current().Server.AllowedHosts {
			if strings.EqualFold(host, h) {
				return true
			}
			// An entry without a port matches the host on any port.
			if hn, _, err := net.SplitHostPort(host); err == nil && !strings.Contains(strings.Trim(h, "[]"), ":") && strings.EqualFold(hn, strings.Trim(h, "[]")) {
				return true
			}
		}
	}
	return false
}

// checkHost rejects DNS-rebinding requests (spec §4.4).
func (s *server) checkHost(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.hostAllowed(r.Host) {
			writeError(w, http.StatusForbidden, apiError{Type: "forbidden_host"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// checkOrigin rejects browser requests from foreign origins and adds CORS
// headers for the allowed ones.
func (s *server) checkOrigin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin == "" {
			next.ServeHTTP(w, r)
			return
		}
		// The answer depends on Origin, allowed or not: caches must key on it.
		w.Header().Add("Vary", "Origin")
		if !s.originAllowed(origin) {
			writeError(w, http.StatusForbidden, apiError{Type: "forbidden_origin"})
			return
		}
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, If-Match, X-Api-Key, Anthropic-Version")
		h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
		h.Set("Access-Control-Expose-Headers", "ETag, Location, X-Frapto-Request-Id, X-Frapto-Route, X-Frapto-Target, X-Frapto-Attempts, X-Frapto-Fallback-Reason")
		if r.Method == http.MethodOptions {
			// A preflight carries no token; the real request is checked in full.
			h.Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) limitBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, MaxBodyBytes)
		next.ServeHTTP(w, r)
	})
}

// Scope is what a principal may do (spec §4.4).
type Scope string

const (
	// ScopeAdmin covers /admin/v1.
	ScopeAdmin Scope = "admin"
	// ScopeChat covers the chat and messages endpoints.
	ScopeChat Scope = "chat"
	// ScopeTools covers search, image and video.
	ScopeTools Scope = "tools"
)

// Principal is who a token stands for.
type Principal struct{ Scopes map[Scope]bool }

// Has reports whether the principal holds sc.
func (p Principal) Has(sc Scope) bool { return p.Scopes[sc] }

// authenticate resolves a bearer token. With no Authenticate hook the Relay's
// own token stands for a principal with every scope.
func (s *server) authenticate(token string) (Principal, bool) {
	if token == "" {
		return Principal{}, false
	}
	if s.Authenticate != nil {
		return s.Authenticate(token)
	}
	if s.tokenValid(token) {
		return Principal{Scopes: map[Scope]bool{ScopeAdmin: true, ScopeChat: true, ScopeTools: true}}, true
	}
	return Principal{}, false
}

type principalKey struct{}

// principalOf returns the principal requireToken stored in the request.
func principalOf(r *http.Request) (Principal, bool) {
	p, ok := r.Context().Value(principalKey{}).(Principal)
	return p, ok
}

func (s *server) requireToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, ok := requestToken(r)
		if ok {
			var p Principal
			if p, ok = s.authenticate(tok); ok {
				next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), principalKey{}, p)))
				return
			}
		}
		writeError(w, http.StatusUnauthorized, apiError{Type: "unauthorized", Message: "missing or invalid token"})
	})
}

// requireScope answers 403 insufficient_scope unless the principal that
// requireToken authenticated holds sc. It must run after requireToken.
func (s *server) requireScope(sc Scope) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p, ok := principalOf(r)
			if !ok {
				writeError(w, http.StatusUnauthorized, apiError{Type: "unauthorized", Message: "missing or invalid token"})
				return
			}
			if !p.Has(sc) {
				writeError(w, http.StatusForbidden, apiError{Type: "insufficient_scope", Message: "the token lacks the " + string(sc) + " scope"})
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// adminGroup registers fn's routes behind the token and the admin scope. Every
// /admin/v1 route (the shallow health check aside) must be registered through
// it.
func (s *server) adminGroup(r chi.Router, fn func(chi.Router)) {
	r.Group(func(r chi.Router) {
		r.Use(s.requireToken, s.requireScope(ScopeAdmin))
		fn(r)
	})
}

// bearerToken returns the token of an "Authorization: Bearer" header. The
// scheme is matched case-insensitively (RFC 7235).
func bearerToken(r *http.Request) (string, bool) {
	scheme, tok, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	return tok, true
}

// requestToken is the bearer token of a request. The event stream is the one
// endpoint that also takes it from Sec-WebSocket-Protocol, because a browser
// cannot set Authorization on a WebSocket handshake. Never from the URL.
func requestToken(r *http.Request) (string, bool) {
	if tok, ok := bearerToken(r); ok {
		return tok, true
	}
	if r.URL.Path == eventsPath {
		return subprotocolToken(r)
	}
	return "", false
}
