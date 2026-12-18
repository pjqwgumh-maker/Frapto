// SPDX-License-Identifier: Apache-2.0
package server

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/version"
)

// health is unauthenticated and reveals only status and version, unless
// deep=true is asked for: that form needs the Bearer token (see deepHealth).
func (s *server) health(w http.ResponseWriter, r *http.Request) {
	if q := r.URL.Query().Get("deep"); q != "" {
		deep, err := strconv.ParseBool(q)
		if err != nil {
			writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: "deep must be a boolean"})
			return
		}
		if deep {
			got, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !ok || !s.tokenValid(got) {
				writeError(w, http.StatusUnauthorized, apiError{Type: "unauthorized", Message: "missing or invalid token"})
				return
			}
			s.deepHealth(w, r)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": version.Version})
}
