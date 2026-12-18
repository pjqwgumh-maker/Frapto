// SPDX-License-Identifier: Apache-2.0
package openaicompat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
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
	return chat.Target{Provider: &config.Provider{ID: "groq", Type: "openai-compat", BaseURL: url, Headers: map[string]string{"X-Extra": "1"}}, Model: "llama"}
}

func req(t *testing.T, stream bool) ir.ChatRequest {
	var r ir.ChatRequest
	require.NoError(t, json.Unmarshal([]byte(fmt.Sprintf(`{"model":"groq/llama","messages":[{"role":"user","content":"hi"}],"stream":%v}`, stream)), &r))
	return r
}

func key(v string) secrets.Secret { return secrets.Secret{Value: v} }

func TestChatSendsAuthAndRewritesModel(t *testing.T) {
	var gotAuth, gotExtra, gotModel string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/chat/completions", r.URL.Path)
		gotAuth = r.Header.Get("Authorization")
		gotExtra = r.Header.Get("X-Extra")
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		gotModel, _ = body["model"].(string)
		_, _ = io.WriteString(w, `{"id":"x","model":"llama","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5}}`)
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	resp, err := a.Chat(context.Background(), target(srv.URL), key("k1"), req(t, false))
	require.NoError(t, err)
	require.Equal(t, "Bearer k1", gotAuth)
	require.Equal(t, "1", gotExtra)
	require.Equal(t, "llama", gotModel)
	require.Equal(t, &ir.Usage{PromptTokens: 3, CompletionTokens: 5}, resp.Usage)
	require.Contains(t, string(resp.Raw), `"model":"groq/llama"`)
}

func TestChatNoAuthHeaderWithoutKey(t *testing.T) {
	var had bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, had = r.Header["Authorization"]
		_, _ = io.WriteString(w, `{"choices":[]}`)
	}))
	defer srv.Close()
	_, err := New(policy(time.Second, time.Second)).Chat(context.Background(), target(srv.URL), key(""), req(t, false))
	require.NoError(t, err)
	require.False(t, had)
}

func TestChatErrorIsClassifiedAndTruncated(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(500)
		_, _ = w.Write(make([]byte, 2000))
	}))
	defer srv.Close()
	_, err := New(policy(time.Second, time.Second)).Chat(context.Background(), target(srv.URL), key("k1"), req(t, false))
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.LessOrEqual(t, len([]rune(ue.Message)), 500)
}

func TestChatConnectErrorIsTimeout(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	_, err := New(policy(time.Second, time.Second)).Chat(context.Background(), target(url), key("k1"), req(t, false))
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassTimeout, ue.Class)
}

func sse(w http.ResponseWriter, s string) {
	_, _ = io.WriteString(w, s)
	w.(http.Flusher).Flush()
}

func TestStreamYieldsChunksUntilDone(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		sse(w, ": keepalive\n\n")
		for i := 0; i < 3; i++ {
			sse(w, fmt.Sprintf("data: {\"i\":%d}\n\n", i))
		}
		sse(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t, true))
	require.NoError(t, err)
	for i := 0; i < 3; i++ {
		c, err := s.Next(context.Background())
		require.NoError(t, err)
		require.Equal(t, fmt.Sprintf(`{"i":%d}`, i), string(c.Data))
	}
	_, err = s.Next(context.Background())
	require.ErrorIs(t, err, io.EOF)
	require.NoError(t, s.Close())
	a.CloseIdleConnections()
}

func streamErr(t *testing.T, p config.Policy, h http.HandlerFunc) *chat.UpstreamError {
	srv := httptest.NewServer(h)
	defer srv.Close()
	a := New(p)
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t, true))
	require.Nil(t, s)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	return ue
}

func TestStreamTTFTTimeout(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	ue := streamErr(t, policy(100*time.Millisecond, time.Second), func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(300 * time.Millisecond):
		case <-r.Context().Done():
		}
	})
	require.Equal(t, chat.ClassTimeout, ue.Class)
}

func TestStreamTTFTTimeoutAfterHeaders(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	ue := streamErr(t, policy(100*time.Millisecond, time.Second), func(w http.ResponseWriter, r *http.Request) {
		sse(w, ": hello\n\n")
		select {
		case <-time.After(300 * time.Millisecond):
		case <-r.Context().Done():
		}
	})
	require.Equal(t, chat.ClassTimeout, ue.Class)
}

func TestStreamEOFBeforeFirstChunkIsServerError(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	ue := streamErr(t, policy(time.Second, time.Second), func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
	})
	require.Equal(t, chat.ClassServer, ue.Class)
}

func TestStreamIdleTimeout(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "data: {}\n\n")
		<-r.Context().Done()
	}))
	defer srv.Close()
	a := New(policy(time.Second, 100*time.Millisecond))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t, true))
	require.NoError(t, err)
	_, err = s.Next(context.Background())
	require.NoError(t, err)
	_, err = s.Next(context.Background())
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassTimeout, ue.Class)
	require.NoError(t, s.Close())
}

func TestStreamCtxCancelAbortsUpstream(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	gone := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "data: {}\n\n")
		<-r.Context().Done()
		close(gone)
	}))
	defer srv.Close()
	a := New(policy(time.Second, 10*time.Second))
	defer a.CloseIdleConnections()
	ctx, cancel := context.WithCancel(context.Background())
	s, err := a.ChatStream(ctx, target(srv.URL), key("k1"), req(t, true))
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

func TestStream429ReturnsRetryAfter(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	ue := streamErr(t, policy(time.Second, time.Second), func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(429)
		_, _ = io.WriteString(w, `{"error":{"message":"slow down"}}`)
	})
	require.Equal(t, chat.ClassRateLimited, ue.Class)
	require.Equal(t, "7", ue.RetryAfter)
	require.Equal(t, 429, ue.Status)
}

func TestStreamRewritesChunkModel(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sse(w, "data: {\"model\":\"llama\",\"i\":0}\n\n")
		sse(w, "data: {\"i\":1}\n\n")
		sse(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()
	a := New(policy(time.Second, time.Second))
	defer a.CloseIdleConnections()
	s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t, true))
	require.NoError(t, err)
	defer func() { require.NoError(t, s.Close()) }()
	c, err := s.Next(context.Background())
	require.NoError(t, err)
	require.JSONEq(t, `{"model":"groq/llama","i":0}`, string(c.Data))
	c, err = s.Next(context.Background())
	require.NoError(t, err)
	require.Equal(t, `{"i":1}`, string(c.Data))
}

func TestStreamTTFTRaceNeverReturnsDeadStream(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	const d = 20 * time.Millisecond
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		time.Sleep(d)
		sse(w, "data: {\"i\":0}\n\n")
		sse(w, "data: {\"i\":1}\n\n")
		sse(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()
	a := New(policy(d, time.Second))
	defer a.CloseIdleConnections()
	for i := 0; i < 50; i++ {
		s, err := a.ChatStream(context.Background(), target(srv.URL), key("k1"), req(t, true))
		if err != nil {
			var ue *chat.UpstreamError
			require.ErrorAs(t, err, &ue, "iteration %d", i)
			require.Equal(t, chat.ClassTimeout, ue.Class)
			continue
		}
		for j := 0; j < 2; j++ {
			_, err = s.Next(context.Background())
			require.NoError(t, err, "iteration %d chunk %d", i, j)
		}
		_, err = s.Next(context.Background())
		require.ErrorIs(t, err, io.EOF)
		require.NoError(t, s.Close())
	}
}

func TestStreamSlowErrorBodyBoundedByTTFT(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	start := time.Now()
	ue := streamErr(t, policy(100*time.Millisecond, time.Second), func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(500)
		w.(http.Flusher).Flush()
		select {
		case <-time.After(3 * time.Second):
		case <-r.Context().Done():
		}
	})
	require.Equal(t, chat.ClassTimeout, ue.Class)
	require.Less(t, time.Since(start), time.Second)
}

func TestStream429StalledBodyKeepsRetryAfter(t *testing.T) {
	defer goleak.VerifyNone(t, goleak.IgnoreCurrent())
	start := time.Now()
	ue := streamErr(t, policy(100*time.Millisecond, time.Second), func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "9")
		w.WriteHeader(429)
		w.(http.Flusher).Flush()
		select {
		case <-time.After(3 * time.Second):
		case <-r.Context().Done():
		}
	})
	require.Equal(t, chat.ClassRateLimited, ue.Class)
	require.Equal(t, "9", ue.RetryAfter)
	require.Equal(t, 429, ue.Status)
	require.Less(t, time.Since(start), time.Second)
}

func TestChatTransportErrorHidesURL(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	_, err := New(policy(time.Second, time.Second)).Chat(context.Background(), target(url), key("k1"), req(t, false))
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.NotContains(t, ue.Message, url[len("http://"):])
	require.NotContains(t, err.Error(), "127.0.0.1")
}

// Concurrent streams to one provider must reuse pooled connections; the
// net/http default of 2 idle conns per host forces a new dial (and TLS
// handshake) for most of them.
func TestNewKeepsEnoughIdleConnsPerHost(t *testing.T) {
	a := New(config.Policy{})
	tr, ok := a.client.Transport.(*http.Transport)
	require.True(t, ok)
	require.GreaterOrEqual(t, tr.MaxIdleConnsPerHost, 100)
}
