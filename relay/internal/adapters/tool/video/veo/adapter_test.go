// SPDX-License-Identifier: Apache-2.0

package veo

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/video/internal/videoutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const (
	keyValue = "veo-SECRETKEY-123"
	opName   = "models/veo-3.0-generate-001/operations/abc123def456"
)

var key = secrets.Secret{Value: keyValue}

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func fixture(t *testing.T, name string) []byte {
	b, err := os.ReadFile("testdata/" + name)
	require.NoError(t, err)
	return b
}

func target(url, model string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "veo1", Type: ProviderType, BaseURL: url}, Model: model}
}

// newTest returns an adapter that may download from httptest servers (http,
// IP literal). The real host rule stays in force for everything but the port.
func newTest() *Adapter {
	a := New(config.Policy{})
	a.urls = videoutil.URLPolicy{AllowHTTP: true, AllowIP: true, HostOK: func(h string) bool { return h == "127.0.0.1" }}
	return a
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type timeoutError struct{}

func (timeoutError) Error() string { return "i/o timeout" }
func (timeoutError) Timeout() bool { return true }

func serve(t *testing.T, h http.HandlerFunc) *httptest.Server {
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	return srv
}

func upstreamErr(t *testing.T, err error) *chat.UpstreamError {
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	return ue
}

func TestSubmitShape(t *testing.T) {
	var gotPath, gotQuery, gotMethod, gotKey, gotAuth string
	var got map[string]any
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery, gotMethod = r.URL.Path, r.URL.RawQuery, r.Method
		gotKey, gotAuth = r.Header.Get("x-goog-api-key"), r.Header.Get("Authorization")
		require.NoError(t, json.NewDecoder(r.Body).Decode(&got))
		_, _ = w.Write(fixture(t, "submit.json"))
	})
	id, err := newTest().Submit(context.Background(), target(srv.URL+"/", "veo-3.0-fast-generate-001"), key,
		tool.VideoRequest{Prompt: "a fox", DurationSec: 6, AspectRatio: "9:16", Resolution: "1080p"})
	require.NoError(t, err)
	require.Equal(t, opName, id)
	require.Equal(t, http.MethodPost, gotMethod)
	require.Equal(t, "/v1beta/models/veo-3.0-fast-generate-001:predictLongRunning", gotPath)
	require.Empty(t, gotQuery, "the key must not be in the URL")
	require.Equal(t, keyValue, gotKey)
	require.Empty(t, gotAuth)
	require.Equal(t, map[string]any{
		"instances":  []any{map[string]any{"prompt": "a fox"}},
		"parameters": map[string]any{"aspectRatio": "9:16", "durationSeconds": float64(6), "resolution": "1080p"},
	}, got)
}

func TestSubmitDefaultModelAndOmitsEmpty(t *testing.T) {
	var gotPath string
	var got map[string]any
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		require.NoError(t, json.NewDecoder(r.Body).Decode(&got))
		_, _ = w.Write(fixture(t, "submit.json"))
	})
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 8})
	require.NoError(t, err)
	require.Equal(t, "/v1beta/models/veo-3.0-generate-001:predictLongRunning", gotPath)
	require.Equal(t, map[string]any{"durationSeconds": float64(8)}, got["parameters"])
}

func TestSubmitRejectsUnsafeParametersBeforeSending(t *testing.T) {
	var hits atomic.Int32
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	for _, tc := range []struct {
		name, model string
		req         tool.VideoRequest
	}{
		{"model path", "../x:predict", tool.VideoRequest{Prompt: "p", DurationSec: 5}},
		{"model slash", "a/b", tool.VideoRequest{Prompt: "p", DurationSec: 5}},
		{"aspect", "", tool.VideoRequest{Prompt: "p", DurationSec: 5, AspectRatio: "16:9\"}"}},
		{"resolution", "", tool.VideoRequest{Prompt: "p", DurationSec: 5, Resolution: "7 20"}},
	} {
		_, err := newTest().Submit(context.Background(), target(srv.URL, tc.model), key, tc.req)
		ue := upstreamErr(t, err)
		require.Equal(t, chat.ClassBadRequest, ue.Class, tc.name)
		require.True(t, ue.NotSent, tc.name)
	}
	require.Zero(t, hits.Load())
}

func TestDurationRounding(t *testing.T) {
	for in, want := range map[int]int{-1: 4, 0: 4, 1: 4, 3: 4, 4: 4, 5: 6, 6: 6, 7: 8, 8: 8, 9: 8, 300: 8} {
		require.Equal(t, want, RoundDuration(in), "in=%d", in)
	}
	var got map[string]any
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		require.NoError(t, json.NewDecoder(r.Body).Decode(&got))
		_, _ = w.Write(fixture(t, "submit.json"))
	})
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	require.NoError(t, err)
	require.Equal(t, float64(6), got["parameters"].(map[string]any)["durationSeconds"])
}

func TestOperationNameValidation(t *testing.T) {
	for _, ok := range []string{opName, "models/veo-2.0/operations/a_b-c.1"} {
		require.True(t, ValidOperation(ok), ok)
	}
	for _, bad := range []string{
		"", "operations/x", "models/m/operations/", "models//operations/x", "models/m/operations/x/y",
		"models/../operations/x", "models/m/operations/..", "models/m/operations/a..b", "models/./operations/x",
		"../models/m/operations/x", "models/m/operations/x?key=1", "models/m/operations/x#f", "models/m/operations/x%2f..",
		"https://evil.example/models/m/operations/x", "/models/m/operations/x", "models/m/operations/x\n",
		"models/m/operations/x y", "models/m/operations/" + strings.Repeat("a", 300),
	} {
		require.False(t, ValidOperation(bad), bad)
	}
}

func TestSubmitRejectsInvalidOperationName(t *testing.T) {
	for _, name := range []string{"models/../operations/x", "http://evil/x", "x?key=1", "", "models/m/operations/x/../../y"} {
		b, _ := json.Marshal(map[string]string{"name": name})
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(b) })
		_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
		ue := upstreamErr(t, err)
		// 2xx: the provider may have accepted, so neither fallback-safe nor never-sent.
		require.Zero(t, ue.Status, name)
		require.False(t, ue.NotSent, name)
	}
	for _, body := range []string{`{"name":5}`, `[]`, `nope`, `{}`} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) })
		_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
		ue := upstreamErr(t, err)
		require.Zero(t, ue.Status, body)
		require.False(t, ue.NotSent, body)
	}
}

func TestPollRejectsInvalidOperationNameBeforeRequest(t *testing.T) {
	var hits atomic.Int32
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	for _, name := range []string{"models/../operations/x", "models/m/operations/x?key=abc", "https://evil/x", "", "../../etc/passwd"} {
		_, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, name)
		require.Equal(t, chat.ClassBadRequest, upstreamErr(t, err).Class, name)
	}
	require.Zero(t, hits.Load())
}

func TestPollStateMapping(t *testing.T) {
	const uri = "https://generativelanguage.googleapis.com/v1beta/files/xyz789:download?alt=media"
	for _, tc := range []struct {
		name  string
		body  string
		state string
		url   string
		class chat.ErrClass
	}{
		{"not done (field absent)", string(fixture(t, "poll_running.json")), tool.StateRunning, "", ""},
		{"done=false", `{"done":false}`, tool.StateRunning, "", ""},
		{"done wrong type", `{"done":"true"}`, tool.StateRunning, "", ""},
		{"empty object", `{}`, tool.StateRunning, "", ""},
		{"done with video", string(fixture(t, "poll_done.json")), tool.StateSucceeded, uri, ""},
		{"skips malformed samples", `{"done":true,"response":{"generateVideoResponse":{"generatedSamples":[1,{"video":3},{"video":{"uri":7}},{"video":{"uri":"` + uri + `"}}]}}}`, tool.StateSucceeded, uri, ""},
		{"filtered", string(fixture(t, "poll_filtered.json")), tool.StateFailed, "", chat.ClassContentFilter},
		{"filtered by reasons only", `{"done":true,"response":{"generateVideoResponse":{"raiMediaFilteredReasons":["x"]}}}`, tool.StateFailed, "", chat.ClassContentFilter},
		{"filtered count zero", `{"done":true,"response":{"generateVideoResponse":{"raiMediaFilteredCount":0}}}`, tool.StateFailed, "", chat.ClassServer},
		{"done without video", `{"done":true,"response":{}}`, tool.StateFailed, "", chat.ClassServer},
		{"done response wrong type", `{"done":true,"response":[1]}`, tool.StateFailed, "", chat.ClassServer},
		{"error INTERNAL", string(fixture(t, "poll_error.json")), tool.StateFailed, "", chat.ClassServer},
		{"error by code only", `{"done":true,"error":{"code":8,"message":"x"}}`, tool.StateFailed, "", chat.ClassRateLimited},
		{"error resource exhausted", `{"done":true,"error":{"status":"RESOURCE_EXHAUSTED","message":"x"}}`, tool.StateFailed, "", chat.ClassRateLimited},
		{"error resource exhausted per day", `{"done":true,"error":{"status":"RESOURCE_EXHAUSTED","details":[{"violations":[{"quotaId":"GenerateVideosPerDayPerProject"}]}]}}`, tool.StateFailed, "", chat.ClassQuotaExhausted},
		{"error permission", `{"done":true,"error":{"status":"PERMISSION_DENIED"}}`, tool.StateFailed, "", chat.ClassAuth},
		{"error invalid argument", `{"done":true,"error":{"status":"INVALID_ARGUMENT"}}`, tool.StateFailed, "", chat.ClassBadRequest},
		{"error deadline", `{"done":true,"error":{"status":"DEADLINE_EXCEEDED"}}`, tool.StateFailed, "", chat.ClassTimeout},
		{"error blocked by reason", `{"done":true,"error":{"status":"FAILED_PRECONDITION","details":[{"reason":"SAFETY"}]}}`, tool.StateFailed, "", chat.ClassContentFilter},
		{"error prose about safety is not content_filter", `{"done":true,"error":{"status":"INVALID_ARGUMENT","message":"blocked by safety filters"}}`, tool.StateFailed, "", chat.ClassBadRequest},
		{"error without done", `{"error":{"status":"UNAVAILABLE"}}`, tool.StateFailed, "", chat.ClassServer},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gotPath, gotKey, gotQuery string
			srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
				gotPath, gotKey, gotQuery = r.URL.Path, r.Header.Get("x-goog-api-key"), r.URL.RawQuery
				_, _ = w.Write([]byte(tc.body))
			})
			st, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, opName)
			require.NoError(t, err)
			require.Equal(t, "/v1beta/"+opName, gotPath)
			require.Equal(t, keyValue, gotKey)
			require.Empty(t, gotQuery)
			require.Equal(t, tc.state, st.State)
			require.Equal(t, tc.url, st.DownloadURL)
			if tc.class == "" {
				require.Nil(t, st.Err)
			} else {
				require.NotNil(t, st.Err)
				require.Equal(t, tc.class, st.Err.Class)
			}
		})
	}
}

func TestPollTransientErrorsAreErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		class  chat.ErrClass
	}{
		{"500", 500, `{"error":{"status":"INTERNAL"}}`, chat.ClassServer},
		{"503", 503, `{"error":{"status":"UNAVAILABLE"}}`, chat.ClassServer},
		{"504", 504, ``, chat.ClassTimeout},
		{"429", 429, `{"error":{"status":"RESOURCE_EXHAUSTED"}}`, chat.ClassRateLimited},
		{"2xx not json", 200, `<html>`, chat.ClassServer},
		{"2xx array", 200, `[]`, chat.ClassServer},
		{"403", 403, `{"error":{"status":"PERMISSION_DENIED"}}`, chat.ClassAuth},
		{"404", 404, `{"error":{"status":"NOT_FOUND"}}`, chat.ClassBadRequest},
	} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		})
		_, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, opName)
		ue := upstreamErr(t, err)
		require.Equal(t, tc.class, ue.Class, tc.name)
		require.False(t, ue.NotSent, tc.name)
	}
}

func TestFailureReasonScrubbed(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(fixture(t, "poll_error.json")) })
	st, err := newTest().Poll(context.Background(), target(srv.URL, ""), secrets.Secret{Value: "SECRETKEY-123"}, opName)
	require.NoError(t, err)
	require.Equal(t, tool.StateFailed, st.State)
	require.NotContains(t, st.Err.Message, "SECRETKEY-123")
	require.NotContains(t, st.Err.Message, "http")
	require.NotContains(t, st.Err.Message, "internal.example")
	require.Contains(t, st.Err.Message, "Internal error at [url]")

	srv2 := serve(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := json.Marshal(map[string]any{"done": true, "error": map[string]any{"status": "INTERNAL", "message": strings.Repeat("x", 10000)}})
		_, _ = w.Write(b)
	})
	st, err = newTest().Poll(context.Background(), target(srv2.URL, ""), key, opName)
	require.NoError(t, err)
	require.LessOrEqual(t, len([]rune(st.Err.Message)), videoutil.MaxReasonRunes)

	// A content-policy block never relays upstream text (it may echo the prompt).
	srv3 := serve(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(fixture(t, "poll_filtered.json")) })
	st, err = newTest().Poll(context.Background(), target(srv3.URL, ""), key, opName)
	require.NoError(t, err)
	require.NotContains(t, st.Err.Message, "violate")
}

func TestClassify(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		class  chat.ErrClass
	}{
		{"401", 401, `{"error":{"status":"UNAUTHENTICATED"}}`, chat.ClassAuth},
		{"403", 403, `{"error":{"status":"PERMISSION_DENIED"}}`, chat.ClassAuth},
		{"400 invalid key", 400, `{"error":{"code":400,"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}`, chat.ClassAuth},
		{"400 key text in message only", 400, `{"error":{"status":"INVALID_ARGUMENT","message":"API_KEY_INVALID"}}`, chat.ClassBadRequest},
		{"429 per-minute message", 429, `{"error":{"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for requests per minute"}}`, chat.ClassRateLimited},
		{"429 billing exhausted", 429, `{"error":{"status":"RESOURCE_EXHAUSTED","message":"Insufficient credits on this account"}}`, chat.ClassQuotaExhausted},
		{"429 plain", 429, `{"error":{"status":"RESOURCE_EXHAUSTED"}}`, chat.ClassRateLimited},
		{"429 no body", 429, ``, chat.ClassRateLimited},
		{"429 per-day quotaId", 429, `{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"@type":"x/google.rpc.QuotaFailure","violations":[{"quotaId":"GenerateVideosRequestsPerDayPerProject"}]}]}}`, chat.ClassQuotaExhausted},
		{"429 per-minute quotaId", 429, `{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"violations":[{"quotaId":"GenerateRequestsPerMinutePerProject"}]}]}}`, chat.ClassRateLimited},
		{"429 prompt echo", 429, `{"prompt":"insufficient credits"}`, chat.ClassRateLimited},
		{"400 blocked reason", 400, `{"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"PROHIBITED_CONTENT"}]}}`, chat.ClassContentFilter},
		{"400 blocked prose", 400, `{"error":{"status":"INVALID_ARGUMENT","message":"prompt was blocked for safety"}}`, chat.ClassBadRequest},
		{"400", 400, `{"error":{"status":"INVALID_ARGUMENT"}}`, chat.ClassBadRequest},
		{"402", 402, ``, chat.ClassQuotaExhausted},
		{"408", 408, ``, chat.ClassTimeout},
		{"504", 504, ``, chat.ClassTimeout},
		{"500", 500, ``, chat.ClassServer},
		{"503", 503, `{"error":{"status":"UNAVAILABLE"}}`, chat.ClassServer},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Retry-After", "7")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})
			_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "SECRET PROMPT", DurationSec: 5})
			ue := upstreamErr(t, err)
			require.Equal(t, tc.class, ue.Class)
			require.Equal(t, tc.status, ue.Status)
			require.False(t, ue.NotSent)
			require.Equal(t, "7", ue.RetryAfter)
			require.NotContains(t, err.Error(), keyValue)
			require.NotContains(t, err.Error(), "SECRET PROMPT")
			require.NotContains(t, err.Error(), srv.URL)
		})
	}
}

func TestSubmitNotSentSemantics(t *testing.T) {
	t.Run("dial failure is not sent", func(t *testing.T) {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		require.NoError(t, err)
		addr := l.Addr().String()
		require.NoError(t, l.Close())
		_, err = newTest().Submit(context.Background(), target("http://"+addr, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
		ue := upstreamErr(t, err)
		require.True(t, ue.NotSent)
		require.Zero(t, ue.Status)
		require.NotContains(t, err.Error(), addr)
	})
	t.Run("connection dropped after the request was read is not NotSent", func(t *testing.T) {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			c, _, err := w.(http.Hijacker).Hijack()
			require.NoError(t, err)
			_ = c.Close()
		})
		_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
		ue := upstreamErr(t, err)
		require.False(t, ue.NotSent)
		require.Zero(t, ue.Status)
	})
	t.Run("timeout after the request was written is not NotSent", func(t *testing.T) {
		a := newTest()
		a.client = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			_, _ = io.Copy(io.Discard, r.Body)
			return nil, timeoutError{}
		})}
		_, err := a.Submit(context.Background(), target("http://api.invalid", ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
		ue := upstreamErr(t, err)
		require.False(t, ue.NotSent)
		require.Zero(t, ue.Status)
		require.Equal(t, chat.ClassTimeout, ue.Class)
	})
	t.Run("http status carries the status", func(t *testing.T) {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) })
		_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
		ue := upstreamErr(t, err)
		require.Equal(t, 500, ue.Status)
		require.False(t, ue.NotSent)
	})
	t.Run("dial failure on poll is not reported as NotSent", func(t *testing.T) {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		require.NoError(t, err)
		addr := l.Addr().String()
		require.NoError(t, l.Close())
		_, err = newTest().Poll(context.Background(), target("http://"+addr, ""), key, opName)
		require.False(t, upstreamErr(t, err).NotSent)
	})
}

func TestContextCancelIsNotClassified(t *testing.T) {
	var ue *chat.UpstreamError
	ctx, cancel := context.WithCancel(context.Background())
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body) // the server notices a closed connection once the body is read
		cancel()
		<-r.Context().Done()
	})
	_, err := newTest().Submit(ctx, target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	require.ErrorIs(t, err, context.Canceled)
	require.False(t, errors.As(err, &ue))

	ctx2, cancel2 := context.WithCancel(context.Background())
	srv2 := serve(t, func(w http.ResponseWriter, r *http.Request) {
		cancel2()
		<-r.Context().Done()
	})
	_, err = newTest().Poll(ctx2, target(srv2.URL, ""), key, opName)
	require.ErrorIs(t, err, context.Canceled)
	require.False(t, errors.As(err, &ue))
}

func TestDownloadSendsKeyInHeaderNotURL(t *testing.T) {
	var gotKey, gotAuth, gotRawQuery, gotPath string
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		gotKey, gotAuth, gotRawQuery, gotPath = r.Header.Get("x-goog-api-key"), r.Header.Get("Authorization"), r.URL.RawQuery, r.URL.Path
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("mp4-bytes"))
	})
	tg := target(srv.URL, "")
	tg.Provider.Headers = map[string]string{"X-Custom": "yes"}
	rc, mt, err := newTest().Download(context.Background(), tg, key, tool.VideoStatus{State: tool.StateSucceeded, DownloadURL: srv.URL + "/v1beta/files/xyz789:download?alt=media"})
	require.NoError(t, err)
	defer func() { _ = rc.Close() }()
	b, err := io.ReadAll(rc)
	require.NoError(t, err)
	require.Equal(t, "mp4-bytes", string(b))
	require.Equal(t, "video/mp4", mt)
	require.Equal(t, keyValue, gotKey)
	require.Empty(t, gotAuth)
	require.Equal(t, "alt=media", gotRawQuery)
	require.Equal(t, "/v1beta/files/xyz789:download", gotPath)
	require.NotContains(t, gotRawQuery, keyValue)
}

func TestDownloadRejectsForeignHost(t *testing.T) {
	var hits atomic.Int32
	canary := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	cu, _ := url.Parse(canary.URL)
	a := New(config.Policy{}) // strict policy
	for _, raw := range []string{
		"",
		"https://evil.example/v1beta/files/x:download?alt=media",
		"https://generativelanguage.googleapis.com.evil.example/v1beta/files/x",
		"https://evilgenerativelanguage.googleapis.com/v1beta/files/x",
		"https://googleapis.com/v1beta/files/x",
		"https://storage.googleapis.com/bucket/x.mp4",
		"http://generativelanguage.googleapis.com/v1beta/files/x:download?alt=media", // not https
		"ftp://generativelanguage.googleapis.com/x",
		"https://user:pw@generativelanguage.googleapis.com/v1beta/files/x",
		"https://generativelanguage.googleapis.com@evil.example/v1beta/files/x",
		"https://generativelanguage.googleapis.com:8443/v1beta/files/x",
		"https://generativelanguage.googleapis.com\\@evil.example/x",
		"https://generativelanguage.googleapis.com/v1beta/files/x:download?alt=media&key=AIzaFOREIGN",
		"https://generativelanguage.googleapis.com/v1beta/files/x:download?KEY=abc",
		"https://generativelanguage.googleapis.com/v1beta/files/x:download?%6bey=abc",
		"https://generativelanguage.googleapis.com/v1beta/files/x:download?api_key=abc",
		"https://127.0.0.1/v1beta/files/x",
		"https://[::1]/v1beta/files/x",
		canary.URL + "/v1beta/files/x",
		"http://" + cu.Host + "/x",
	} {
		_, _, err := a.Download(context.Background(), target("", ""), key, tool.VideoStatus{DownloadURL: raw})
		ue := upstreamErr(t, err)
		require.Equal(t, chat.ClassServer, ue.Class, raw)
		require.NotContains(t, err.Error(), "evil", raw)
		require.NotContains(t, err.Error(), "AIzaFOREIGN", raw)
	}
	require.Zero(t, hits.Load())

	// The relaxed test policy still insists on the host it names.
	_, _, err := newTest().Download(context.Background(), target(canary.URL, ""), key, tool.VideoStatus{DownloadURL: "http://localhost:" + cu.Port() + "/x"})
	require.Error(t, err)
	require.Zero(t, hits.Load())
}

func TestDownloadAcceptsRealResultURI(t *testing.T) {
	a := New(config.Policy{})
	got, err := a.checkDownloadURL("https://generativelanguage.googleapis.com/v1beta/files/xyz789:download?alt=media")
	require.NoError(t, err)
	require.Equal(t, "https://generativelanguage.googleapis.com/v1beta/files/xyz789:download?alt=media", got)
	_, err = a.checkDownloadURL("https://GenerativeLanguage.GoogleAPIs.com./v1beta/files/x")
	require.NoError(t, err)
}

func TestDownloadDoesNotFollowRedirects(t *testing.T) {
	var canaryHits atomic.Int32
	var canaryKey atomic.Value
	canary := serve(t, func(w http.ResponseWriter, r *http.Request) {
		canaryHits.Add(1)
		canaryKey.Store(r.Header.Get("x-goog-api-key"))
		_, _ = w.Write([]byte("stolen"))
	})
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, canary.URL+"/x", http.StatusFound)
	})
	_, _, err := newTest().Download(context.Background(), target(srv.URL, ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v1beta/files/x"})
	ue := upstreamErr(t, err)
	require.Equal(t, http.StatusFound, ue.Status)
	require.Zero(t, canaryHits.Load())

	api := serve(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, canary.URL+"/x", http.StatusTemporaryRedirect)
	})
	_, err = newTest().Submit(context.Background(), target(api.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	require.Error(t, err)
	_, err = newTest().Poll(context.Background(), target(api.URL, ""), key, opName)
	require.Error(t, err)
	require.Zero(t, canaryHits.Load())
}

func TestDownloadOversizeIsErrTooLarge(t *testing.T) {
	body := strings.Repeat("z", 2048)
	t.Run("content-length", func(t *testing.T) {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = io.WriteString(w, body)
		})
		a := newTest()
		a.maxDownload = 1024
		_, _, err := a.Download(context.Background(), target(srv.URL, ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v1beta/files/x"})
		require.ErrorIs(t, err, tool.ErrTooLarge)
	})
	t.Run("streamed without length", func(t *testing.T) {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = io.WriteString(w, body[:1024])
			w.(http.Flusher).Flush()
			_, _ = io.WriteString(w, body[1024:])
		})
		a := newTest()
		a.maxDownload = 1024
		rc, _, err := a.Download(context.Background(), target(srv.URL, ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v1beta/files/x"})
		require.NoError(t, err)
		defer func() { _ = rc.Close() }()
		_, err = io.ReadAll(rc)
		require.ErrorIs(t, err, tool.ErrTooLarge)
	})
}

func TestDownloadFailureClasses(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		ct     string
		class  chat.ErrClass
	}{
		{"401 is auth: the key was sent", 401, "", chat.ClassAuth},
		{"403 is auth", 403, "", chat.ClassAuth},
		{"404", 404, "", chat.ClassServer},
		{"504", 504, "", chat.ClassTimeout},
		{"html with 200", 200, "text/html", chat.ClassServer},
	} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			if tc.ct != "" {
				w.Header().Set("Content-Type", tc.ct)
			}
			w.WriteHeader(tc.status)
			_, _ = io.WriteString(w, "body "+keyValue)
		})
		_, _, err := newTest().Download(context.Background(), target(srv.URL, ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v1beta/files/x"})
		ue := upstreamErr(t, err)
		require.Equal(t, tc.class, ue.Class, tc.name)
		require.NotContains(t, err.Error(), keyValue)
		require.NotContains(t, err.Error(), srv.URL)
	}
}

func TestErrorsNeverContainKeyOrPromptOrURL(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		_, _ = io.WriteString(w, `{"error":{"message":"bad `+keyValue+` prompt SECRET PROMPT at `+r.Host+`"}}`)
	})
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "SECRET PROMPT", DurationSec: 5})
	require.Error(t, err)
	for _, bad := range []string{keyValue, "SECRET PROMPT", srv.URL, "127.0.0.1"} {
		require.NotContains(t, err.Error(), bad)
	}
}

// The router prices a job with EffectiveDuration, so it must be exactly what
// goes on the wire (and what the provider bills), for every requested value.
func TestEffectiveDurationIsTheDurationOnTheWire(t *testing.T) {
	var _ tool.DurationRounder = (*Adapter)(nil)
	var got map[string]any
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		require.NoError(t, json.NewDecoder(r.Body).Decode(&got))
		_, _ = w.Write(fixture(t, "submit.json"))
	})
	a := newTest()
	for _, sec := range []int{-1, 0, 1, 3, 4, 5, 6, 7, 8, 9, 60, 300} {
		_, err := a.Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: sec})
		require.NoError(t, err)
		require.Equal(t, float64(a.EffectiveDuration(sec)), got["parameters"].(map[string]any)["durationSeconds"], "sec=%d", sec)
	}
	require.Equal(t, 8, a.EffectiveDuration(300), "long requests clamp down to the maximum")
	require.Equal(t, 4, a.EffectiveDuration(1), "short requests clamp up to the minimum")
}

func TestDownloadExactSizeIsOK(t *testing.T) {
	body := strings.Repeat("z", 1024)
	for _, chunked := range []bool{false, true} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = io.WriteString(w, body)
			if chunked {
				w.(http.Flusher).Flush()
			}
		})
		a := newTest()
		a.maxDownload = 1024
		rc, _, err := a.Download(context.Background(), target(srv.URL, ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v1beta/files/x"})
		require.NoError(t, err)
		b, err := io.ReadAll(rc)
		_ = rc.Close()
		require.NoError(t, err)
		require.Len(t, b, 1024)
	}
}

// The key is sent only to the Google host. A base_url that points elsewhere (a
// gateway, a proxy) never receives a download, so a gateway key cannot leak to
// Google through the result URI, and the Google key cannot be sent anywhere
// else.
func TestDownloadRefusedWhenBaseURLIsNotTheDownloadHost(t *testing.T) {
	var hits atomic.Int32
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	// Under the test policy only 127.0.0.1 is the download host; "localhost"
	// stands in for a gateway host.
	cu, _ := url.Parse(srv.URL)
	gateway := "http://localhost:" + cu.Port()
	_, _, err := newTest().Download(context.Background(), target(gateway, ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v1beta/files/x"})
	ue := upstreamErr(t, err)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Equal(t, "download is not available through this provider base_url", ue.Message)
	require.Zero(t, hits.Load())

	// Strict policy: a gateway base_url refuses a perfectly good Google URI.
	a := New(config.Policy{})
	_, _, err = a.Download(context.Background(), target("https://gateway.example.net", ""), key,
		tool.VideoStatus{DownloadURL: "https://generativelanguage.googleapis.com/v1beta/files/x:download?alt=media"})
	require.Equal(t, "download is not available through this provider base_url", upstreamErr(t, err).Message)
	require.NotContains(t, err.Error(), "gateway.example.net")
	// The default and an explicit Google base_url are fine.
	require.True(t, a.keyHostOK(target("", "")))
	require.True(t, a.keyHostOK(target("https://generativelanguage.googleapis.com/", "")))
}

// A quota or credits answer on a poll must not end a job the provider is
// already running (and billing): the manager treats rate_limited as transient.
func TestPollDowngradesQuotaToRateLimited(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		class  chat.ErrClass
	}{
		{"402", 402, ``, chat.ClassRateLimited},
		{"429 billing", 429, `{"error":{"status":"RESOURCE_EXHAUSTED","message":"Insufficient credits"}}`, chat.ClassRateLimited},
		{"429 per-day quotaId", 429, `{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"violations":[{"quotaId":"XPerDayPerProject"}]}]}}`, chat.ClassRateLimited},
		{"429 plain", 429, `{"error":{"status":"RESOURCE_EXHAUSTED"}}`, chat.ClassRateLimited},
		{"401 stays auth", 401, ``, chat.ClassAuth},
		{"403 stays auth", 403, ``, chat.ClassAuth},
		{"404 stays bad_request", 404, ``, chat.ClassBadRequest},
	} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		})
		_, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, opName)
		require.Equal(t, tc.class, upstreamErr(t, err).Class, tc.name)
	}
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(402) })
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	require.Equal(t, chat.ClassQuotaExhausted, upstreamErr(t, err).Class)
}

func TestPollDeadlineExceededIsNotClassified(t *testing.T) {
	var hits atomic.Int32
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	_, err := newTest().Poll(ctx, target(srv.URL, ""), key, opName)
	require.ErrorIs(t, err, context.DeadlineExceeded)
	var ue *chat.UpstreamError
	require.False(t, errors.As(err, &ue))
}

// A 3xx answer to a submit is not followed. It surfaces as a server error that
// carries the status: the provider answered and did not accept, so the router
// may fall back. (A gateway that redirects submits is a misconfiguration.)
func TestSubmitRedirectIsServerErrorWithStatus(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://elsewhere.invalid/x", http.StatusTemporaryRedirect)
	})
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	ue := upstreamErr(t, err)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Equal(t, http.StatusTemporaryRedirect, ue.Status)
	require.False(t, ue.NotSent)
	require.NotContains(t, err.Error(), "elsewhere")
}
