// SPDX-License-Identifier: Apache-2.0

package openai

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const keyValue = "sk-IMGSECRETKEY"

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func target(url, model string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "oai", Type: ProviderType, BaseURL: url}, Model: model}
}

func pixel(t *testing.T) []byte {
	b, err := os.ReadFile("testdata/pixel.png")
	require.NoError(t, err)
	return b
}

func golden(t *testing.T) []byte {
	b, err := os.ReadFile("testdata/response.json")
	require.NoError(t, err)
	return b
}

func b64Response(imgs ...[]byte) []byte {
	var items []map[string]string
	for _, i := range imgs {
		items = append(items, map[string]string{"b64_json": base64.StdEncoding.EncodeToString(i)})
	}
	b, _ := json.Marshal(map[string]any{"data": items})
	return b
}

func TestRequestShape(t *testing.T) {
	var got map[string]any
	var hdr http.Header
	var path, method, rawQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hdr, path, method, rawQuery = r.Header.Clone(), r.URL.Path, r.Method, r.URL.RawQuery
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL+"/", "gpt-image-1"), secrets.Secret{Value: keyValue},
		tool.ImageRequest{Prompt: "a red fox", N: 2, Size: "1536x1024", Quality: "high"})
	require.NoError(t, err)
	require.Equal(t, http.MethodPost, method)
	require.Equal(t, "/v1/images/generations", path)
	require.Empty(t, rawQuery)
	require.Equal(t, "Bearer "+keyValue, hdr.Get("Authorization"))
	require.Equal(t, "application/json", hdr.Get("Content-Type"))
	require.Equal(t, "gpt-image-1", got["model"])
	require.Equal(t, "a red fox", got["prompt"])
	require.EqualValues(t, 2, got["n"])
	require.Equal(t, "1536x1024", got["size"])
	require.Equal(t, "high", got["quality"])
	require.NotContains(t, got, "response_format", "gpt-image-1 rejects response_format")
}

func TestRequestDefaultsAndDalle(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = nil
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}))
	defer srv.Close()
	a := New(config.Policy{})
	_, err := a.Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Equal(t, "gpt-image-1", got["model"], "empty model gets the default")
	require.NotContains(t, got, "size")
	require.NotContains(t, got, "quality")
	require.EqualValues(t, 1, got["n"])

	_, err = a.Generate(context.Background(), target(srv.URL, "dall-e-3"), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p", Size: "1792x1024"})
	require.NoError(t, err)
	require.Equal(t, "b64_json", got["response_format"])
	require.Equal(t, "1792x1024", got["size"])
}

func TestResponseDecodes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(golden(t)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, "gpt-image-1"), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p", N: 1})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
	require.Equal(t, pixel(t), res.Images[0].Data)
	require.Equal(t, "image/png", res.Images[0].MIME)
	require.Empty(t, res.Adjusted)
}

func TestSizeRounding(t *testing.T) {
	cases := []struct {
		model, req, sent, adjusted string
	}{
		{"gpt-image-1", "1024x1024", "1024x1024", ""},
		{"gpt-image-1", "1536x1024", "1536x1024", ""},
		{"gpt-image-1", "512x512", "1024x1024", "1024x1024"},
		{"gpt-image-1", "1920x1080", "1536x1024", "1536x1024"},
		{"gpt-image-1", "1080x1920", "1024x1536", "1024x1536"},
		{"gpt-image-1", "2048x2048", "1024x1024", "1024x1024"},
		{"dall-e-3", "1536x1024", "1792x1024", "1792x1024"},
		{"dall-e-3", "1024x1792", "1024x1792", ""},
		{"gpt-image-1", "", "", ""},
	}
	for _, c := range cases {
		var got map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(b, &got)
			_, _ = w.Write(golden(t))
		}))
		res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, c.model), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p", Size: c.req})
		srv.Close()
		require.NoError(t, err, c)
		if c.sent == "" {
			require.NotContains(t, got, "size", c)
		} else {
			require.Equal(t, c.sent, got["size"], c)
		}
		if c.adjusted == "" {
			require.NotContains(t, res.Adjusted, "size", c)
		} else {
			require.Equal(t, c.adjusted, res.Adjusted["size"], c)
		}
	}
}

func TestClassify(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{401, `{"error":{"message":"Incorrect API key provided: sk-IMGSECRETKEY","code":"invalid_api_key"}}`, chat.ClassAuth},
		{403, `{"error":{"message":"Country not supported"}}`, chat.ClassAuth},
		{400, `{"error":{"code":"content_policy_violation","message":"Your request was rejected"}}`, chat.ClassContentFilter},
		{400, `{"error":{"code":"moderation_blocked","message":"safety system","type":"image_generation_user_error"}}`, chat.ClassContentFilter},
		{400, `{"error":{"code":"billing_hard_limit_reached","message":"Billing hard limit has been reached"}}`, chat.ClassQuotaExhausted},
		{400, `{"error":{"code":"invalid_value","message":"bad size"}}`, chat.ClassBadRequest},
		{400, `{"error":{"code":"invalid_value","message":"prompt \"insufficient_quota, quota exceeded, content_policy_violation\" is invalid"}}`, chat.ClassBadRequest},
		{400, `{"error":{"message":"the prompt mentions moderation_blocked"}}`, chat.ClassBadRequest},
		{429, `{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}`, chat.ClassQuotaExhausted},
		{429, `{"error":{"code":"rate_limit_exceeded","message":"Rate limit reached for gpt-image-1 per minute"}}`, chat.ClassRateLimited},
		{429, `{}`, chat.ClassRateLimited},
		{500, `oops`, chat.ClassServer},
		{503, ``, chat.ClassServer},
		{504, ``, chat.ClassTimeout},
	}
	for _, c := range cases {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", "9")
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		}))
		_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, "gpt-image-1"), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "SECRET PROMPT"})
		srv.Close()
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, c)
		require.Equal(t, c.want, ue.Class, "%d %s", c.status, c.body)
		require.Equal(t, c.status, ue.Status)
		require.False(t, ue.NotSent)
		require.Equal(t, "9", ue.RetryAfter)
		require.NotContains(t, err.Error(), keyValue)
		require.NotContains(t, err.Error(), "SECRET PROMPT")
		require.NotContains(t, err.Error(), "127.0.0.1")
	}
}

func TestErrorTextHasNoKeyPromptOrURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"error":{"message":"bad ` + keyValue + ` SECRET PROMPT at ` + r.Host + `"}}`))
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "SECRET PROMPT"})
	require.Error(t, err)
	for _, bad := range []string{keyValue, "SECRET PROMPT", "127.0.0.1", "http"} {
		require.NotContains(t, err.Error(), bad)
	}
}

func TestMalformedElementsAreSkipped(t *testing.T) {
	body := `{"data":[null,"x",{"b64_json":123},{"b64_json":"@@@"},{"b64_json":"` + base64.StdEncoding.EncodeToString([]byte("not an image at all")) + `"},{"b64_json":"` + base64.StdEncoding.EncodeToString(pixel(t)) + `"},{"url":"https://x"}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
	require.Equal(t, pixel(t), res.Images[0].Data)
}

func TestInvalidResponses(t *testing.T) {
	for _, body := range []string{`[]`, `{"data":"x"}`, `{"data":{"a":1}}`, `not json`, `{"data":[]}`, `{}`, `{"data":[null]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }))
		_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p"})
		srv.Close()
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, body)
		require.Equal(t, chat.ClassServer, ue.Class, body)
		require.False(t, ue.NotSent)
	}
}

func TestOversizeImageIsRejectedNotTruncated(t *testing.T) {
	big := make([]byte, tool.MaxImageBytes+1)
	copy(big, pixel(t))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(b64Response(big)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p"})
	require.Nil(t, res)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Equal(t, tool.ErrTooLarge.Error(), ue.Message)
}

func TestNSequencingAndPartialFailure(t *testing.T) {
	var ns []float64
	var calls atomic.Int32
	fail := int32(-1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var got map[string]any
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		ns = append(ns, got["n"].(float64))
		c := calls.Add(1)
		if c == fail {
			w.WriteHeader(500)
			return
		}
		imgs := make([][]byte, int(got["n"].(float64)))
		for i := range imgs {
			imgs[i] = pixel(t)
		}
		_, _ = w.Write(b64Response(imgs...))
	}))
	defer srv.Close()
	a := New(config.Policy{})
	res, err := a.Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p", N: 10})
	require.NoError(t, err)
	require.Len(t, res.Images, 10)
	require.Equal(t, []float64{4, 4, 2}, ns, "at most 4 per call: a bigger response could pass the JSON cap after billing")

	var logBuf bytes.Buffer
	a.log = slog.New(slog.NewTextHandler(&logBuf, nil))
	calls.Store(0)
	fail = 3
	ns = nil
	res, err = a.Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "SECRET PROMPT", N: 10})
	require.Nil(t, res)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Contains(t, logBuf.String(), "level=WARN")
	require.Contains(t, logBuf.String(), "completed=8")
	require.NotContains(t, logBuf.String(), "SECRET PROMPT")
	require.NotContains(t, logBuf.String(), keyValue)
	require.NotContains(t, logBuf.String(), "127.0.0.1")
}

func TestDalle3IsOneImagePerCall(t *testing.T) {
	var ns []float64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var got map[string]any
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		ns = append(ns, got["n"].(float64))
		_, _ = w.Write(golden(t))
	}))
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, "dall-e-3"), secrets.Secret{}, tool.ImageRequest{Prompt: "p", N: 3})
	require.NoError(t, err)
	require.Len(t, res.Images, 3)
	require.Equal(t, []float64{1, 1, 1}, ns)
}

func TestNotSentOnDialFailure(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := l.Addr().String()
	require.NoError(t, l.Close())
	_, err = New(config.Policy{}).Generate(context.Background(), target("http://"+addr, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.True(t, ue.NotSent)
	require.NotContains(t, err.Error(), addr)
}

func TestCtxCancelIsNotAProviderFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	started := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		close(started)
		<-r.Context().Done()
	}))
	defer srv.Close()
	go func() { <-started; cancel() }()
	_, err := New(config.Policy{}).Generate(ctx, target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p"})
	require.ErrorIs(t, err, context.Canceled)
	var ue *chat.UpstreamError
	require.False(t, errors.As(err, &ue))

	dctx, dcancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer dcancel()
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		<-r.Context().Done()
	}))
	defer srv2.Close()
	_, err = New(config.Policy{}).Generate(dctx, target(srv2.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p"})
	require.ErrorIs(t, err, context.DeadlineExceeded)
}

func TestRedirectIsNotFollowed(t *testing.T) {
	var hits atomic.Int32
	var leaked atomic.Value
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		leaked.Store(r.Header.Get("Authorization"))
	}))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/x", http.StatusTemporaryRedirect)
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Zero(t, hits.Load())
	require.Nil(t, leaked.Load())
	require.False(t, strings.Contains(err.Error(), other.URL))
}

func TestProviderHeadersAreSent(t *testing.T) {
	var hdr http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hdr = r.Header.Clone(); _, _ = w.Write(golden(t)) }))
	defer srv.Close()
	tg := target(srv.URL, "")
	tg.Provider.Headers = map[string]string{"OpenAI-Organization": "org-1", "Authorization": "Bearer evil"}
	_, err := New(config.Policy{}).Generate(context.Background(), tg, secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Equal(t, "org-1", hdr.Get("OpenAI-Organization"))
	require.Equal(t, "Bearer "+keyValue, hdr.Get("Authorization"), "the key wins over a configured header")
}
