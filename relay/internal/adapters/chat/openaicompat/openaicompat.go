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
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/internal/streamutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "openai-compat"

// maxBodyLen bounds a non-streaming upstream body.
const maxBodyLen = 32 << 20

// maxIdleConnsPerHost bounds pooled idle upstream connections per host.
const maxIdleConnsPerHost = 100

// Adapter is the openai-compat chat adapter.
type Adapter struct {
	policy config.Policy
	client *http.Client
}

// New returns an adapter using one http.Client whose dial timeout is
// p.ConnectTimeout. There is no overall client timeout: streams are long.
// Idle connections per host are raised from net/http's default of 2 so
// concurrent streams to one provider reuse pooled connections.
func New(p config.Policy) *Adapter {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConnsPerHost = maxIdleConnsPerHost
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

// transportError classifies a failure to get a response. The message is
// generic so that upstream URLs never reach responses or logs.
func transportError(err error) error {
	if errors.Is(err, context.Canceled) {
		return err
	}
	return &chat.UpstreamError{Class: chat.ClassTimeout, Message: "upstream connection failed"}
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
	defer func() { _ = resp.Body.Close() }()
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
	out.Raw = rewriteObjModel(b, obj, req.Model)
	return out, nil
}

// rewriteObjModel replaces a top-level "model" in obj (decoded from raw).
func rewriteObjModel(raw []byte, obj map[string]json.RawMessage, model string) []byte {
	if model == "" {
		return raw
	}
	if _, ok := obj["model"]; !ok {
		return raw
	}
	m, _ := json.Marshal(model)
	obj["model"] = m
	if out, err := json.Marshal(obj); err == nil {
		return out
	}
	return raw
}

// rewriteModel replaces the top-level "model" of a JSON chunk; other data is returned unchanged.
func rewriteModel(data []byte, model string) []byte {
	if model == "" || !bytes.Contains(data, []byte(`"model"`)) {
		return data
	}
	var obj map[string]json.RawMessage
	if json.Unmarshal(data, &obj) != nil {
		return data
	}
	return rewriteObjModel(data, obj, model)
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
	return streamutil.Open(ctx, a.client, hr, cancel, streamutil.Config{
		TTFT: a.policy.TTFTTimeout.Duration,
		Idle: a.policy.StreamIdleTimeout.Duration,
		Convert: func(data []byte) ([][]byte, error) {
			if string(data) == "[DONE]" {
				return nil, io.EOF
			}
			return [][]byte{rewriteModel(data, req.Model)}, nil
		},
		StatusError:    statusError,
		TransportError: transportError,
	})
}
