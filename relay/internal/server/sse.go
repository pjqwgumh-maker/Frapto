// SPDX-License-Identifier: Apache-2.0
package server

import (
	"encoding/json"
	"net/http"
)

// sseWriter writes "data: ..." events and flushes each one.
type sseWriter struct {
	w http.ResponseWriter
	f http.Flusher
}

func newSSEWriter(w http.ResponseWriter) *sseWriter {
	f, _ := w.(http.Flusher)
	return &sseWriter{w: w, f: f}
}

func (s *sseWriter) event(data []byte) error {
	if _, err := s.w.Write([]byte("data: ")); err != nil {
		return err
	}
	if _, err := s.w.Write(data); err != nil {
		return err
	}
	if _, err := s.w.Write([]byte("\n\n")); err != nil {
		return err
	}
	if s.f != nil {
		s.f.Flush()
	}
	return nil
}

func (s *sseWriter) done() error { return s.event([]byte("[DONE]")) }

func (s *sseWriter) streamError(msg string) error {
	b, err := json.Marshal(map[string]any{
		"object":  "chat.completion.chunk",
		"choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "error"}},
		"error":   map[string]string{"type": "upstream_stream_error", "message": msg},
		"frapto":  map[string]bool{"partial": true},
	})
	if err != nil {
		return err
	}
	return s.event(b)
}
