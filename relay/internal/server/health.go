// SPDX-License-Identifier: Apache-2.0
package server

import (
	"net/http"

	"github.com/pjqwgumh-maker/frapto/relay/internal/version"
)

// health is unauthenticated and reveals only status and version.
func (s *server) health(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "version": version.Version})
}
