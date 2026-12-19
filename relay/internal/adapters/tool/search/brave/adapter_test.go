// SPDX-License-Identifier: Apache-2.0

package brave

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
	require.Equal(t, "2026-12-01T10:00:00", res[0].PublishedAt)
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
		{429, `{"message":"Rate limit exceeded: quota per minute"}`, chat.ClassRateLimited},
		{429, `{"error":{"code":"QUOTA_LIMITED","detail":"Request quota limit exceeded","meta":{"quota_limit":2000}}}`, chat.ClassQuotaExhausted},
		{429, `{"error":{"code":"RATE_LIMITED","detail":"Request rate limit exceeded for plan","meta":{"quota_limit":2000,"rate_limit":1}}}`, chat.ClassRateLimited},
		{429, `{"error":"plan limit reached"}`, chat.ClassRateLimited},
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
	var method, path string
	var q map[string][]string
	_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		hdr, method, path, q = r.Header.Clone(), r.Method, r.URL.Path, r.URL.Query()
		_, _ = w.Write(golden(t))
	}, tool.SearchRequest{Query: "go generics", MaxResults: 5, RecencyDays: 3, IncludeContent: true})
	require.NoError(t, err)
	require.Equal(t, http.MethodGet, method)
	require.Equal(t, "/res/v1/web/search", path)
	require.Equal(t, keyValue, hdr.Get("X-Subscription-Token"))
	require.Empty(t, hdr.Get("Authorization"))
	require.Equal(t, []string{"go generics"}, q["q"])
	require.Equal(t, []string{"5"}, q["count"])
	require.Equal(t, []string{"pw"}, q["freshness"])
	for k, v := range q {
		for _, s := range v {
			require.NotContains(t, s, keyValue, k)
		}
	}
}

func TestOptionalParamsOmitted(t *testing.T) {
	var q map[string][]string
	_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		q = r.URL.Query()
		_, _ = w.Write(golden(t))
	}, tool.SearchRequest{Query: "x"})
	require.NoError(t, err)
	require.NotContains(t, q, "count")
	require.NotContains(t, q, "freshness")
}

func TestRecencyMapping(t *testing.T) {
	for days, want := range map[int]string{1: "pd", 2: "pw", 7: "pw", 8: "pm", 31: "pm", 32: "py", 400: "py"} {
		var got string
		_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
			got = r.URL.Query().Get("freshness")
			_, _ = w.Write(golden(t))
		}, tool.SearchRequest{Query: "x", RecencyDays: days})
		require.NoError(t, err)
		require.Equal(t, want, got, days)
	}
}

func TestMaxResultsCappedAtBraveLimit(t *testing.T) {
	var got string
	_, err := search(t, func(w http.ResponseWriter, r *http.Request) {
		got = r.URL.Query().Get("count")
		_, _ = w.Write(golden(t))
	}, tool.SearchRequest{Query: "x", MaxResults: 500})
	require.NoError(t, err)
	require.Equal(t, "20", got)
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
		_, _ = w.Write([]byte(`{"web":{"results":["junk",null,{"title":"T","url":"https://a.example","description":["x"],"page_age":{"x":1}},{"title":7,"url":"https://b.example","description":null,"page_age":20261201}]}}`))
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
	b, _ := json.Marshal(map[string]any{"web": map[string]any{"results": []map[string]string{{"title": "T", "url": "u", "description": big}}}})
	res, err := search(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(b) }, tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Len(t, res, 1)
	require.LessOrEqual(t, len(res[0].Snippet), 64<<10)
	require.True(t, utf8.ValidString(res[0].Snippet))
}
