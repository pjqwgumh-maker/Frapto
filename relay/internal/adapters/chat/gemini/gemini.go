// SPDX-License-Identifier: Apache-2.0

// Package gemini implements the chat adapter for the Google Gemini API.
package gemini

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "gemini"

// DefaultBaseURL is used when the provider sets no base_url.
const DefaultBaseURL = "https://generativelanguage.googleapis.com"

// maxBodyLen bounds a non-streaming upstream body.
const maxBodyLen = 32 << 20

// Adapter is the Gemini chat adapter.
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

// endpoint builds the request URL. The API key is never part of it: it is
// sent in the x-goog-api-key header.
func endpoint(p *config.Provider, model string, stream bool) string {
	base := p.BaseURL
	if base == "" {
		base = DefaultBaseURL
	}
	u := strings.TrimRight(base, "/") + "/v1beta/models/" + url.PathEscape(strings.TrimPrefix(model, "models/"))
	if stream {
		return u + ":streamGenerateContent?alt=sse"
	}
	return u + ":generateContent"
}

func (a *Adapter) newRequest(ctx context.Context, t chat.Target, key secrets.Secret, req ir.ChatRequest, stream bool) (*http.Request, error) {
	body, err := ToGemini(req)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: chat.TruncateMessage(err.Error())}
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint(t.Provider, t.Model, stream), bytes.NewReader(body))
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid upstream request"}
	}
	hr.Header.Set("content-type", "application/json")
	if stream {
		hr.Header.Set("Accept", "text/event-stream")
	}
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("x-goog-api-key", key.Value)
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
	out, usage, err := FromGemini(b, req.Model, NewToolIDs())
	if err != nil {
		var ue *chat.UpstreamError
		if errors.As(err, &ue) {
			ue.Status = resp.StatusCode
			return nil, ue
		}
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: chat.TruncateMessage(err.Error())}
	}
	return &ir.ChatResponse{Raw: out, Usage: usage}, nil
}
