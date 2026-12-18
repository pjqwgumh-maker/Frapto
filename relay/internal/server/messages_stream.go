// SPDX-License-Identifier: Apache-2.0
package server

import (
	"errors"
	"fmt"
	"net/http"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/anthropic"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// messagesStream writes a /v1/messages stream as Anthropic SSE events.
type messagesStream struct{ enc *anthropic.StreamEncoder }

func newMessagesStream(w http.ResponseWriter, model string) messagesStream {
	var flush func()
	if f, ok := w.(http.Flusher); ok {
		flush = f.Flush
	}
	return messagesStream{anthropic.NewStreamEncoder(w, flush, model)}
}

func (m messagesStream) chunk(data []byte) error {
	err := m.enc.Chunk(data)
	var we *anthropic.WriteError
	if errors.As(err, &we) {
		return fmt.Errorf("%w: %w", errClientGone, err)
	}
	return err
}

func (m messagesStream) done(usage ir.Usage) error { return m.enc.Finish(&usage) }

// fail sends an "error" event; message_stop is never sent after it.
func (m messagesStream) fail(msg string) error { return m.enc.Error(errAPI, msg) }
