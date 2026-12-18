// SPDX-License-Identifier: Apache-2.0

// Package anthropic implements the chat adapter for the Anthropic Messages API.
package anthropic

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "anthropic"

// DefaultBaseURL is used when the provider sets no base_url.
const DefaultBaseURL = "https://api.anthropic.com"

const apiVersion = "2023-06-01"

// maxBodyLen bounds a non-streaming upstream body.
const maxBodyLen = 32 << 20

// Adapter is the Anthropic chat adapter.
type Adapter struct {
	policy config.Policy
	client *http.Client
}

// New returns an adapter using one http.Client whose dial timeout is
// p.ConnectTimeout. There is no overall client timeout: streams are long.
func New(p config.Policy) *Adapter {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConnsPerHost = 100 // reuse pooled conns for concurrent streams (default is 2)
	tr.DialContext = (&net.Dialer{Timeout: p.ConnectTimeout.Duration, KeepAlive: 30 * time.Second}).DialContext
	return &Adapter{policy: p, client: &http.Client{Transport: tr}}
}

// CloseIdleConnections closes idle upstream connections.
func (a *Adapter) CloseIdleConnections() { a.client.CloseIdleConnections() }

func endpoint(p *config.Provider) string {
	base := p.BaseURL
	if base == "" {
		base = DefaultBaseURL
	}
	return strings.TrimRight(base, "/") + "/v1/messages"
}

func (a *Adapter) newRequest(ctx context.Context, t chat.Target, key secrets.Secret, req ir.ChatRequest, stream bool) (*http.Request, error) {
	req.Stream = stream
	body, err := ToAnthropic(req, t.Model)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: chat.TruncateMessage(err.Error())}
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint(t.Provider), bytes.NewReader(body))
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid upstream request"}
	}
	hr.Header.Set("content-type", "application/json")
	hr.Header.Set("anthropic-version", apiVersion)
	if stream {
		hr.Header.Set("Accept", "text/event-stream")
	}
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("x-api-key", key.Value)
	}
	return hr, nil
}

// transportError classifies a failure to talk to the upstream. The message is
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
	out, usage, err := FromAnthropic(b, req.Model)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: chat.TruncateMessage(err.Error())}
	}
	return &ir.ChatResponse{Raw: out, Usage: usage}, nil
}
