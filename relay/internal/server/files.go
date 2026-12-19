// SPDX-License-Identifier: Apache-2.0
package server

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
)

var extByType = map[string]string{
	"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4",
}

// file serves one generated media file. The type comes only from the media
// store (never from the content), and browsers are told not to sniff it.
func (s *server) file(w http.ResponseWriter, r *http.Request) {
	if s.Media == nil {
		writeError(w, http.StatusServiceUnavailable, apiError{Type: "media_not_configured", Message: "generated media is not stored"})
		return
	}
	id := chi.URLParam(r, "id")
	f, mt, err := s.Media.Open(id)
	if errors.Is(err, media.ErrNotFound) {
		writeError(w, http.StatusNotFound, apiError{Type: "not_found", Message: "no such file"})
		return
	}
	if err != nil {
		s.Log.Warn("files: open failed", "err", err)
		writeError(w, http.StatusInternalServerError, apiError{Type: "media_error", Message: "the file could not be read"})
		return
	}
	defer func() { _ = f.Close() }()
	disp := "attachment"
	name := id + ".bin"
	if ext, ok := extByType[mt]; ok {
		disp, name = "inline", id+ext
	}
	h := w.Header()
	h.Set("Content-Type", mt)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "sandbox")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Disposition", disp+`; filename="`+strings.ReplaceAll(name, `"`, "")+`"`)
	http.ServeContent(w, r, "", time.Time{}, f)
}
