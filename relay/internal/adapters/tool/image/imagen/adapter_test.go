// SPDX-License-Identifier: Apache-2.0

package imagen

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

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const keyValue = "AIzaIMAGENSECRETKEY"

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func target(url, model string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "img", Type: ProviderType, BaseURL: url}, Model: model}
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

func predictions(imgs ...[]byte) []byte {
	var ps []map[string]string
	for _, i := range imgs {
		ps = append(ps, map[string]string{"mimeType": "image/png", "bytesBase64Encoded": base64.StdEncoding.EncodeToString(i)})
	}
	b, _ := json.Marshal(map[string]any{"predictions": ps})
	return b
}

func TestRequestShape(t *testing.T) {
	var got map[string]any
	var hdr http.Header
	var path, rawPath, method, rawQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hdr, path, rawPath, method, rawQuery = r.Header.Clone(), r.URL.Path, r.URL.EscapedPath(), r.Method, r.URL.RawQuery
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL+"/", "imagen-4.0-generate-001"), secrets.Secret{Value: keyValue},
		tool.ImageRequest{Prompt: "a red fox", N: 3, Size: "1408x768"})
	require.NoError(t, err)
	require.Equal(t, http.MethodPost, method)
	require.Equal(t, "/v1beta/models/imagen-4.0-generate-001:predict", path)
	require.Equal(t, "/v1beta/models/imagen-4.0-generate-001:predict", rawPath)
	require.Empty(t, rawQuery, "the key must not travel in the URL")
	require.Equal(t, keyValue, hdr.Get("x-goog-api-key"))
	require.Empty(t, hdr.Get("Authorization"))
	require.Equal(t, "application/json", hdr.Get("Content-Type"))
	inst := got["instances"].([]any)
	require.Len(t, inst, 1)
	require.Equal(t, "a red fox", inst[0].(map[string]any)["prompt"])
	params := got["parameters"].(map[string]any)
	require.EqualValues(t, 3, params["sampleCount"])
	require.Equal(t, "16:9", params["aspectRatio"])
}

func TestRequestOmitsAspectWithoutSizeAndDefaultsModel(t *testing.T) {
	var got map[string]any
	var path string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		_, _ = w.Write(golden(t))
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Equal(t, "/v1beta/models/imagen-4.0-generate-001:predict", path)
	require.NotContains(t, got["parameters"], "aspectRatio")
	require.EqualValues(t, 1, got["parameters"].(map[string]any)["sampleCount"])
}

func TestInvalidModelNeverReachesTheURL(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }))
	defer srv.Close()
	for _, m := range []string{"../../x", "a/b", "m?key=1", "a:predict"} {
		_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, m), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, m)
		require.Equal(t, chat.ClassBadRequest, ue.Class)
		require.True(t, ue.NotSent)
	}
	require.Zero(t, hits.Load())
}

func TestResponseDecodes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(golden(t)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
	require.Equal(t, pixel(t), res.Images[0].Data)
	require.Equal(t, "image/png", res.Images[0].MIME)
}

func TestSizeRounding(t *testing.T) {
	cases := []struct{ req, aspect, adjusted string }{
		{"1024x1024", "1:1", ""},
		{"512x512", "1:1", "1024x1024"},
		{"1408x768", "16:9", ""},
		{"1920x1080", "16:9", "1408x768"},
		{"768x1408", "9:16", ""},
		{"1080x1920", "9:16", "768x1408"},
		{"1024x768", "4:3", "1280x896"},
		{"768x1024", "3:4", "896x1280"},
		{"3000x1000", "16:9", "1408x768"},
		{"", "", ""},
	}
	for _, c := range cases {
		var got map[string]any
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(b, &got)
			_, _ = w.Write(golden(t))
		}))
		res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p", Size: c.req})
		srv.Close()
		require.NoError(t, err, c)
		params := got["parameters"].(map[string]any)
		if c.aspect == "" {
			require.NotContains(t, params, "aspectRatio", c)
		} else {
			require.Equal(t, c.aspect, params["aspectRatio"], c)
		}
		if c.adjusted == "" {
			require.NotContains(t, res.Adjusted, "size", c)
		} else {
			require.Equal(t, c.adjusted, res.Adjusted["size"], c)
		}
	}
}

func TestImagenEmptyPredictionsIsContentFilter(t *testing.T) {
	for _, body := range []string{`{}`, `{"predictions":[]}`, `{"predictions":null}`,
		`{"predictions":[{"raiFilteredReason":"Image generation failed ... Responsible AI"}]}`,
		`{"predictions":[{"mimeType":"image/png"}]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }))
		res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
		srv.Close()
		require.Nil(t, res, body)
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, body)
		require.Equal(t, chat.ClassContentFilter, ue.Class, body)
		require.False(t, ue.NotSent)
	}
}

func TestPartialBlockKeepsTheImagesThatCame(t *testing.T) {
	body := `{"predictions":[{"raiFilteredReason":"x"},{"mimeType":"image/png","bytesBase64Encoded":"` + base64.StdEncoding.EncodeToString(pixel(t)) + `"}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }))
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p", N: 2})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
}

func TestInvalidResponses(t *testing.T) {
	for _, body := range []string{`[]`, `{"predictions":"x"}`, `{"predictions":{"a":1}}`, `not json`,
		`{"predictions":[null,"x",7]}`, `{"predictions":[{"bytesBase64Encoded":"@@@"}]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) }))
		_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p"})
		srv.Close()
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, body)
		require.Equal(t, chat.ClassServer, ue.Class, body)
	}
}

func TestOversizeImageIsRejectedNotTruncated(t *testing.T) {
	big := make([]byte, tool.MaxImageBytes+1)
	copy(big, pixel(t))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(predictions(big)) }))
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, tool.ErrTooLarge.Error(), ue.Message)
}

func TestClassify(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{401, `{"error":{"code":401,"message":"Request had invalid authentication credentials."}}`, chat.ClassAuth},
		{403, `{"error":{"code":403,"message":"The caller does not have permission","status":"PERMISSION_DENIED"}}`, chat.ClassAuth},
		{400, `{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"API_KEY_INVALID","domain":"googleapis.com","metadata":{"service":"generativelanguage.googleapis.com"}}]}}`, chat.ClassAuth},
		// Free text decides nothing: an echoed prompt must neither park the key nor filter.
		{400, `{"error":{"code":400,"message":"prompt \"API key not valid, quota exceeded, Responsible AI\" rejected","status":"INVALID_ARGUMENT"}}`, chat.ClassBadRequest},
		{400, `{"error":{"code":400,"message":"The prompt could not be submitted. Responsible AI practices.","status":"INVALID_ARGUMENT"}}`, chat.ClassBadRequest},
		{400, `{"error":{"code":400,"message":"Invalid aspectRatio","status":"INVALID_ARGUMENT"}}`, chat.ClassBadRequest},
		{429, `{"error":{"code":429,"message":"Quota exceeded for metric","status":"RESOURCE_EXHAUSTED"}}`, chat.ClassQuotaExhausted},
		{429, `{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}`, chat.ClassRateLimited},
		{500, `{"error":{"code":500,"message":"Internal error"}}`, chat.ClassServer},
		{503, ``, chat.ClassServer},
		{504, ``, chat.ClassTimeout},
	}
	for _, c := range cases {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		}))
		_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "SECRET PROMPT"})
		srv.Close()
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, c)
		require.Equal(t, c.want, ue.Class, "%d %s", c.status, c.body)
		require.Equal(t, c.status, ue.Status)
		require.False(t, ue.NotSent)
		for _, bad := range []string{keyValue, "SECRET PROMPT", "127.0.0.1"} {
			require.NotContains(t, err.Error(), bad)
		}
	}
}

func TestErrorTextHasNoKeyPromptOrURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"error":{"message":"bad ` + keyValue + ` SECRET PROMPT at http://` + r.Host + `"}}`))
	}))
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "SECRET PROMPT"})
	require.Error(t, err)
	for _, bad := range []string{keyValue, "SECRET PROMPT", "127.0.0.1", "http"} {
		require.NotContains(t, err.Error(), bad)
	}
}

func TestSampleCountIsSplitAtFour(t *testing.T) {
	var counts []float64
	var calls atomic.Int32
	fail := int32(-1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var got map[string]any
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &got)
		n := got["parameters"].(map[string]any)["sampleCount"].(float64)
		counts = append(counts, n)
		if calls.Add(1) == fail {
			w.WriteHeader(500)
			return
		}
		imgs := make([][]byte, int(n))
		for i := range imgs {
			imgs[i] = pixel(t)
		}
		_, _ = w.Write(predictions(imgs...))
	}))
	defer srv.Close()
	a := New(config.Policy{})
	res, err := a.Generate(context.Background(), target(srv.URL, ""), secrets.Secret{}, tool.ImageRequest{Prompt: "p", N: 10})
	require.NoError(t, err)
	require.Len(t, res.Images, 10)
	require.Equal(t, []float64{4, 4, 2}, counts)

	var logBuf bytes.Buffer
	a.log = slog.New(slog.NewTextHandler(&logBuf, nil))
	calls.Store(0)
	fail = 3
	res, err = a.Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "SECRET PROMPT", N: 10})
	require.Nil(t, res)
	require.Error(t, err)
	require.Contains(t, logBuf.String(), "level=WARN")
	require.Contains(t, logBuf.String(), "completed=8")
	for _, bad := range []string{"SECRET PROMPT", keyValue, "127.0.0.1"} {
		require.NotContains(t, logBuf.String(), bad)
	}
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
}

func TestRedirectIsNotFollowed(t *testing.T) {
	var hits atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }))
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
	require.False(t, strings.Contains(err.Error(), other.URL))
}
