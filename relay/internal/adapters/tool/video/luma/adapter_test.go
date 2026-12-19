// SPDX-License-Identifier: Apache-2.0

package luma

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/video/internal/videoutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const (
	keyValue = "luma-SECRETKEY-123"
	genID    = "3c6fe0a4-1f5b-4b50-9b5e-0d5a3d3bb2a1"
)

var key = secrets.Secret{Value: keyValue}

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func fixture(t *testing.T, name string) []byte {
	b, err := os.ReadFile("testdata/" + name)
	require.NoError(t, err)
	return b
}

func target(url, model string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "luma1", Type: ProviderType, BaseURL: url}, Model: model}
}

// newTest returns an adapter that may reach httptest servers (http, IP literal).
func newTest() *Adapter {
	a := New(config.Policy{})
	a.urls = videoutil.URLPolicy{AllowHTTP: true, AllowIP: true}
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
	var gotPath, gotMethod, gotAuth, gotCT string
	var got map[string]any
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotMethod, gotAuth, gotCT = r.URL.Path, r.Method, r.Header.Get("Authorization"), r.Header.Get("Content-Type")
		require.NoError(t, json.NewDecoder(r.Body).Decode(&got))
		_, _ = w.Write(fixture(t, "submit.json"))
	})
	id, err := newTest().Submit(context.Background(), target(srv.URL+"/", "ray-flash-2"), key,
		tool.VideoRequest{Prompt: "a fox", DurationSec: 5, AspectRatio: "16:9", Resolution: "720p"})
	require.NoError(t, err)
	require.Equal(t, genID, id)
	require.Equal(t, http.MethodPost, gotMethod)
	require.Equal(t, "/dream-machine/v1/generations", gotPath)
	require.Equal(t, "Bearer "+keyValue, gotAuth)
	require.Equal(t, "application/json", gotCT)
	require.Equal(t, map[string]any{"prompt": "a fox", "model": "ray-flash-2", "duration": "5s", "aspect_ratio": "16:9", "resolution": "720p"}, got)
}

func TestSubmitDefaultsAndOmitsEmpty(t *testing.T) {
	var got map[string]any
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		require.NoError(t, json.NewDecoder(r.Body).Decode(&got))
		_, _ = w.Write(fixture(t, "submit.json"))
	})
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 9})
	require.NoError(t, err)
	require.Equal(t, map[string]any{"prompt": "p", "model": "ray-2", "duration": "9s"}, got)
}

func TestSubmitRejectsUnsafeParametersBeforeSending(t *testing.T) {
	var hits atomic.Int32
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	for _, tc := range []struct {
		name, model string
		req         tool.VideoRequest
	}{
		{"model path", "../x", tool.VideoRequest{Prompt: "p", DurationSec: 5}},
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
	for in, want := range map[int]int{-3: 5, 0: 5, 1: 5, 4: 5, 5: 5, 6: 5, 7: 9, 8: 9, 9: 9, 10: 9, 300: 9} {
		require.Equal(t, want, RoundDuration(in), "in=%d", in)
	}
	var got map[string]any
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		require.NoError(t, json.NewDecoder(r.Body).Decode(&got))
		_, _ = w.Write(fixture(t, "submit.json"))
	})
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 7})
	require.NoError(t, err)
	require.Equal(t, "9s", got["duration"])
}

func TestSubmitUnusableIDIsUncertain(t *testing.T) {
	for _, body := range []string{`{"id":"../../x"}`, `{"id":""}`, `{"id":12}`, `{}`, `[]`, `not json`} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(body)) })
		_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
		ue := upstreamErr(t, err)
		// A 2xx answer means the provider may have accepted: the router must
		// neither fall back (Status != 0) nor treat it as never sent.
		require.Zero(t, ue.Status, body)
		require.False(t, ue.NotSent, body)
		require.Equal(t, "invalid upstream response", ue.Message, body)
	}
}

func TestPollStateMapping(t *testing.T) {
	for _, tc := range []struct {
		name  string
		body  string
		state string
		url   string
		class chat.ErrClass
	}{
		{"queued", string(fixture(t, "poll_queued.json")), tool.StateQueued, "", ""},
		{"dreaming", string(fixture(t, "poll_dreaming.json")), tool.StateRunning, "", ""},
		{"completed", string(fixture(t, "poll_completed.json")), tool.StateSucceeded, "https://storage.cdn-luma.com/dream_machine/abc/video.mp4", ""},
		{"completed without asset", `{"state":"completed","assets":{}}`, tool.StateFailed, "", chat.ClassServer},
		{"completed assets wrong type", `{"state":"completed","assets":[1]}`, tool.StateFailed, "", chat.ClassServer},
		{"failed", string(fixture(t, "poll_failed.json")), tool.StateFailed, "", chat.ClassServer},
		{"failed no reason", `{"state":"failed"}`, tool.StateFailed, "", chat.ClassServer},
		{"unknown state keeps running", `{"state":"rendering_v2"}`, tool.StateRunning, "", ""},
		{"missing state keeps running", `{}`, tool.StateRunning, "", ""},
		{"state wrong type keeps running", `{"state":7}`, tool.StateRunning, "", ""},
		{"mixed case", `{"state":" Queued "}`, tool.StateQueued, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var gotPath, gotAuth string
			srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
				gotPath, gotAuth = r.URL.Path, r.Header.Get("Authorization")
				_, _ = w.Write([]byte(tc.body))
			})
			st, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, genID)
			require.NoError(t, err)
			require.Equal(t, "/dream-machine/v1/generations/"+genID, gotPath)
			require.Equal(t, "Bearer "+keyValue, gotAuth)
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
		{"502", 502, `{"detail":"bad gateway"}`, chat.ClassServer},
		{"503", 503, ``, chat.ClassServer},
		{"504", 504, ``, chat.ClassTimeout},
		{"429", 429, `{"detail":"slow down"}`, chat.ClassRateLimited},
		{"2xx not json", 200, `<html>`, chat.ClassServer},
		{"2xx array", 200, `[]`, chat.ClassServer},
		{"401", 401, `{"detail":"bad key"}`, chat.ClassAuth},
		{"404", 404, `{"detail":"not found"}`, chat.ClassBadRequest},
	} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		})
		_, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, genID)
		ue := upstreamErr(t, err)
		require.Equal(t, tc.class, ue.Class, tc.name)
		require.False(t, ue.NotSent, tc.name)
	}
}

func TestPollRejectsBadUpstreamID(t *testing.T) {
	var hits atomic.Int32
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	for _, id := range []string{"", "../etc/passwd", "a/b", "a?x=1", "a b", "https://evil/x", "a%2fb", strings.Repeat("a", 65)} {
		_, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, id)
		require.Equal(t, chat.ClassBadRequest, upstreamErr(t, err).Class, id)
	}
	require.Zero(t, hits.Load())
}

func TestFailureReasonScrubbed(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(fixture(t, "poll_failed.json"))
	})
	st, err := newTest().Poll(context.Background(), target(srv.URL, ""), secrets.Secret{Value: "SECRETKEY-123"}, genID)
	require.NoError(t, err)
	require.Equal(t, tool.StateFailed, st.State)
	require.NotContains(t, st.Err.Message, "SECRETKEY-123")
	require.NotContains(t, st.Err.Message, "http")
	require.NotContains(t, st.Err.Message, "luma.example")
	require.Contains(t, st.Err.Message, "Generation failed")
	require.Contains(t, st.Err.Message, "[url]")

	// Long reasons are capped.
	srv2 := serve(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := json.Marshal(map[string]any{"state": "failed", "failure_reason": strings.Repeat("x", 10000)})
		_, _ = w.Write(b)
	})
	st, err = newTest().Poll(context.Background(), target(srv2.URL, ""), key, genID)
	require.NoError(t, err)
	require.LessOrEqual(t, len([]rune(st.Err.Message)), videoutil.MaxReasonRunes)
}

func TestClassify(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		class  chat.ErrClass
	}{
		{"401", 401, `{"detail":"x"}`, chat.ClassAuth},
		{"403", 403, `{"detail":"x"}`, chat.ClassAuth},
		{"402", 402, ``, chat.ClassQuotaExhausted},
		{"429 plain", 429, `{"detail":"Too many requests"}`, chat.ClassRateLimited},
		{"429 no body", 429, ``, chat.ClassRateLimited},
		{"429 credits", 429, `{"detail":"Insufficient credits"}`, chat.ClassQuotaExhausted},
		{"429 credits but rate words", 429, `{"detail":"rate limit; not enough credits per minute"}`, chat.ClassRateLimited},
		{"429 prompt echoes credits", 429, `{"prompt":"insufficient credits","x":1}`, chat.ClassRateLimited},
		{"400 moderation prose is not content_filter", 400, `{"detail":"prompt blocked by safety moderation"}`, chat.ClassBadRequest},
		{"400 billing code", 400, `{"code":"billing_hard_limit_reached"}`, chat.ClassQuotaExhausted},
		{"400", 400, `{"detail":"bad aspect"}`, chat.ClassBadRequest},
		{"408", 408, ``, chat.ClassTimeout},
		{"504", 504, ``, chat.ClassTimeout},
		{"500", 500, ``, chat.ClassServer},
		{"503", 503, ``, chat.ClassServer},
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
			_, _ = io.Copy(io.Discard, r.Body) // the request was fully written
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
		_, err = newTest().Poll(context.Background(), target("http://"+addr, ""), key, genID)
		require.False(t, upstreamErr(t, err).NotSent)
	})
}

func TestContextCancelIsNotClassified(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body) // the server notices a closed connection once the body is read
		cancel()
		<-r.Context().Done()
	})
	_, err := newTest().Submit(ctx, target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	require.ErrorIs(t, err, context.Canceled)
	var ue *chat.UpstreamError
	require.False(t, errors.As(err, &ue))

	ctx2, cancel2 := context.WithCancel(context.Background())
	srv2 := serve(t, func(w http.ResponseWriter, r *http.Request) {
		cancel2()
		<-r.Context().Done()
	})
	_, err = newTest().Poll(ctx2, target(srv2.URL, ""), key, genID)
	require.ErrorIs(t, err, context.Canceled)
	require.False(t, errors.As(err, &ue))
}

func TestDownloadSendsNoAuthHeader(t *testing.T) {
	var hdr http.Header
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		hdr = r.Header.Clone()
		require.Empty(t, r.URL.RawQuery)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("mp4-bytes"))
	})
	tg := target("http://unused.invalid", "")
	tg.Provider.Headers = map[string]string{"X-Custom": "yes", "Authorization": "Bearer " + keyValue}
	rc, mt, err := newTest().Download(context.Background(), tg, key, tool.VideoStatus{State: tool.StateSucceeded, DownloadURL: srv.URL + "/v.mp4"})
	require.NoError(t, err)
	defer func() { _ = rc.Close() }()
	b, err := io.ReadAll(rc)
	require.NoError(t, err)
	require.Equal(t, "mp4-bytes", string(b))
	require.Equal(t, "video/mp4", mt)
	require.Empty(t, hdr.Get("Authorization"))
	require.Empty(t, hdr.Get("X-Custom"))
	require.Empty(t, hdr.Get("Cookie"))
	for k, v := range hdr {
		require.NotContains(t, strings.Join(v, ","), keyValue, k)
	}
}

func TestDownloadRejectsForeignHost(t *testing.T) {
	var hits atomic.Int32
	canary := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	a := New(config.Policy{}) // strict policy
	for _, raw := range []string{
		"",
		"http://storage.cdn-luma.com/v.mp4",         // not https
		"ftp://storage.cdn-luma.com/v.mp4",          // not https
		"file:///etc/passwd",                        // not https
		"https://user:pw@storage.cdn-luma.com/v",    // userinfo
		"https://127.0.0.1/v.mp4",                   // IP literal
		"https://[::1]/v.mp4",                       // IP literal
		"https://169.254.169.254/latest/meta-data/", // metadata IP
		"https://storage.cdn-luma.com:8443/v.mp4",   // port
		"https://storage.cdn-luma.com\\@evil/v.mp4", // backslash
		"https://storage.cdn-luma.com/v mp4",        // space
		"//storage.cdn-luma.com/v.mp4",              // no scheme
		canary.URL + "/v.mp4",                       // http IP literal (httptest)
		"https://" + strings.Repeat("a", 3000) + ".example/v.mp4",
	} {
		_, _, err := a.Download(context.Background(), target("https://api.lumalabs.ai", ""), key, tool.VideoStatus{DownloadURL: raw})
		ue := upstreamErr(t, err)
		require.Equal(t, chat.ClassServer, ue.Class, raw)
		require.NotContains(t, err.Error(), "cdn-luma", raw)
		require.NotContains(t, err.Error(), "127.0.0.1", raw)
	}
	require.Zero(t, hits.Load())
}

func TestDownloadDoesNotFollowRedirects(t *testing.T) {
	var canaryHits atomic.Int32
	var canaryAuth atomic.Value
	canary := serve(t, func(w http.ResponseWriter, r *http.Request) {
		canaryHits.Add(1)
		canaryAuth.Store(r.Header.Get("Authorization"))
		_, _ = w.Write([]byte("stolen"))
	})
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, canary.URL+"/x", http.StatusFound)
	})
	_, _, err := newTest().Download(context.Background(), target("http://unused.invalid", ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v.mp4"})
	ue := upstreamErr(t, err)
	require.Equal(t, http.StatusFound, ue.Status)
	require.Zero(t, canaryHits.Load())

	// The API client does not follow redirects either: the key stays put.
	api := serve(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, canary.URL+"/x", http.StatusTemporaryRedirect)
	})
	_, err = newTest().Submit(context.Background(), target(api.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	require.Error(t, err)
	_, err = newTest().Poll(context.Background(), target(api.URL, ""), key, genID)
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
		_, _, err := a.Download(context.Background(), target("", ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v"})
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
		rc, _, err := a.Download(context.Background(), target("", ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v"})
		require.NoError(t, err)
		defer func() { _ = rc.Close() }()
		_, err = io.ReadAll(rc)
		require.ErrorIs(t, err, tool.ErrTooLarge)
	})
	t.Run("exact size is fine", func(t *testing.T) {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = io.WriteString(w, body[:1024])
		})
		a := newTest()
		a.maxDownload = 1024
		rc, _, err := a.Download(context.Background(), target("", ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v"})
		require.NoError(t, err)
		defer func() { _ = rc.Close() }()
		b, err := io.ReadAll(rc)
		require.NoError(t, err)
		require.Len(t, b, 1024)
	})
}

func TestDownloadFailuresAreServerErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		ct     string
		class  chat.ErrClass
	}{
		{"expired url", 403, "text/xml", chat.ClassServer}, // a CDN refusal says nothing about the key
		{"not found", 404, "", chat.ClassServer},
		{"timeout", 504, "", chat.ClassTimeout},
		{"html with 200", 200, "text/html", chat.ClassServer},
	} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			if tc.ct != "" {
				w.Header().Set("Content-Type", tc.ct)
			}
			w.WriteHeader(tc.status)
			_, _ = io.WriteString(w, "body "+keyValue)
		})
		_, _, err := newTest().Download(context.Background(), target("", ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v"})
		ue := upstreamErr(t, err)
		require.Equal(t, tc.class, ue.Class, tc.name)
		require.NotContains(t, err.Error(), keyValue)
		require.NotContains(t, err.Error(), srv.URL)
	}
}

func TestErrorsNeverContainKeyOrPromptOrURL(t *testing.T) {
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		_, _ = io.WriteString(w, `{"detail":"bad `+keyValue+` prompt SECRET PROMPT at `+r.Host+`"}`)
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
	for _, sec := range []int{-1, 0, 1, 4, 5, 6, 7, 8, 9, 10, 60, 300} {
		_, err := a.Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: sec})
		require.NoError(t, err)
		require.Equal(t, fmt.Sprintf("%ds", a.EffectiveDuration(sec)), got["duration"], "sec=%d", sec)
	}
	require.Equal(t, 9, a.EffectiveDuration(300), "long requests clamp down to the maximum")
	require.Equal(t, 5, a.EffectiveDuration(1), "short requests clamp up to the minimum")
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
		{"429 credits", 429, `{"detail":"Insufficient credits"}`, chat.ClassRateLimited},
		{"429 plain", 429, `{"detail":"slow down"}`, chat.ClassRateLimited},
		{"401 stays auth", 401, ``, chat.ClassAuth},
		{"403 stays auth", 403, ``, chat.ClassAuth},
		{"404 stays bad_request", 404, ``, chat.ClassBadRequest},
	} {
		srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		})
		_, err := newTest().Poll(context.Background(), target(srv.URL, ""), key, genID)
		require.Equal(t, tc.class, upstreamErr(t, err).Class, tc.name)
	}
	// Submit keeps the real class: there the key really is out of credit.
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(402) })
	_, err := newTest().Submit(context.Background(), target(srv.URL, ""), key, tool.VideoRequest{Prompt: "p", DurationSec: 5})
	require.Equal(t, chat.ClassQuotaExhausted, upstreamErr(t, err).Class)
}

func TestPollDeadlineExceededIsNotClassified(t *testing.T) {
	var hits atomic.Int32
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) { hits.Add(1) })
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	_, err := newTest().Poll(ctx, target(srv.URL, ""), key, genID)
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

func TestDownloadExactSizeIsOK(t *testing.T) {
	body := strings.Repeat("z", 1024)
	srv := serve(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = io.WriteString(w, body)
	})
	a := newTest()
	a.maxDownload = 1024
	rc, _, err := a.Download(context.Background(), target("", ""), key, tool.VideoStatus{DownloadURL: srv.URL + "/v"})
	require.NoError(t, err)
	b, err := io.ReadAll(rc)
	_ = rc.Close()
	require.NoError(t, err)
	require.Len(t, b, 1024)
}
