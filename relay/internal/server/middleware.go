// SPDX-License-Identifier: Apache-2.0
package server

import (
	"net"
	"net/http"
	"strconv"
	"strings"
)

var allowedOrigins = map[string]bool{"tauri://localhost": true, "http://tauri.localhost": true}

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
		if !allowedOrigins[origin] {
			writeError(w, http.StatusForbidden, apiError{Type: "forbidden_origin"})
			return
		}
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Vary", "Origin")
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Api-Key, Anthropic-Version")
		h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		h.Set("Access-Control-Expose-Headers", "X-Frapto-Request-Id, X-Frapto-Route, X-Frapto-Target, X-Frapto-Attempts, X-Frapto-Fallback-Reason")
		if r.Method == http.MethodOptions {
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

func (s *server) requireToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.bearerValid(r) {
			writeError(w, http.StatusUnauthorized, apiError{Type: "unauthorized", Message: "missing or invalid token"})
			return
		}
		next.ServeHTTP(w, r)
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

// bearerValid reports whether r carries the Relay token as a Bearer token.
func (s *server) bearerValid(r *http.Request) bool {
	tok, ok := bearerToken(r)
	return ok && s.tokenValid(tok)
}
