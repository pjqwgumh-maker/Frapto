// SPDX-License-Identifier: Apache-2.0

package tavily

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const keyValue = "tvly-SECRETKEY"

func target(url string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "tav", Type: ProviderType, BaseURL: url}}
}

func golden(t *testing.T) []byte {
	b, err := os.ReadFile("testdata/response.json")
	require.NoError(t, err)
	return b
}

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func TestRequestShape(t *testing.T) {
	var got map[string]any
	var hdr http.Header
	var rawQuery, path, method string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hdr, rawQuery, path, method = r.Header.Clone(), r.URL.RawQuery, r.URL.Path, r.Method
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}))
	defer srv.Close()
	a := New(config.Policy{})
	_, err := a.Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue},
		tool.SearchRequest{Query: "go generics", MaxResults: 5, IncludeContent: true, RecencyDays: 3})
	require.NoError(t, err)
	require.Equal(t, http.MethodPost, method)
	require.Equal(t, "/search", path)
	require.Empty(t, rawQuery)
	require.Equal(t, "Bearer "+keyValue, hdr.Get("Authorization"))
	require.Equal(t, "application/json", hdr.Get("Content-Type"))
	require.Equal(t, "go generics", got["query"])
	require.EqualValues(t, 5, got["max_results"])
	require.Equal(t, true, got["include_raw_content"])
	require.Equal(t, "news", got["topic"])
	require.EqualValues(t, 3, got["days"])
}

func TestRequestOmitsOptionalFields(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.NotContains(t, got, "topic")
	require.NotContains(t, got, "days")
	require.Equal(t, false, got["include_raw_content"])
}

func TestResponseGolden(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(golden(t)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue},
		tool.SearchRequest{Query: "q", IncludeContent: true})
	require.NoError(t, err)
	require.Len(t, res, 3)
	require.Equal(t, "First", res[0].Title)
	require.Equal(t, "https://a.example/1", res[0].URL)
	require.Equal(t, "snippet one", res[0].Snippet)
	require.NotNil(t, res[0].Content)
	require.Equal(t, "full text one", *res[0].Content)
	require.Equal(t, "2026-12-01", res[0].PublishedAt)
	require.Nil(t, res[1].Content)
	require.Nil(t, res[2].Content)
}

func TestContentOmittedWhenNotRequested(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(golden(t)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Nil(t, res[0].Content)
}

func TestMaxResultsTruncated(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(golden(t)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "q", MaxResults: 2})
	require.NoError(t, err)
	require.Len(t, res, 2)
}

func TestClassify(t *testing.T) {
	for _, c := range []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{401, `{"detail":{"error":"Unauthorized: missing or invalid API key."}}`, chat.ClassAuth},
		{403, ``, chat.ClassAuth},
		{429, `{"detail":{"error":"Too many requests"}}`, chat.ClassRateLimited},
		{429, `{"detail":{"error":"quota exceeded"}}`, chat.ClassQuotaExhausted},
		{429, `{"detail":{"error":"Rate limit exceeded: quota per minute"}}`, chat.ClassRateLimited},
		{429, `{"detail":{"error":"You have exceeded your usage limit per second"}}`, chat.ClassRateLimited},
		{432, `{"detail":{"error":"plan limit"}}`, chat.ClassQuotaExhausted},
		{433, `{"detail":{"error":"pay-as-you-go limit"}}`, chat.ClassQuotaExhausted},
		{400, `{"detail":{"error":"bad"}}`, chat.ClassBadRequest},
		{422, `{}`, chat.ClassBadRequest},
		{500, `{}`, chat.ClassServer},
		{502, `{}`, chat.ClassServer},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		}))
		_, err := New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "leaky query"})
		srv.Close()
		var ue *chat.UpstreamError
		require.True(t, errors.As(err, &ue), c.status)
		require.Equal(t, c.want, ue.Class, c.status)
		require.NotContains(t, err.Error(), "leaky query")
		require.NotContains(t, err.Error(), keyValue)
		require.NotContains(t, err.Error(), srv.URL)
	}
}

func TestDialErrorNotSent(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	_, err := New(config.Policy{}).Search(context.Background(), target(url), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "q"})
	var ue *chat.UpstreamError
	require.True(t, errors.As(err, &ue))
	require.True(t, ue.NotSent)
	require.NotContains(t, err.Error(), url)
}

func TestRedirectNotFollowed(t *testing.T) {
	hit := false
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit = true }))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusFound)
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "q"})
	require.Error(t, err)
	require.False(t, hit)
}

func TestCancelIsContextError(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		cancel()
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Search(ctx, target(srv.URL), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "q"})
	require.ErrorIs(t, err, context.Canceled)
}

func TestTolerantParsing(t *testing.T) {
	res, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"results":["junk",null,{"title":"T","url":"https://a.example","content":["x"],"raw_content":{"o":1},"published_date":{"x":1}},{"title":7,"url":"https://b.example","content":null,"raw_content":5,"published_date":20261201}]}`))
	}, tool.SearchRequest{Query: "q", IncludeContent: true})
	require.NoError(t, err)
	require.Len(t, res, 2)
	require.Equal(t, "T", res[0].Title)
	require.Empty(t, res[0].Snippet)
	require.Empty(t, res[0].PublishedAt)
	require.Equal(t, "7", res[1].Title)
	require.Equal(t, "20261201", res[1].PublishedAt)
}

func TestFieldsCapped(t *testing.T) {
	big := strings.Repeat("あ", 40000) // 120000 bytes
	b, _ := json.Marshal(map[string]any{"results": []map[string]string{{"title": "T", "url": "u", "content": big, "raw_content": big}}})
	res, err := search(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(b) }, tool.SearchRequest{Query: "q", IncludeContent: true})
	require.NoError(t, err)
	require.Len(t, res, 1)
	require.LessOrEqual(t, len(res[0].Snippet), 64<<10)
	require.True(t, utf8.ValidString(res[0].Snippet))
	require.NotNil(t, res[0].Content)
	require.LessOrEqual(t, len(*res[0].Content), 64<<10)
	require.True(t, utf8.ValidString(*res[0].Content))
}

func search(t *testing.T, h http.HandlerFunc, req tool.SearchRequest) ([]tool.SearchResult, error) {
	srv := httptest.NewServer(h)
	defer srv.Close()
	return New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, req)
}
