// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

func policy(ttft, idle time.Duration) config.Policy {
	return config.Policy{
		TTFTTimeout:       config.Duration{Duration: ttft},
		StreamIdleTimeout: config.Duration{Duration: idle},
		ConnectTimeout:    config.Duration{Duration: time.Second},
	}
}

func target(url string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "anthropic", Type: ProviderType, BaseURL: url, Headers: map[string]string{"X-Extra": "1"}}, Model: "claude-x"}
}

func req(t *testing.T) ir.ChatRequest {
	var r ir.ChatRequest
	require.NoError(t, json.Unmarshal([]byte(`{"model":"anthropic/claude","messages":[{"role":"user","content":"hi"}]}`), &r))
	return r
}

func key(v string) secrets.Secret { return secrets.Secret{Value: v} }

func sse(w http.ResponseWriter, event, data string) {
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, data)
	w.(http.Flusher).Flush()
}

func TestHeadersAndMaxTokensDefault(t *testing.T) {
	var h http.Header
	var path string
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h, path = r.Header.Clone(), r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = io.WriteString(w, `{"id":"m","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn","usage":{"input_tokens":2,"output_tokens":1}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	resp, err := a.Chat(context.Background(), target(srv.URL+"/"), key("k1"), req(t))
	require.NoError(t, err)
	require.Equal(t, "/v1/messages", path)
	require.Equal(t, "k1", h.Get("x-api-key"))
	require.Equal(t, "2023-06-01", h.Get("anthropic-version"))
	require.Equal(t, "application/json", h.Get("content-type"))
	require.Equal(t, "1", h.Get("X-Extra"))
	_, hasAuth := h["Authorization"]
	require.False(t, hasAuth)
	require.Equal(t, float64(4096), body["max_tokens"])
	require.Equal(t, "claude-x", body["model"])
	_, hasStream := body["stream"]
	require.False(t, hasStream)
	require.Equal(t, &ir.Usage{PromptTokens: 2, CompletionTokens: 1}, resp.Usage)
	require.Contains(t, string(resp.Raw), `"model":"anthropic/claude"`)
	require.Contains(t, string(resp.Raw), `"content":"ok"`)
}

func TestDefaultBaseURL(t *testing.T) {
	require.Equal(t, "https://api.anthropic.com/v1/messages", endpoint(&config.Provider{}))
	require.Equal(t, "http://x/v1/messages", endpoint(&config.Provider{BaseURL: "http://x/"}))
}

func TestChatErrorIsClassified(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "3")
		w.WriteHeader(429)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	_, err := a.Chat(context.Background(), target(srv.URL), key("k1"), req(t))
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassRateLimited, ue.Class)
	require.Equal(t, "3", ue.RetryAfter)
}

func TestChatConnectErrorIsGenericTimeout(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	_, err := New(policy(time.Second, time.Second)).Chat(context.Background(), target(url), key("k1"), req(t))
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassTimeout, ue.Class)
	require.NotContains(t, ue.Message, strings.TrimPrefix(url, "http://"))
}

type chunk struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Model   string `json:"model"`
	Choices []struct {
		Delta        map[string]any `json:"delta"`
		FinishReason *string        `json:"finish_reason"`
	} `json:"choices"`
	Usage map[string]int `json:"usage"`
}

func TestStreamConvertsTextAndToolDeltas(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		require.Equal(t, "text/event-stream", r.Header.Get("Accept"))
		w.Header().Set("Content-Type", "text/event-stream")
		sse(w, "message_start", `{"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-x","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}`)
		sse(w, "ping", `{"type":"ping"}`)
		sse(w, "content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
		sse(w, "content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}`)
		sse(w, "content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}`)
		sse(w, "content_block_stop", `{"type":"content_block_stop","index":0}`)
		sse(w, "content_block_start", `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{}}}`)
		sse(w, "content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"city\":"}}`)
		sse(w, "content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"Tokyo\"}"}}`)
		sse(w, "content_block_stop", `{"type":"content_block_stop","index":1}`)
		sse(w, "content_block_start", `{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_2","name":"get_time","input":{}}}`)
		sse(w, "content_block_stop", `{"type":"content_block_stop","index":2}`)
		sse(w, "message_delta", `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}`)
		sse(w, "message_stop", `{"type":"message_stop"}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.NoError(t, err)
	defer func() { require.NoError(t, s.Close()) }()
	require.Equal(t, true, body["stream"])

	var got []chunk
	for {
		c, err := s.Next(context.Background())
		if errors.Is(err, io.EOF) {
			break
		}
		require.NoError(t, err)
		var ch chunk
		require.NoError(t, json.Unmarshal(c.Data, &ch), string(c.Data))
		require.Equal(t, "msg_1", ch.ID)
		require.Equal(t, "chat.completion.chunk", ch.Object)
		require.Equal(t, "anthropic/claude", ch.Model)
		require.Len(t, ch.Choices, 1)
		got = append(got, ch)
	}
	delta := func(i int) string {
		b, _ := json.Marshal(got[i].Choices[0].Delta)
		return string(b)
	}
	require.Len(t, got, 8)
	require.JSONEq(t, `{"role":"assistant","content":""}`, delta(0))
	require.JSONEq(t, `{"content":"Hel"}`, delta(1))
	require.JSONEq(t, `{"content":"lo"}`, delta(2))
	require.JSONEq(t, `{"tool_calls":[{"index":0,"id":"toolu_1","type":"function","function":{"name":"get_weather","arguments":""}}]}`, delta(3))
	require.JSONEq(t, `{"tool_calls":[{"index":0,"function":{"arguments":"{\"city\":"}}]}`, delta(4))
	require.JSONEq(t, `{"tool_calls":[{"index":0,"function":{"arguments":"\"Tokyo\"}"}}]}`, delta(5))
	require.JSONEq(t, `{"tool_calls":[{"index":1,"id":"toolu_2","type":"function","function":{"name":"get_time","arguments":""}}]}`, delta(6))
	require.JSONEq(t, `{}`, delta(7))
	for i := 0; i < 7; i++ {
		require.Nil(t, got[i].Choices[0].FinishReason, "chunk %d", i)
	}
	require.Equal(t, "tool_calls", *got[7].Choices[0].FinishReason)
	require.Equal(t, map[string]int{"prompt_tokens": 10, "completion_tokens": 15, "total_tokens": 25}, got[7].Usage)
}

func TestStreamErrorEvent(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "message_start", `{"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":1}}}`)
		sse(w, "content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"a"}}`)
		sse(w, "error", `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.NoError(t, err)
	defer func() { require.NoError(t, s.Close()) }()
	for i := 0; i < 2; i++ {
		_, err = s.Next(context.Background())
		require.NoError(t, err)
	}
	_, err = s.Next(context.Background())
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Equal(t, "Overloaded", ue.Message)
	_, err = s.Next(context.Background())
	require.ErrorAs(t, err, &ue)
}

func TestStreamErrorEventBeforeFirstChunk(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "error", `{"type":"error","error":{"type":"rate_limit_error","message":"slow"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.Nil(t, s)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassRateLimited, ue.Class)
}

func TestStreamClientCancelNoLeak(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	gone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "message_start", `{"type":"message_start","message":{"id":"msg_1"}}`)
		<-r.Context().Done()
		close(gone)
	}))
	defer srv.Close()
	a := New(policy(time.Second, 10*time.Second))
	defer a.CloseIdleConnections()
	ctx, cancel := context.WithCancel(context.Background())
	s, err := a.ChatStream(ctx, target(srv.URL), key("k1"), req(t))
	require.NoError(t, err)
	_, err = s.Next(ctx)
	require.NoError(t, err)
	cancel()
	select {
	case <-gone:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream not cancelled")
	}
	_, err = s.Next(context.Background())
	require.Error(t, err)
	require.False(t, errors.Is(err, io.EOF))
	require.NoError(t, s.Close())
}

func TestStreamTTFTTimeout(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "ping", `{"type":"ping"}`)
		select {
		case <-time.After(time.Second):
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	a := New(policy(100*time.Millisecond, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.Nil(t, s)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassTimeout, ue.Class)
}

func TestStreamIdleTimeout(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "message_start", `{"type":"message_start","message":{"id":"msg_1"}}`)
		<-r.Context().Done()
	}))
	defer srv.Close()
	a := New(policy(time.Second, 100*time.Millisecond))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.NoError(t, err)
	_, err = s.Next(context.Background())
	require.NoError(t, err)
	_, err = s.Next(context.Background())
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassTimeout, ue.Class)
	require.NoError(t, s.Close())
}

func TestStreamEOFBeforeMessageStopIsError(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "message_start", `{"type":"message_start","message":{"id":"msg_1"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.NoError(t, err)
	defer func() { require.NoError(t, s.Close()) }()
	_, err = s.Next(context.Background())
	require.NoError(t, err)
	_, err = s.Next(context.Background())
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
}

func TestStreamStatusErrorClassified(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(529)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"overloaded_error"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.Nil(t, s)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Equal(t, 529, ue.Status)
}
