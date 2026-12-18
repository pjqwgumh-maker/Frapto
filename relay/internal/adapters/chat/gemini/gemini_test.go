// SPDX-License-Identifier: Apache-2.0
package gemini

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
	return chat.Target{Provider: &config.Provider{ID: "gemini", Type: ProviderType, BaseURL: url, Headers: map[string]string{"X-Extra": "1"}}, Model: "gemini-x"}
}

func req(t *testing.T) ir.ChatRequest {
	var r ir.ChatRequest
	require.NoError(t, json.Unmarshal([]byte(`{"model":"gemini/flash","messages":[{"role":"user","content":"hi"}]}`), &r))
	return r
}

func key(v string) secrets.Secret { return secrets.Secret{Value: v} }

func sse(w http.ResponseWriter, data string) {
	_, _ = fmt.Fprintf(w, "data: %s\r\n\r\n", data)
	w.(http.Flusher).Flush()
}

func TestKeyInHeaderNotURL(t *testing.T) {
	var h http.Header
	var uri string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h, uri = r.Header.Clone(), r.URL.RequestURI()
		_, _ = io.WriteString(w, `{"responseId":"r","candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":1}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	resp, err := a.Chat(context.Background(), target(srv.URL+"/"), key("secret-key-1"), req(t))
	require.NoError(t, err)
	require.Equal(t, "/v1beta/models/gemini-x:generateContent", uri)
	require.NotContains(t, uri, "secret-key-1")
	require.Equal(t, "secret-key-1", h.Get("x-goog-api-key"))
	require.Equal(t, "1", h.Get("X-Extra"))
	require.Equal(t, "application/json", h.Get("content-type"))
	require.Equal(t, &ir.Usage{PromptTokens: 2, CompletionTokens: 1}, resp.Usage)
	require.Contains(t, string(resp.Raw), `"model":"gemini/flash"`)
	require.Contains(t, string(resp.Raw), `"content":"ok"`)

	// Streaming uses the same header and only alt=sse in the query.
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h, uri = r.Header.Clone(), r.URL.RequestURI()
		sse(w, `{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}`)
	}))
	defer srv2.Close()
	s, err := a.ChatStream(context.Background(), target(srv2.URL), key("secret-key-1"), req(t))
	require.NoError(t, err)
	require.NoError(t, s.Close())
	require.Equal(t, "/v1beta/models/gemini-x:streamGenerateContent?alt=sse", uri)
	require.Equal(t, "secret-key-1", h.Get("x-goog-api-key"))
}

func TestDefaultBaseURL(t *testing.T) {
	require.Equal(t, "https://generativelanguage.googleapis.com/v1beta/models/m:generateContent", endpoint(&config.Provider{}, "m", false))
	require.Equal(t, "http://x/v1beta/models/m:streamGenerateContent?alt=sse", endpoint(&config.Provider{BaseURL: "http://x/"}, "models/m", true))
}

func TestChatErrorIsClassified(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "3")
		w.WriteHeader(429)
		_, _ = io.WriteString(w, `{"error":{"code":429,"message":"slow down","status":"RESOURCE_EXHAUSTED"}}`)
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

func TestChatSafetyBlockIsContentFilter(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"promptFeedback":{"blockReason":"SAFETY"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	_, err := a.Chat(context.Background(), target(srv.URL), key("k1"), req(t))
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassContentFilter, ue.Class)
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

func collect(t *testing.T, s ir.ChunkStream) []chunk {
	var got []chunk
	for {
		c, err := s.Next(context.Background())
		if errors.Is(err, io.EOF) {
			return got
		}
		require.NoError(t, err)
		var ch chunk
		require.NoError(t, json.Unmarshal(c.Data, &ch), string(c.Data))
		require.Equal(t, "chat.completion.chunk", ch.Object)
		require.Equal(t, "gemini/flash", ch.Model)
		require.Equal(t, "resp_1", ch.ID)
		require.Len(t, ch.Choices, 1)
		got = append(got, ch)
	}
}

// Tool-call IDs for the two calls of response resp_1 in TestStreamConverts.
const (
	streamIDA = "call_e0d43553468426b85ce"
	streamIDB = "call_cae81476ae4ea7094bc"
)

func TestStreamConverts(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		sse(w, `{"responseId":"resp_1","candidates":[{"content":{"role":"model","parts":[{"text":"hmm","thought":true}]}}]}`)
		sse(w, `{"responseId":"resp_1","candidates":[{"content":{"role":"model","parts":[{"text":"Hel"}]}}]}`)
		sse(w, `{"responseId":"resp_1","candidates":[{"content":{"role":"model","parts":[{"text":"lo"},{"functionCall":{"name":"get_weather","args":{"city":"Tokyo"}},"thoughtSignature":"c2lnLTE="}]}}]}`)
		sse(w, `{"responseId":"resp_1","candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"get_weather","args":{"city":"Osaka","unit":"c"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":12,"thoughtsTokenCount":3}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.NoError(t, err)
	defer func() { require.NoError(t, s.Close()) }()
	got := collect(t, s)
	delta := func(i int) string {
		b, _ := json.Marshal(got[i].Choices[0].Delta)
		return string(b)
	}
	require.Len(t, got, 7)
	require.JSONEq(t, `{"role":"assistant","content":""}`, delta(0))
	require.JSONEq(t, `{"reasoning":"hmm"}`, delta(1))
	require.JSONEq(t, `{"content":"Hel"}`, delta(2))
	require.JSONEq(t, `{"content":"lo"}`, delta(3))
	// IDs are the same as FromGemini gives for a response with responseId resp_1 (TestStreamIDsMatchNonStream).
	require.JSONEq(t, `{"tool_calls":[{"index":0,"id":"`+streamIDA+`","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tokyo\"}"},"extra_content":{"google":{"thought_signature":"c2lnLTE="}}}]}`, delta(4))
	require.JSONEq(t, `{"tool_calls":[{"index":1,"id":"`+streamIDB+`","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Osaka\",\"unit\":\"c\"}"}}]}`, delta(5))
	require.JSONEq(t, `{}`, delta(6))
	for i := 0; i < 6; i++ {
		require.Nil(t, got[i].Choices[0].FinishReason, "chunk %d", i)
	}
	require.Equal(t, "tool_calls", *got[6].Choices[0].FinishReason)
	require.Equal(t, map[string]int{"prompt_tokens": 10, "completion_tokens": 15, "total_tokens": 25}, got[6].Usage)
}

func TestStreamSafetyBlockIsContentFilter(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, `{"promptFeedback":{"blockReason":"SAFETY"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.Nil(t, s)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassContentFilter, ue.Class)
}

func TestStreamErrorPayload(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, `{"responseId":"resp_1","candidates":[{"content":{"parts":[{"text":"a"}]}}]}`)
		sse(w, `{"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}`)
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
	require.Equal(t, "The model is overloaded.", ue.Message)
}

func TestStreamEOFBeforeFinishIsError(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, `{"responseId":"resp_1","candidates":[{"content":{"parts":[{"text":"a"}]}}]}`)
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
}

func TestStreamClientCancelNoLeak(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	gone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, `{"responseId":"resp_1","candidates":[{"content":{"parts":[{"text":"a"}]}}]}`)
		<-r.Context().Done()
		close(gone)
	}))
	defer srv.Close()
	a := New(policy(time.Second, 10*time.Second))
	defer a.CloseIdleConnections()
	ctx, cancel := context.WithCancel(context.Background())
	s, err := a.ChatStream(ctx, target(srv.URL), key("k1"), req(t))
	require.NoError(t, err)
	for i := 0; i < 2; i++ { // role chunk, then "a"
		_, err = s.Next(ctx)
		require.NoError(t, err)
	}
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

func TestStreamStatusErrorClassified(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(403)
		_, _ = io.WriteString(w, `{"error":{"status":"PERMISSION_DENIED"}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t))
	require.Nil(t, s)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassAuth, ue.Class)
	require.Equal(t, 403, ue.Status)
}
