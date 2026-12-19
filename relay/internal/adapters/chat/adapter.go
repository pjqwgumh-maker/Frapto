// SPDX-License-Identifier: Apache-2.0

// Package chat defines the chat adapter interface and error classification.
package chat

import (
	"context"
	"fmt"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ErrClass classifies an upstream failure for fallback and cooldown decisions.
type ErrClass string

// Error classes (spec §5.6).
const (
	ClassRateLimited    ErrClass = "rate_limited"
	ClassAuth           ErrClass = "auth"
	ClassServer         ErrClass = "server"
	ClassTimeout        ErrClass = "timeout"
	ClassContextLength  ErrClass = "context_length"
	ClassBadRequest     ErrClass = "bad_request"
	ClassQuotaExhausted ErrClass = "quota_exhausted"
	ClassContentFilter  ErrClass = "content_filter"
)

// MaxMessageLen is the maximum length, in characters, of UpstreamError.Message.
const MaxMessageLen = 500

// UpstreamError is a classified failure from an upstream provider.
type UpstreamError struct {
	Class      ErrClass
	Status     int
	RetryAfter string // raw Retry-After header; health interprets it
	Message    string // upstream message, at most MaxMessageLen characters
	// NotSent is set when the request certainly never reached the provider
	// (a connect or dial failure). With Status != 0 it is how a caller knows
	// that the provider did not accept the request.
	NotSent bool
}

func (e *UpstreamError) Error() string {
	if e.Status != 0 {
		return fmt.Sprintf("upstream %s (status %d): %s", e.Class, e.Status, e.Message)
	}
	return fmt.Sprintf("upstream %s: %s", e.Class, e.Message)
}

// TruncateMessage cuts s to MaxMessageLen characters.
func TruncateMessage(s string) string {
	r := []rune(s)
	if len(r) > MaxMessageLen {
		return string(r[:MaxMessageLen])
	}
	return s
}

// Target is one provider and the model name to send it (provider prefix removed).
type Target struct {
	Provider *config.Provider
	Model    string
}

// Adapter talks to one kind of upstream provider.
type Adapter interface {
	Chat(ctx context.Context, t Target, key secrets.Secret, req ir.ChatRequest) (*ir.ChatResponse, error)
	ChatStream(ctx context.Context, t Target, key secrets.Secret, req ir.ChatRequest) (ir.ChunkStream, error)
}

// ModelLister is implemented by adapters that can list a provider's models.
// Returned IDs are the names to send upstream (no provider prefix).
type ModelLister interface {
	ListModels(ctx context.Context, p *config.Provider, key secrets.Secret) ([]string, error)
}
