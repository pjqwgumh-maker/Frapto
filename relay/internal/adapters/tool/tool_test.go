// SPDX-License-Identifier: Apache-2.0

package tool

import (
	"bytes"
	"context"
	"errors"
	"io"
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
	err := DoJSON(ctx, srv.Client(), req, secrets.Secret{}, &struct{}{}, nil)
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
	err = DoJSON(ctx, http.DefaultClient, req, secrets.Secret{}, nil, nil)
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
	require.NoError(t, DoJSON(ctx, srv.Client(), req, secrets.Secret{}, &out, nil))
	require.Equal(t, 3, out.N)

	req, _ = http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/bad", nil)
	err := DoJSON(ctx, srv.Client(), req, secrets.Secret{}, &out, func(resp *http.Response, body []byte) *chat.UpstreamError {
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
	err := DoJSON(ctx, srv.Client(), req, secrets.Secret{}, nil, nil)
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

func TestDoJSONScrubsKeyFromClassify(t *testing.T) {
	key := secrets.Secret{Value: "sk-live-0123456789"}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte("invalid key " + key.Value))
	}))
	defer srv.Close()
	ctx := context.Background()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	err := DoJSON(ctx, srv.Client(), req, key, nil, func(resp *http.Response, body []byte) *chat.UpstreamError {
		return &chat.UpstreamError{Class: chat.ClassAuth, Message: string(body)}
	})
	require.Error(t, err)
	require.NotContains(t, err.Error(), key.Value)
	require.Contains(t, err.Error(), "invalid key ***")
}

func TestScrubErr(t *testing.T) {
	key := secrets.Secret{Value: "sk-live-0123456789"}
	ue := ScrubErr(&chat.UpstreamError{Class: chat.ClassServer, Message: "job failed for sk-live-0123456789"}, key)
	require.Equal(t, "job failed for ***", ue.Message)
	require.Nil(t, ScrubErr(nil, key))
}

func TestDoJSONTooLarge(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("\""))
		_, _ = w.Write(bytes.Repeat([]byte("a"), MaxResponseBytes))
		_, _ = w.Write([]byte("\""))
	}))
	defer srv.Close()
	ctx := context.Background()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	var out string
	err := DoJSON(ctx, srv.Client(), req, secrets.Secret{}, &out, nil)
	require.ErrorContains(t, err, "upstream response too large")
}

func TestDoJSONErrorBodyCapped(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write(bytes.Repeat([]byte("e"), 1<<20))
	}))
	defer srv.Close()
	ctx := context.Background()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	var seen int
	_ = DoJSON(ctx, srv.Client(), req, secrets.Secret{}, nil, func(resp *http.Response, body []byte) *chat.UpstreamError {
		seen = len(body)
		return nil
	})
	require.Equal(t, MaxErrorBodyBytes, seen)
}

func TestLimitDownloadErrorsPastCap(t *testing.T) {
	rc := limitDownload(io.NopCloser(bytes.NewReader(make([]byte, 11))), 10)
	_, err := io.ReadAll(rc)
	require.ErrorIs(t, err, ErrTooLarge)

	rc = limitDownload(io.NopCloser(bytes.NewReader(make([]byte, 10))), 10)
	b, err := io.ReadAll(rc)
	require.NoError(t, err)
	require.Len(t, b, 10)
}
