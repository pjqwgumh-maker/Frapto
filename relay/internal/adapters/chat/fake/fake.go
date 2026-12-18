// SPDX-License-Identifier: Apache-2.0

// Package fake is a scripted chat adapter for tests.
//
// Each provider's Fake.Script is consumed one entry per call, in order; the
// last entry repeats. Entries: "ok", "429", "429:<retry-after>", "401",
// "500", "400", "400:context_length", "quota", "content_filter", "ttft:<duration>", "drop:<n>".
package fake

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the provider type name of this adapter.
const ProviderType = "fake"

// Adapter is the scripted fake adapter. It counts calls per provider ID.
type Adapter struct {
	policy config.Policy
	mu     sync.Mutex
	calls  map[string]int
}

// New returns a fake adapter honouring p.TTFTTimeout for streams.
func New(p config.Policy) *Adapter { return &Adapter{policy: p, calls: map[string]int{}} }

// Calls returns how many times the provider with the given ID was called.
func (a *Adapter) Calls(providerID string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.calls[providerID]
}

func (a *Adapter) next(p *config.Provider) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := a.calls[p.ID]
	a.calls[p.ID] = n + 1
	if p.Fake == nil || len(p.Fake.Script) == 0 {
		return "ok"
	}
	if n >= len(p.Fake.Script) {
		n = len(p.Fake.Script) - 1
	}
	return p.Fake.Script[n]
}

type step struct {
	err   error
	delay time.Duration
	drop  int // -1: no drop
}

func parse(entry string) step {
	s := step{drop: -1}
	kind, arg, _ := strings.Cut(entry, ":")
	switch kind {
	case "ok":
	case "429":
		s.err = &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, RetryAfter: arg, Message: "fake rate limited"}
	case "401":
		s.err = &chat.UpstreamError{Class: chat.ClassAuth, Status: 401, Message: "fake unauthorized"}
	case "500":
		s.err = &chat.UpstreamError{Class: chat.ClassServer, Status: 500, Message: "fake server error"}
	case "quota":
		s.err = &chat.UpstreamError{Class: chat.ClassQuotaExhausted, Status: 429, Message: "fake quota exhausted"}
	case "content_filter":
		s.err = &chat.UpstreamError{Class: chat.ClassContentFilter, Status: 400, Message: "fake content filtered"}
	case "400":
		if arg == "context_length" {
			s.err = &chat.UpstreamError{Class: chat.ClassContextLength, Status: 400, Message: "fake context length exceeded"}
		} else {
			s.err = &chat.UpstreamError{Class: chat.ClassBadRequest, Status: 400, Message: "fake bad request"}
		}
	case "ttft":
		d, err := time.ParseDuration(arg)
		if err != nil {
			s.err = fmt.Errorf("fake: bad script entry %q", entry)
		}
		s.delay = d
	case "drop":
		n, err := strconv.Atoi(arg)
		if err != nil || n < 0 {
			s.err = fmt.Errorf("fake: bad script entry %q", entry)
		}
		s.drop = n
	default:
		s.err = fmt.Errorf("fake: bad script entry %q", entry)
	}
	return s
}

func wait(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func content(model string) string { return "fake response from " + model }

// Chat returns a scripted non-streaming response.
func (a *Adapter) Chat(ctx context.Context, t chat.Target, _ secrets.Secret, _ ir.ChatRequest) (*ir.ChatResponse, error) {
	s := parse(a.next(t.Provider))
	if s.err != nil {
		return nil, s.err
	}
	if err := wait(ctx, s.delay); err != nil {
		return nil, err
	}
	if s.drop >= 0 {
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: "fake connection dropped"}
	}
	raw, err := json.Marshal(map[string]any{
		"id": "fake-1", "object": "chat.completion", "model": t.Model,
		"choices": []any{map[string]any{"index": 0, "finish_reason": "stop",
			"message": map[string]any{"role": "assistant", "content": content(t.Model)}}},
		"usage": map[string]any{"prompt_tokens": 1, "completion_tokens": 4, "total_tokens": 5},
	})
	if err != nil {
		return nil, err
	}
	return &ir.ChatResponse{Raw: raw, Usage: &ir.Usage{PromptTokens: 1, CompletionTokens: 4}}, nil
}

// ChatStream returns after the first chunk is ready, like openai-compat:
// TTFT expiry is a timeout UpstreamError and ctx cancellation aborts.
func (a *Adapter) ChatStream(ctx context.Context, t chat.Target, _ secrets.Secret, _ ir.ChatRequest) (ir.ChunkStream, error) {
	s := parse(a.next(t.Provider))
	if s.err != nil {
		return nil, s.err
	}
	if ttft := a.policy.TTFTTimeout.Duration; ttft > 0 && s.delay >= ttft {
		if err := wait(ctx, ttft); err != nil {
			return nil, err
		}
		return nil, &chat.UpstreamError{Class: chat.ClassTimeout, Message: "no first chunk within ttft_timeout"}
	}
	if err := wait(ctx, s.delay); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	words := strings.SplitAfter(content(t.Model), " ")
	parts := []string{words[0], words[1], strings.Join(words[2:], "")}
	var chunks [][]byte
	for _, p := range parts {
		b, err := json.Marshal(map[string]any{
			"id": "fake-1", "object": "chat.completion.chunk", "model": t.Model,
			"choices": []any{map[string]any{"index": 0, "delta": map[string]any{"content": p}}},
		})
		if err != nil {
			return nil, err
		}
		chunks = append(chunks, b)
	}
	end := error(io.EOF)
	if s.drop >= 0 {
		if s.drop == 0 {
			return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: "stream ended before first chunk"}
		}
		end = &chat.UpstreamError{Class: chat.ClassServer, Message: "fake connection dropped"}
		full := chunks
		chunks = nil
		for i := 0; i < s.drop; i++ {
			chunks = append(chunks, full[i%len(full)])
		}
	}
	return &stream{chunks: chunks, end: end}, nil
}

type stream struct {
	chunks [][]byte
	end    error
}

func (s *stream) Next(ctx context.Context) (ir.Chunk, error) {
	if err := ctx.Err(); err != nil {
		return ir.Chunk{}, err
	}
	if len(s.chunks) == 0 {
		return ir.Chunk{}, s.end
	}
	c := s.chunks[0]
	s.chunks = s.chunks[1:]
	return ir.Chunk{Data: c}, nil
}

func (s *stream) Close() error { return nil }

// ListModels returns the provider's scripted models.
func (a *Adapter) ListModels(_ context.Context, p *config.Provider, _ secrets.Secret) ([]string, error) {
	if p.Fake == nil {
		return nil, nil
	}
	return append([]string(nil), p.Fake.Models...), nil
}
