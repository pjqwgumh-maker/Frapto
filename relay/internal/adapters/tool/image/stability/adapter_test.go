// SPDX-License-Identifier: Apache-2.0

package stability

import (
	"bytes"
	"context"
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

const keyValue = "sk-STABILITYSECRETKEY"

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func target(url, model string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "stab", Type: ProviderType, BaseURL: url}, Model: model}
}

func pixel(t *testing.T) []byte {
	b, err := os.ReadFile("testdata/pixel.png")
	require.NoError(t, err)
	return b
}

// serve returns a server that records the last request and answers with the PNG.
type seen struct {
	hdr    http.Header
	path   string
	method string
	query  string
	form   map[string]string
	calls  atomic.Int32
}

func serve(t *testing.T, s *seen, h func(w http.ResponseWriter, n int32)) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := s.calls.Add(1)
		s.hdr, s.path, s.method, s.query = r.Header.Clone(), r.URL.Path, r.Method, r.URL.RawQuery
		s.form = map[string]string{}
		if err := r.ParseMultipartForm(1 << 20); err == nil {
			for k, v := range r.MultipartForm.Value {
				s.form[k] = v[0]
			}
		}
		if h != nil {
			h(w, n)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Finish-Reason", "SUCCESS")
		_, _ = w.Write(pixel(t))
	}))
}

func TestRequestShape(t *testing.T) {
	var s seen
	srv := serve(t, &s, nil)
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL+"/", "sd3.5-large"), secrets.Secret{Value: keyValue},
		tool.ImageRequest{Prompt: "a red fox", N: 1, Size: "1344x768"})
	require.NoError(t, err)
	require.Equal(t, http.MethodPost, s.method)
	require.Equal(t, "/v2beta/stable-image/generate/sd3", s.path)
	require.Empty(t, s.query)
	require.Equal(t, "Bearer "+keyValue, s.hdr.Get("Authorization"))
	require.Equal(t, "image/*", s.hdr.Get("Accept"))
	require.True(t, strings.HasPrefix(s.hdr.Get("Content-Type"), "multipart/form-data; boundary="))
	require.Equal(t, map[string]string{"prompt": "a red fox", "aspect_ratio": "16:9", "output_format": "png", "model": "sd3.5-large"}, s.form)
}

func TestEndpointPerModel(t *testing.T) {
	cases := []struct {
		model, path string
		wantModel   string
	}{
		{"sd3.5-large", "/v2beta/stable-image/generate/sd3", "sd3.5-large"},
		{"sd3.5-medium", "/v2beta/stable-image/generate/sd3", "sd3.5-medium"},
		{"sd3-large-turbo", "/v2beta/stable-image/generate/sd3", "sd3-large-turbo"},
		{"core", "/v2beta/stable-image/generate/core", ""},
		{"ultra", "/v2beta/stable-image/generate/ultra", ""},
		{"", "/v2beta/stable-image/generate/sd3", "sd3.5-large"},
	}
	for _, c := range cases {
		var s seen
		srv := serve(t, &s, nil)
		_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, c.model), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
		srv.Close()
		require.NoError(t, err, c.model)
		require.Equal(t, c.path, s.path, c.model)
		require.Equal(t, c.wantModel, s.form["model"], c.model)
		require.NotContains(t, s.form, "aspect_ratio", "no size means no aspect_ratio")
	}
}

func TestUnknownModelIsRejectedBeforeSending(t *testing.T) {
	var s seen
	srv := serve(t, &s, nil)
	defer srv.Close()
	for _, m := range []string{"../x", "flux", "sd3/../../x", "unknown-model"} {
		_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, m), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, m)
		require.Equal(t, chat.ClassBadRequest, ue.Class)
		require.True(t, ue.NotSent)
	}
	require.Zero(t, s.calls.Load())
}

func TestResponseDecodes(t *testing.T) {
	var s seen
	srv := serve(t, &s, nil)
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
	require.Equal(t, pixel(t), res.Images[0].Data)
	require.Equal(t, "image/png", res.Images[0].MIME)
	require.Empty(t, res.Adjusted)
}

func TestSizeRounding(t *testing.T) {
	cases := []struct{ req, aspect, adjusted string }{
		{"1024x1024", "1:1", ""},
		{"512x512", "1:1", "1024x1024"},
		{"1344x768", "16:9", ""},
		{"1920x1080", "16:9", "1344x768"},
		{"1080x1920", "9:16", "768x1344"},
		{"1536x640", "21:9", ""},
		{"2400x1000", "21:9", "1536x640"},
		{"1216x832", "3:2", ""},
		{"1500x1000", "3:2", "1216x832"},
		{"832x1216", "2:3", ""},
		{"1000x1250", "4:5", "896x1152"},
		{"640x1536", "9:21", ""},
		{"", "", ""},
	}
	for _, c := range cases {
		var s seen
		srv := serve(t, &s, nil)
		res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, "core"), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p", Size: c.req})
		srv.Close()
		require.NoError(t, err, c)
		if c.aspect == "" {
			require.NotContains(t, s.form, "aspect_ratio", c)
		} else {
			require.Equal(t, c.aspect, s.form["aspect_ratio"], c)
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
		{401, `{"id":"x","name":"unauthorized","errors":["Incorrect authentication credentials."]}`, chat.ClassAuth},
		{403, `{"id":"x","name":"forbidden","errors":["not allowed"]}`, chat.ClassAuth},
		{403, `{"id":"x","name":"content_moderation","errors":["Your request was flagged by our content moderation system"]}`, chat.ClassContentFilter},
		{403, `{"errors":["content_moderation mentioned in prose"]}`, chat.ClassAuth},
		{402, `{"name":"insufficient_balance","errors":["not enough credits"]}`, chat.ClassQuotaExhausted},
		{400, `{"name":"bad_request","errors":["prompt: required"]}`, chat.ClassBadRequest},
		{422, `{"name":"invalid_parameters","errors":["x"]}`, chat.ClassBadRequest},
		{413, `{"name":"payload_too_large"}`, chat.ClassBadRequest},
		{429, `{"name":"rate_limit_exceeded","errors":["You have made more than 150 requests in 10 seconds"]}`, chat.ClassRateLimited},
		{500, `{"name":"internal_error"}`, chat.ClassServer},
		{504, ``, chat.ClassTimeout},
	}
	for _, c := range cases {
		var s seen
		srv := serve(t, &s, func(w http.ResponseWriter, n int32) {
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		})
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

func TestFinishReasonContentFilteredIsContentFilter(t *testing.T) {
	var s seen
	srv := serve(t, &s, func(w http.ResponseWriter, n int32) {
		w.Header().Set("Finish-Reason", "CONTENT_FILTERED")
		_, _ = w.Write(pixel(t))
	})
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.Nil(t, res)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassContentFilter, ue.Class)
}

func TestBodyThatIsNotAnImageIsInvalid(t *testing.T) {
	var s seen
	srv := serve(t, &s, func(w http.ResponseWriter, n int32) { _, _ = w.Write([]byte(`{"image":"abc"}`)) })
	defer srv.Close()
	_, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Equal(t, "invalid upstream response", ue.Message)
}

func TestOversizeImageIsRejectedNotTruncated(t *testing.T) {
	big := make([]byte, tool.MaxImageBytes+1)
	copy(big, pixel(t))
	var s seen
	srv := serve(t, &s, func(w http.ResponseWriter, n int32) { _, _ = w.Write(big) })
	defer srv.Close()
	res, err := New(config.Policy{}).Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.Nil(t, res)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, tool.ErrTooLarge.Error(), ue.Message)
}

func TestNSequencingAndPartialFailure(t *testing.T) {
	var s seen
	failAt := int32(-1)
	srv := serve(t, &s, func(w http.ResponseWriter, n int32) {
		if n == failAt {
			w.WriteHeader(500)
			return
		}
		_, _ = w.Write(pixel(t))
	})
	defer srv.Close()
	a := New(config.Policy{})
	res, err := a.Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p", N: 3})
	require.NoError(t, err)
	require.Len(t, res.Images, 3)
	require.EqualValues(t, 3, s.calls.Load())

	var logBuf bytes.Buffer
	a.log = slog.New(slog.NewTextHandler(&logBuf, nil))
	s.calls.Store(0)
	failAt = 3
	res, err = a.Generate(context.Background(), target(srv.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "SECRET PROMPT", N: 3})
	require.Nil(t, res)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.EqualValues(t, 3, s.calls.Load())
	require.Contains(t, logBuf.String(), "level=WARN")
	require.Contains(t, logBuf.String(), "completed=2")
	require.Contains(t, logBuf.String(), "requested=3")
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
