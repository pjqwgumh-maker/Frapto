// SPDX-License-Identifier: Apache-2.0

package tool

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/stretchr/testify/require"
)

func TestScrubRemovesKey(t *testing.T) {
	key := secrets.Secret{Value: "sk-abc123"}
	require.Equal(t, "bad key ***", Scrub("bad key sk-abc123", key))
	require.Equal(t, "plain", Scrub("plain", secrets.Secret{}))
	long := strings.Repeat("x", chat.MaxMessageLen-3) + "sk-abc123"
	require.NotContains(t, Scrub(long, key), "sk-")
	require.LessOrEqual(t, len([]rune(Scrub(strings.Repeat("y", 2000), key))), chat.MaxMessageLen)
}

func TestDoJSONErrorHasNoURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "7")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"slow down"}`))
	}))
	defer srv.Close()
	ctx := context.Background()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/v1/search?q=secret-query", nil)
	err := DoJSON(ctx, srv.Client(), req, &struct{}{}, nil)
	var ue *chat.UpstreamError
	require.True(t, errors.As(err, &ue))
	require.Equal(t, chat.ClassRateLimited, ue.Class)
	require.Equal(t, "7", ue.RetryAfter)
	require.NotContains(t, err.Error(), srv.URL)
	require.NotContains(t, err.Error(), "127.0.0.1")
	require.NotContains(t, err.Error(), "secret-query")

	// transport failure: closed server
	addr := srv.URL
	srv.Close()
	req, _ = http.NewRequestWithContext(ctx, http.MethodGet, addr+"/x?q=secret-query", nil)
	err = DoJSON(ctx, http.DefaultClient, req, nil, nil)
	require.True(t, errors.As(err, &ue))
	require.NotContains(t, err.Error(), addr)
	require.NotContains(t, err.Error(), "secret-query")
}

func TestDoJSONSuccessAndClassify(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/bad" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("credit exhausted"))
			return
		}
		_, _ = w.Write([]byte(`{"n":3}`))
	}))
	defer srv.Close()
	ctx := context.Background()
	var out struct{ N int }
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/ok", nil)
	require.NoError(t, DoJSON(ctx, srv.Client(), req, &out, nil))
	require.Equal(t, 3, out.N)

	req, _ = http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/bad", nil)
	err := DoJSON(ctx, srv.Client(), req, &out, func(resp *http.Response, body []byte) *chat.UpstreamError {
		return &chat.UpstreamError{Class: chat.ClassQuotaExhausted, Status: resp.StatusCode, Message: string(body)}
	})
	var ue *chat.UpstreamError
	require.True(t, errors.As(err, &ue))
	require.Equal(t, chat.ClassQuotaExhausted, ue.Class)
}

func TestDoJSONClientCancelIsContextError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	err := DoJSON(ctx, srv.Client(), req, nil, nil)
	require.ErrorIs(t, err, context.Canceled)
	var ue *chat.UpstreamError
	require.False(t, errors.As(err, &ue))
}

type fakeSearch struct{}

func (fakeSearch) Search(context.Context, chat.Target, secrets.Secret, SearchRequest) ([]SearchResult, error) {
	return nil, nil
}

type fakeImage struct{}

func (fakeImage) Generate(context.Context, chat.Target, secrets.Secret, ImageRequest) (*ImageResponse, error) {
	return nil, nil
}

func TestRegistryByCategory(t *testing.T) {
	r := NewRegistry()
	r.RegisterSearch("tavily", fakeSearch{})
	r.RegisterImage("bfl", fakeImage{})
	_, ok := r.Search("tavily")
	require.True(t, ok)
	_, ok = r.Image("tavily")
	require.False(t, ok)
	_, ok = r.Image("bfl")
	require.True(t, ok)
	_, ok = r.Video("bfl")
	require.False(t, ok)
}
