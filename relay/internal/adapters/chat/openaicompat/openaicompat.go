// SPDX-License-Identifier: Apache-2.0

// Package openaicompat implements the chat adapter for OpenAI-compatible APIs.
package openaicompat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "openai-compat"

// maxBodyLen bounds a non-streaming upstream body.
const maxBodyLen = 32 << 20

func init() {
	chat.RegisterBuiltin(ProviderType, func(p config.Policy) chat.Adapter { return New(p) })
}

// Adapter is the openai-compat chat adapter.
type Adapter struct {
	policy config.Policy
	client *http.Client
}

// New returns an adapter using one http.Client whose dial timeout is
// p.ConnectTimeout. There is no overall client timeout: streams are long.
func New(p config.Policy) *Adapter {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DialContext = (&net.Dialer{Timeout: p.ConnectTimeout.Duration, KeepAlive: 30 * time.Second}).DialContext
	return &Adapter{policy: p, client: &http.Client{Transport: tr}}
}

// CloseIdleConnections closes idle upstream connections.
func (a *Adapter) CloseIdleConnections() { a.client.CloseIdleConnections() }

func (a *Adapter) newRequest(ctx context.Context, t chat.Target, key secrets.Secret, req ir.ChatRequest, stream bool) (*http.Request, error) {
	req = req.WithModel(t.Model)
	req.Stream = stream
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	url := strings.TrimRight(t.Provider.BaseURL, "/") + "/chat/completions"
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	hr.Header.Set("Content-Type", "application/json")
	if stream {
		hr.Header.Set("Accept", "text/event-stream")
	}
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("Authorization", "Bearer "+key.Value)
	}
	return hr, nil
}

// transportError classifies a failure to get a response.
func transportError(err error) error {
	if errors.Is(err, context.Canceled) {
		return err
	}
	return &chat.UpstreamError{Class: chat.ClassTimeout, Message: chat.TruncateMessage(err.Error())}
}

func statusError(resp *http.Response) error {
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	return &chat.UpstreamError{
		Class:      Classify(resp.StatusCode, b),
		Status:     resp.StatusCode,
		RetryAfter: resp.Header.Get("Retry-After"),
		Message:    chat.TruncateMessage(strings.TrimSpace(string(b))),
	}
}

// Chat sends a non-streaming request.
func (a *Adapter) Chat(ctx context.Context, t chat.Target, key secrets.Secret, req ir.ChatRequest) (*ir.ChatResponse, error) {
	hr, err := a.newRequest(ctx, t, key, req, false)
	if err != nil {
		return nil, err
	}
	resp, err := a.client.Do(hr)
	if err != nil {
		return nil, transportError(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, statusError(resp)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyLen))
	if err != nil {
		return nil, transportError(err)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(b, &obj); err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "invalid JSON from upstream"}
	}
	out := &ir.ChatResponse{Raw: b}
	if u, ok := obj["usage"]; ok {
		var uu struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
		}
		if json.Unmarshal(u, &uu) == nil {
			out.Usage = &ir.Usage{PromptTokens: uu.PromptTokens, CompletionTokens: uu.CompletionTokens}
		}
	}
	if req.Model != "" {
		if _, ok := obj["model"]; ok {
			m, _ := json.Marshal(req.Model)
			obj["model"] = m
			if raw, err := json.Marshal(obj); err == nil {
				out.Raw = raw
			}
		}
	}
	return out, nil
}

type event struct {
	data []byte
	err  error
}

// stream is a ChunkStream backed by one reader goroutine.
type stream struct {
	cancel    context.CancelFunc
	body      io.ReadCloser
	events    chan event
	done      chan struct{}
	wg        sync.WaitGroup
	closeOnce sync.Once
	idle      time.Duration
	first     *event
	finished  error
}

// ChatStream sends a streaming request and returns once the first chunk has
// arrived. Cancelling ctx aborts the upstream request.
func (a *Adapter) ChatStream(ctx context.Context, t chat.Target, key secrets.Secret, req ir.ChatRequest) (ir.ChunkStream, error) {
	sctx, cancel := context.WithCancel(ctx)
	hr, err := a.newRequest(sctx, t, key, req, true)
	if err != nil {
		cancel()
		return nil, err
	}
	var ttftExpired atomic.Bool
	ttft := time.AfterFunc(a.policy.TTFTTimeout.Duration, func() {
		ttftExpired.Store(true)
		cancel()
	})
	ttftErr := func() error {
		return &chat.UpstreamError{Class: chat.ClassTimeout, Message: "no first chunk within ttft_timeout"}
	}
	resp, err := a.client.Do(hr)
	if err != nil {
		ttft.Stop()
		cancel()
		if ttftExpired.Load() {
			return nil, ttftErr()
		}
		return nil, transportError(err)
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		ttft.Stop()
		err := statusError(resp)
		resp.Body.Close()
		cancel()
		return nil, err
	}
	s := &stream{cancel: cancel, body: resp.Body, events: make(chan event), done: make(chan struct{}), idle: a.policy.StreamIdleTimeout.Duration}
	s.wg.Add(1)
	go s.read()
	ev := <-s.events
	ttft.Stop()
	if ev.err != nil {
		s.Close()
		switch {
		case ttftExpired.Load():
			return nil, ttftErr()
		case errors.Is(ev.err, io.EOF):
			return nil, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "stream ended before first chunk"}
		case ctx.Err() != nil:
			return nil, ctx.Err()
		default:
			return nil, transportError(ev.err)
		}
	}
	s.first = &ev
	return s, nil
}

func (s *stream) read() {
	defer s.wg.Done()
	r := newSSEReader(s.body)
	for {
		data, err := r.next()
		if err == nil && string(data) == "[DONE]" {
			err = io.EOF
		}
		select {
		case s.events <- event{data: data, err: err}:
		case <-s.done:
			return
		}
		if err != nil {
			return
		}
	}
}

// Next returns the next chunk, io.EOF at the end, or a timeout UpstreamError
// when no chunk arrives within stream_idle_timeout.
func (s *stream) Next(ctx context.Context) (ir.Chunk, error) {
	if s.first != nil {
		ev := s.first
		s.first = nil
		return ir.Chunk{Data: ev.data}, nil
	}
	if s.finished != nil {
		return ir.Chunk{}, s.finished
	}
	timer := time.NewTimer(s.idle)
	defer timer.Stop()
	select {
	case ev := <-s.events:
		if ev.err != nil {
			if errors.Is(ev.err, io.EOF) {
				s.finished = io.EOF
			} else {
				s.finished = transportError(ev.err)
			}
			return ir.Chunk{}, s.finished
		}
		return ir.Chunk{Data: ev.data}, nil
	case <-timer.C:
		s.finished = &chat.UpstreamError{Class: chat.ClassTimeout, Message: "stream idle timeout"}
		s.cancel()
		return ir.Chunk{}, s.finished
	case <-ctx.Done():
		return ir.Chunk{}, ctx.Err()
	}
}

// Close aborts the upstream request and waits for the reader goroutine.
func (s *stream) Close() error {
	s.closeOnce.Do(func() {
		s.cancel()
		close(s.done)
		s.body.Close()
		s.wg.Wait()
	})
	return nil
}
