// SPDX-License-Identifier: Apache-2.0

package serper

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

const keyValue = "SECRETKEY-123"

func target(url string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "p", Type: ProviderType, BaseURL: url}}
}

func golden(t *testing.T) []byte {
	b, err := os.ReadFile("testdata/response.json")
	require.NoError(t, err)
	return b
}

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func search(t *testing.T, h http.HandlerFunc, req tool.SearchRequest) ([]tool.SearchResult, error) {
	srv := httptest.NewServer(h)
	defer srv.Close()
	return New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, req)
}

func serveGolden(t *testing.T) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(golden(t)) }
}

func TestResponseGolden(t *testing.T) {
	res, err := search(t, serveGolden(t), tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Len(t, res, 3)
	require.Equal(t, "First", res[0].Title)
	require.Equal(t, "https://a.example/1", res[0].URL)
	require.Equal(t, "snippet one", res[0].Snippet)
	require.Equal(t, "Dec 1, 2026", res[0].PublishedAt)
	require.Empty(t, res[1].PublishedAt)
	require.Nil(t, res[0].Content)
}

func TestMaxResultsTruncated(t *testing.T) {
	res, err := search(t, serveGolden(t), tool.SearchRequest{Query: "q", MaxResults: 2})
	require.NoError(t, err)
	require.Len(t, res, 2)
}

func TestClassify(t *testing.T) {
	for _, c := range []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{401, `{}`, chat.ClassAuth},
		{403, `{}`, chat.ClassAuth},
		{429, `{"error":"rate limited"}`, chat.ClassRateLimited},
		{429, `{"error":"usage limit"}`, chat.ClassRateLimited},
		{429, `{"message":"Rate limit exceeded: quota per minute"}`, chat.ClassRateLimited},
		{400, `{"message":"Not enough credits"}`, chat.ClassQuotaExhausted},
		{400, `{"message":"bad"}`, chat.ClassBadRequest},
		{422, `{}`, chat.ClassBadRequest},
		{500, `{}`, chat.ClassServer},
		{503, `{}`, chat.ClassServer},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		}))
		_, err := New(config.Policy{}).Search(context.Background(), target(srv.URL), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "leaky query"})
		srv.Close()
		var ue *chat.UpstreamError
		require.True(t, errors.As(err, &ue), c.status)
		require.Equal(t, c.want, ue.Class, "%d %s", c.status, c.body)
		require.NotContains(t, err.Error(), "leaky")
		require.NotContains(t, err.Error(), keyValue)
		require.NotContains(t, err.Error(), srv.URL)
	}
}

func TestDialErrorNotSent(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL
	srv.Close()
	_, err := New(config.Policy{}).Search(context.Background(), target(url), secrets.Secret{Value: keyValue}, tool.SearchRequest{Query: "leaky"})
	var ue *chat.UpstreamError
	require.True(t, errors.As(err, &ue))
	require.True(t, ue.NotSent)
	require.NotContains(t, err.Error(), url)
	require.NotContains(t, err.Error(), "leaky")
}

func TestRedirectNotFollowed(t *testing.T) {
	hit := false
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hit = true }))
	defer other.Close()
	_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusFound)
	}, tool.SearchRequest{Query: "q"})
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

func TestRequestShape(t *testing.T) {
	var hdr http.Header
	var method, path, rawQuery string
	var got map[string]any
	_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		hdr, method, path, rawQuery = r.Header.Clone(), r.Method, r.URL.Path, r.URL.RawQuery
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}, tool.SearchRequest{Query: "go generics", MaxResults: 5, RecencyDays: 3})
	require.NoError(t, err)
	require.Equal(t, http.MethodPost, method)
	require.Equal(t, "/search", path)
	require.Empty(t, rawQuery)
	require.Equal(t, keyValue, hdr.Get("X-API-KEY"))
	require.Equal(t, "application/json", hdr.Get("Content-Type"))
	require.Equal(t, "go generics", got["q"])
	require.EqualValues(t, 5, got["num"])
	require.Equal(t, "qdr:w", got["tbs"])
}

func TestOptionalFieldsOmitted(t *testing.T) {
	var got map[string]any
	_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}, tool.SearchRequest{Query: "x"})
	require.NoError(t, err)
	require.NotContains(t, got, "num")
	require.NotContains(t, got, "tbs")
}

func TestRecencyMapping(t *testing.T) {
	for days, want := range map[int]string{1: "qdr:d", 2: "qdr:w", 7: "qdr:w", 8: "qdr:m", 31: "qdr:m", 32: "qdr:y", 400: "qdr:y"} {
		var got map[string]any
		_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(b, &got)
			_, _ = w.Write(golden(t))
		}, tool.SearchRequest{Query: "x", RecencyDays: days})
		require.NoError(t, err)
		require.Equal(t, want, got["tbs"], days)
	}
}

func TestIncludeContentUnsupported(t *testing.T) {
	res, err := search(t, serveGolden(t), tool.SearchRequest{Query: "x", IncludeContent: true})
	require.NoError(t, err)
	for _, r := range res {
		require.Nil(t, r.Content)
	}
}

func TestTolerantParsing(t *testing.T) {
	res, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"organic":["junk",null,{"title":"T","link":"https://a.example","snippet":["x"],"date":{"x":1}},{"title":7,"link":"https://b.example","snippet":null,"date":20261201}]}`))
	}, tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Len(t, res, 2)
	require.Equal(t, "T", res[0].Title)
	require.Empty(t, res[0].Snippet)
	require.Empty(t, res[0].PublishedAt)
	require.Equal(t, "7", res[1].Title)
	require.Equal(t, "20261201", res[1].PublishedAt)
}

func TestFieldsCapped(t *testing.T) {
	big := strings.Repeat("あ", 40000)
	b, _ := json.Marshal(map[string]any{"organic": []map[string]string{{"title": "T", "link": "u", "snippet": big}}})
	res, err := search(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(b) }, tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Len(t, res, 1)
	require.LessOrEqual(t, len(res[0].Snippet), 64<<10)
	require.True(t, utf8.ValidString(res[0].Snippet))
}
