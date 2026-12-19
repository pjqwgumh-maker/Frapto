// SPDX-License-Identifier: Apache-2.0

package bfl

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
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

const keyValue = "bfl-SECRETKEY-123"

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

func target(url, model string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "bfl1", Type: ProviderType, BaseURL: url}, Model: model}
}

func pixel(t *testing.T) []byte {
	b, err := os.ReadFile("testdata/pixel.png")
	require.NoError(t, err)
	return b
}

// newTest returns an adapter that talks to httptest servers on 127.0.0.1:
// plain http and IP literals are allowed, but only the 127.0.0.1 host is, so
// "localhost" stands in for a foreign host.
func newTest(poll time.Duration) *Adapter {
	a := New(config.Policy{})
	a.pollInterval = poll
	a.urls = urlPolicy{allowHTTP: true, allowIP: true, hostOK: func(h string) bool { return h == "127.0.0.1" }}
	return a
}

// fake is an in-memory BFL: API (submit and poll) on api, signed downloads on cdn.
type fake struct {
	t       *testing.T
	api     *httptest.Server
	cdn     *httptest.Server
	mu      sync.Mutex
	submits int
	polls   int
	inFly   int
	maxFly  int
	subHdr  http.Header
	subBody map[string]any
	subPath string
	pollHdr []http.Header
	pollURL []string
	cdnHdr  []http.Header
	// poll answers one request; n counts polls of the task from 1.
	poll func(w http.ResponseWriter, n int)
	// submit overrides the submit answer (default: ok with a polling_url on api).
	submit func(w http.ResponseWriter, n int)
	// download overrides the CDN answer (default: the PNG).
	download func(w http.ResponseWriter, r *http.Request)
}

func newFake(t *testing.T) *fake {
	f := &fake{t: t}
	f.cdn = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.cdnHdr = append(f.cdnHdr, r.Header.Clone())
		f.mu.Unlock()
		if f.download != nil {
			f.download(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pixel(t))
	}))
	f.api = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Method == http.MethodPost {
			f.submits++
			f.inFly++
			f.maxFly = max(f.maxFly, f.inFly)
			f.subHdr, f.subPath = r.Header.Clone(), r.URL.Path
			f.subBody = nil
			b, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(b, &f.subBody)
			n := f.submits
			if f.submit != nil {
				f.submit(w, n)
				return
			}
			_, _ = fmt.Fprintf(w, `{"id":"task-%d","polling_url":"%s/v1/get_result?id=task-%d"}`, n, f.api.URL, n)
			return
		}
		f.polls++
		f.pollHdr = append(f.pollHdr, r.Header.Clone())
		f.pollURL = append(f.pollURL, r.URL.String())
		if f.poll != nil {
			f.poll(w, f.polls)
			return
		}
		f.inFly--
		f.ready(w)
	}))
	t.Cleanup(func() { f.api.Close(); f.cdn.Close() })
	return f
}

func (f *fake) ready(w http.ResponseWriter) {
	_, _ = fmt.Fprintf(w, `{"id":"x","status":"Ready","result":{"sample":"%s/results/sample.png?sig=SIGNED"}}`, f.cdn.URL)
}

func (f *fake) status(w http.ResponseWriter, st string) {
	_, _ = fmt.Fprintf(w, `{"id":"x","status":%q}`, st)
}

func gen(a *Adapter, f *fake, req tool.ImageRequest) (*tool.ImageResponse, error) {
	return a.Generate(context.Background(), target(f.api.URL, ""), secrets.Secret{Value: keyValue}, req)
}

func TestRequestShape(t *testing.T) {
	f := newFake(t)
	_, err := newTest(time.Millisecond).Generate(context.Background(), target(f.api.URL+"/", "flux-pro-1.1"), secrets.Secret{Value: keyValue},
		tool.ImageRequest{Prompt: "a red fox", N: 1, Size: "1344x768"})
	require.NoError(t, err)
	require.Equal(t, "/v1/flux-pro-1.1", f.subPath)
	require.Equal(t, keyValue, f.subHdr.Get("x-key"))
	require.Empty(t, f.subHdr.Get("Authorization"))
	require.Equal(t, "application/json", f.subHdr.Get("Content-Type"))
	require.Equal(t, "a red fox", f.subBody["prompt"])
	require.EqualValues(t, 1344, f.subBody["width"])
	require.EqualValues(t, 768, f.subBody["height"])
	require.Equal(t, "png", f.subBody["output_format"])
	require.Len(t, f.pollHdr, 1)
	require.Equal(t, keyValue, f.pollHdr[0].Get("x-key"))
	require.NotContains(t, f.pollURL[0], keyValue, "the key never goes in a URL")
}

func TestRequestDefaultsModelAndOmitsSize(t *testing.T) {
	f := newFake(t)
	res, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Equal(t, "/v1/flux-pro-1.1", f.subPath)
	require.NotContains(t, f.subBody, "width")
	require.NotContains(t, f.subBody, "height")
	require.Empty(t, res.Adjusted)
}

func TestInvalidModelNeverReachesTheURL(t *testing.T) {
	f := newFake(t)
	for _, m := range []string{"../x", "a/b", "m?x=1", "a b"} {
		_, err := newTest(time.Millisecond).Generate(context.Background(), target(f.api.URL, m), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, m)
		require.Equal(t, chat.ClassBadRequest, ue.Class)
		require.True(t, ue.NotSent)
	}
	require.Zero(t, f.submits)
}

func TestResponseDecodes(t *testing.T) {
	f := newFake(t)
	res, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
	require.Equal(t, pixel(t), res.Images[0].Data)
	require.Equal(t, "image/png", res.Images[0].MIME)
}

func TestSizeRounding(t *testing.T) {
	cases := []struct {
		req           string
		w, h          int
		adjustedValue string
	}{
		{"1024x1024", 1024, 1024, ""},
		{"1344x768", 1344, 768, ""},
		{"1920x1080", 1344, 768, "1344x768"},
		{"1080x1920", 768, 1344, "768x1344"},
		{"2048x2048", 1024, 1024, "1024x1024"},
		{"300x300", 512, 512, "512x512"},
		{"1500x1000", 1440, 960, "1440x960"},
		{"1000x1500", 960, 1440, "960x1440"},
		{"1024x768", 1152, 864, "1152x864"},
	}
	for _, c := range cases {
		f := newFake(t)
		res, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p", Size: c.req})
		require.NoError(t, err, c)
		require.EqualValues(t, c.w, f.subBody["width"], c)
		require.EqualValues(t, c.h, f.subBody["height"], c)
		if c.adjustedValue == "" {
			require.NotContains(t, res.Adjusted, "size", c)
		} else {
			require.Equal(t, c.adjustedValue, res.Adjusted["size"], c)
		}
	}
}

func TestClassify(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{401, `{"detail":"Not authenticated"}`, chat.ClassAuth},
		{403, `{"detail":"Forbidden"}`, chat.ClassAuth},
		{402, `{"detail":"Insufficient credits"}`, chat.ClassQuotaExhausted},
		{429, `{"detail":"Too many active tasks"}`, chat.ClassRateLimited},
		{429, `{"detail":"Not enough credits"}`, chat.ClassQuotaExhausted},
		{422, `{"detail":[{"loc":["body","prompt"],"msg":"field required"}]}`, chat.ClassBadRequest},
		{400, `{"detail":"bad"}`, chat.ClassBadRequest},
		{500, `oops`, chat.ClassServer},
		{504, ``, chat.ClassTimeout},
	}
	for _, c := range cases {
		f := newFake(t)
		f.submit = func(w http.ResponseWriter, n int) {
			f.inFly--
			w.Header().Set("Retry-After", "4")
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		}
		_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "SECRET PROMPT"})
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, c)
		require.Equal(t, c.want, ue.Class, "%d %s", c.status, c.body)
		require.Equal(t, c.status, ue.Status)
		require.False(t, ue.NotSent)
		require.Equal(t, "4", ue.RetryAfter)
		for _, bad := range []string{keyValue, "SECRET PROMPT", "127.0.0.1"} {
			require.NotContains(t, err.Error(), bad)
		}
	}
}

func TestBFLPollsUntilReady(t *testing.T) {
	f := newFake(t)
	f.poll = func(w http.ResponseWriter, n int) {
		if n < 3 {
			f.status(w, "Pending")
			return
		}
		f.inFly--
		f.ready(w)
	}
	start := time.Now()
	res, err := gen(newTest(5*time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
	require.Equal(t, 3, f.polls)
	require.Equal(t, 1, f.submits)
	require.GreaterOrEqual(t, time.Since(start), 10*time.Millisecond, "polls are spaced by the interval")
	for _, h := range f.pollHdr {
		require.Equal(t, keyValue, h.Get("x-key"))
	}
}

func TestDefaultPollIntervalIsOneSecond(t *testing.T) {
	require.Equal(t, time.Second, New(config.Policy{}).pollInterval)
}

func TestBFLModeratedIsContentFilter(t *testing.T) {
	for _, st := range []string{"Content Moderated", "Request Moderated", "content moderated"} {
		f := newFake(t)
		f.poll = func(w http.ResponseWriter, n int) { f.inFly--; f.status(w, st) }
		res, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
		require.Nil(t, res, st)
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, st)
		require.Equal(t, chat.ClassContentFilter, ue.Class, st)
		require.Zero(t, ue.Status)
		require.Zero(t, len(f.cdnHdr), "nothing is downloaded")
	}
}

func TestBFLTerminalFailureStatuses(t *testing.T) {
	for _, st := range []string{"Error", "Failed", "error"} {
		f := newFake(t)
		f.poll = func(w http.ResponseWriter, n int) { f.inFly--; f.status(w, st) }
		_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, st)
		require.Equal(t, chat.ClassServer, ue.Class, st)
		require.Equal(t, 1, f.polls, "no further polling after a terminal status")
	}
}

func TestBFLTaskNotFoundIsTolerantThenFails(t *testing.T) {
	f := newFake(t)
	f.poll = func(w http.ResponseWriter, n int) {
		if n <= 2 {
			f.status(w, "Task not found")
			return
		}
		f.inFly--
		f.ready(w)
	}
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err, "a task that is not visible yet is retried")

	f = newFake(t)
	f.poll = func(w http.ResponseWriter, n int) { f.status(w, "Task not found") }
	_, err = gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Equal(t, maxTransientPolls+1, f.polls)
}

func TestBFLUnknownStatusKeepsPollingUntilCtxEnds(t *testing.T) {
	f := newFake(t)
	// The fake ends the context after a number of polls, so the test does not
	// depend on wall-clock timing; the timeout is only a backstop.
	const stopAfter = 6
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	f.poll = func(w http.ResponseWriter, n int) {
		if n == stopAfter {
			cancel()
		}
		f.status(w, "SomethingNew")
	}
	_, err := newTest(time.Millisecond).Generate(ctx, target(f.api.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.ErrorIs(t, err, context.Canceled)
	var ue *chat.UpstreamError
	require.False(t, errors.As(err, &ue), "ending the context is not a provider failure")
	f.mu.Lock() // the handler that cancelled may still be finishing
	defer f.mu.Unlock()
	require.GreaterOrEqual(t, f.polls, stopAfter, "an unknown status never ends the task by itself")
	require.Zero(t, len(f.cdnHdr))
}

func TestBFLCtxCancelDuringPollingIsCtxError(t *testing.T) {
	f := newFake(t)
	ctx, cancel := context.WithCancel(context.Background())
	f.poll = func(w http.ResponseWriter, n int) {
		if n == 2 {
			cancel()
		}
		f.status(w, "Pending")
	}
	_, err := newTest(2*time.Millisecond).Generate(ctx, target(f.api.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.ErrorIs(t, err, context.Canceled)
	var ue *chat.UpstreamError
	require.False(t, errors.As(err, &ue))
}

func TestBFLTransientPollErrorsAreRetried(t *testing.T) {
	f := newFake(t)
	f.poll = func(w http.ResponseWriter, n int) {
		if n <= maxTransientPolls {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		f.inFly--
		f.ready(w)
	}
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)

	f = newFake(t)
	f.poll = func(w http.ResponseWriter, n int) { w.WriteHeader(http.StatusBadGateway) }
	_, err = gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.False(t, ue.NotSent, "the task was already submitted")
	require.Equal(t, maxTransientPolls+1, f.polls)
}

func TestBFLPollAuthErrorStopsAtOnce(t *testing.T) {
	f := newFake(t)
	f.poll = func(w http.ResponseWriter, n int) { w.WriteHeader(http.StatusUnauthorized) }
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassAuth, ue.Class)
	require.Equal(t, 1, f.polls)
}

func TestBFLReadyWithoutSampleIsInvalid(t *testing.T) {
	for _, body := range []string{`{"status":"Ready"}`, `{"status":"Ready","result":null}`, `{"status":"Ready","result":{"sample":7}}`, `{"status":"Ready","result":"x"}`} {
		f := newFake(t)
		f.poll = func(w http.ResponseWriter, n int) { f.inFly--; _, _ = w.Write([]byte(body)) }
		_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, body)
		require.Equal(t, chat.ClassServer, ue.Class, body)
	}
}

func TestBFLWrongTopLevelTypesAreInvalid(t *testing.T) {
	f := newFake(t)
	f.submit = func(w http.ResponseWriter, n int) { f.inFly--; _, _ = w.Write([]byte(`[]`)) }
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)

	f = newFake(t)
	f.submit = func(w http.ResponseWriter, n int) { f.inFly--; _, _ = w.Write([]byte(`{"foo":1}`)) }
	_, err = gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)

	f = newFake(t)
	f.poll = func(w http.ResponseWriter, n int) { f.inFly--; _, _ = w.Write([]byte(`[1,2]`)) }
	_, err = gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
}

func TestBFLWithoutPollingURLUsesTheBaseURLAndTaskID(t *testing.T) {
	f := newFake(t)
	f.submit = func(w http.ResponseWriter, n int) { _, _ = w.Write([]byte(`{"id":"task 7&x"}`)) }
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	u, perr := url.Parse(f.pollURL[0])
	require.NoError(t, perr)
	require.Equal(t, "/v1/get_result", u.Path)
	require.Equal(t, "task 7&x", u.Query().Get("id"))
	require.Equal(t, keyValue, f.pollHdr[0].Get("x-key"))
}

func TestBFLRejectsForeignPollingHost(t *testing.T) {
	for _, polling := range []string{"https://evil.example.com/v1/get_result?id=1", "http://evil.example.com/x"} {
		// Production policy: the key must go nowhere but *.bfl.ai.
		f := newFake(t)
		f.submit = func(w http.ResponseWriter, n int) {
			f.inFly--
			_, _ = fmt.Fprintf(w, `{"id":"1","polling_url":%q}`, polling)
		}
		a := New(config.Policy{})
		a.pollInterval = time.Millisecond
		res, err := a.Generate(context.Background(), target(f.api.URL, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
		require.Nil(t, res)
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, polling)
		require.Equal(t, chat.ClassServer, ue.Class)
		require.False(t, ue.NotSent, "the task was submitted")
		require.Zero(t, f.polls)
		for _, bad := range []string{"evil.example.com", keyValue, polling} {
			require.NotContains(t, err.Error(), bad)
		}
	}

	// A host that differs by name only: localhost is not 127.0.0.1.
	f := newFake(t)
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(f.api.URL, "http://"))
	f.submit = func(w http.ResponseWriter, n int) {
		f.inFly--
		_, _ = fmt.Fprintf(w, `{"id":"1","polling_url":"http://localhost:%s/v1/get_result?id=1"}`, port)
	}
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.Error(t, err)
	require.Zero(t, f.polls, "the key header never reached the foreign host")
}

func TestBFLRejectsForeignDownloadHost(t *testing.T) {
	f := newFake(t)
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(f.cdn.URL, "http://"))
	f.poll = func(w http.ResponseWriter, n int) {
		f.inFly--
		_, _ = fmt.Fprintf(w, `{"status":"Ready","result":{"sample":"http://localhost:%s/results/sample.png?sig=SIGNED"}}`, port)
	}
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
	require.Empty(t, f.cdnHdr, "no request went to the foreign host")
	for _, bad := range []string{"localhost", "SIGNED", keyValue} {
		require.NotContains(t, err.Error(), bad)
	}
}

func TestBFLKeyIsNeverSentToTheDownloadHost(t *testing.T) {
	f := newFake(t)
	tg := target(f.api.URL, "")
	tg.Provider.Headers = map[string]string{"X-Custom-Secret": "hdr-secret"}
	res, err := newTest(time.Millisecond).Generate(context.Background(), tg, secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	require.NoError(t, err)
	require.Len(t, res.Images, 1)
	require.Len(t, f.cdnHdr, 1)
	h := f.cdnHdr[0]
	require.Empty(t, h.Get("x-key"))
	require.Empty(t, h.Get("Authorization"))
	require.Empty(t, h.Get("X-Custom-Secret"), "no provider header goes to the signed URL host")
	for k, v := range h {
		require.NotContains(t, strings.Join(v, ","), keyValue, k)
	}
	require.Equal(t, keyValue, f.subHdr.Get("x-key"))
}

func TestBFLDownloadSizeCap(t *testing.T) {
	big := make([]byte, tool.MaxImageBytes+1)
	copy(big, pixel(t))
	for _, chunked := range []bool{false, true} {
		f := newFake(t)
		f.download = func(w http.ResponseWriter, r *http.Request) {
			if chunked {
				w.(http.Flusher).Flush()
			}
			_, _ = w.Write(big)
		}
		res, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
		require.Nil(t, res)
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue)
		require.Equal(t, chat.ClassServer, ue.Class)
		require.Equal(t, tool.ErrTooLarge.Error(), ue.Message)
	}
}

func TestBFLDownloadFailureIsNotAnAuthFailure(t *testing.T) {
	f := newFake(t)
	f.download = func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusForbidden) }
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class, "an expired signed URL must not park the key")
	require.NotContains(t, err.Error(), "SIGNED")
	require.NotContains(t, err.Error(), "127.0.0.1")
}

func TestBFLDownloadNotAnImageIsInvalid(t *testing.T) {
	f := newFake(t)
	f.download = func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("<html>nope</html>")) }
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
}

func TestBFLRedirectsAreNotFollowed(t *testing.T) {
	// Redirect on the poll endpoint.
	var hits atomic.Int32
	var seenKey atomic.Value
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		seenKey.Store(r.Header.Get("x-key"))
	}))
	defer other.Close()
	f := newFake(t)
	f.poll = func(w http.ResponseWriter, n int) {
		w.Header().Set("Location", other.URL+"/steal")
		w.WriteHeader(http.StatusFound)
	}
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.Error(t, err)
	require.Zero(t, hits.Load())
	require.Nil(t, seenKey.Load())
	require.NotContains(t, err.Error(), other.URL)

	// Redirect on the download.
	f = newFake(t)
	f.download = func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/steal", http.StatusFound)
	}
	_, err = gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.Error(t, err)
	require.Zero(t, hits.Load())

	// Redirect on the submit.
	f = newFake(t)
	f.submit = func(w http.ResponseWriter, n int) {
		f.inFly--
		w.Header().Set("Location", other.URL+"/steal")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}
	_, err = gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	require.Error(t, err)
	require.Zero(t, hits.Load())
}

func TestErrorTextHasNoKeyPromptOrURL(t *testing.T) {
	f := newFake(t)
	f.submit = func(w http.ResponseWriter, n int) {
		f.inFly--
		w.WriteHeader(422)
		_, _ = w.Write([]byte(`{"detail":"bad ` + keyValue + ` SECRET PROMPT at http://` + r(f) + `"}`))
	}
	_, err := gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "SECRET PROMPT"})
	require.Error(t, err)
	for _, bad := range []string{keyValue, "SECRET PROMPT", "127.0.0.1", "http"} {
		require.NotContains(t, err.Error(), bad)
	}
}

func r(f *fake) string { return strings.TrimPrefix(f.api.URL, "http://") }

func TestNotSentOnDialFailureAtSubmit(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := l.Addr().String()
	require.NoError(t, l.Close())
	_, err = newTest(time.Millisecond).Generate(context.Background(), target("http://"+addr, ""), secrets.Secret{Value: keyValue}, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.True(t, ue.NotSent)
	require.NotContains(t, err.Error(), addr)
}

func TestDialFailureAfterSubmitIsNotMarkedNotSent(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	dead := l.Addr().String()
	require.NoError(t, l.Close())
	f := newFake(t)
	f.submit = func(w http.ResponseWriter, n int) {
		f.inFly--
		_, _ = fmt.Fprintf(w, `{"id":"1","polling_url":"http://%s/v1/get_result?id=1"}`, dead)
	}
	_, err = gen(newTest(time.Millisecond), f, tool.ImageRequest{Prompt: "p"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.False(t, ue.NotSent, "the submit was accepted: the provider has the task")
}

func TestNSequencingAndPartialFailure(t *testing.T) {
	f := newFake(t)
	f.poll = func(w http.ResponseWriter, n int) { f.inFly--; f.ready(w) }
	a := newTest(time.Millisecond)
	res, err := gen(a, f, tool.ImageRequest{Prompt: "p", N: 3})
	require.NoError(t, err)
	require.Len(t, res.Images, 3)
	require.Equal(t, 3, f.submits)
	require.Equal(t, 1, f.maxFly, "calls are strictly sequential")

	var logBuf bytes.Buffer
	a.log = slog.New(slog.NewTextHandler(&logBuf, nil))
	f = newFake(t)
	f.poll = func(w http.ResponseWriter, n int) {
		f.inFly--
		if n == 3 {
			f.status(w, "Error")
			return
		}
		f.ready(w)
	}
	res, err = gen(a, f, tool.ImageRequest{Prompt: "SECRET PROMPT", N: 3})
	require.Nil(t, res)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, 3, f.submits)
	require.Contains(t, logBuf.String(), "level=WARN")
	require.Contains(t, logBuf.String(), "completed=2")
	require.Contains(t, logBuf.String(), "requested=3")
	for _, bad := range []string{"SECRET PROMPT", keyValue, "127.0.0.1", "SIGNED"} {
		require.NotContains(t, logBuf.String(), bad)
	}
}

func TestURLPolicyCheck(t *testing.T) {
	p := New(config.Policy{}).urls
	good := []string{
		"https://bfl.ai/x", "https://api.bfl.ai/v1/get_result?id=1", "https://api.eu1.bfl.ai/v1/get_result?id=1",
		"https://delivery-us1.bfl.ai/results/a.png?sig=x", "https://API.BFL.AI/x", "https://api.bfl.ai./x", "https://api.bfl.ai:443/x",
	}
	for _, u := range good {
		require.NoError(t, p.check(u), u)
	}
	bad := []string{
		"", "http://api.bfl.ai/x", "ftp://api.bfl.ai/x", "//api.bfl.ai/x", "/v1/get_result", "api.bfl.ai/x",
		"https://evil.com/x", "https://bfl.ai.evil.com/x", "https://evilbfl.ai/x", "https://notbfl.ai/x", "https://bfl.ai.com/x",
		"https://api.bfl.ai@evil.com/x", "https://user:pw@api.bfl.ai/x", "https://user@api.bfl.ai/x",
		"https://evil.com\\@api.bfl.ai/x", "https://evil.com#@api.bfl.ai/x", "https://api.bfl.ai:8443/x",
		"https://127.0.0.1/x", "https://[::1]/x", "https://[::ffff:127.0.0.1]/x", "https://2130706433/x", "https://0x7f.1/x",
		"https://api.bfl.ai/x\n", "https://api.bfl.ai/ x", "https:///x", "https://", "javascript:alert(1)",
		"https://xn--bfl-ai-9ya.evil/x", "https://api.bfl.ai%2eevil.com/x", "https://" + strings.Repeat("a", 3000) + ".bfl.ai/x",
	}
	for _, u := range bad {
		err := p.check(u)
		require.Error(t, err, u)
		require.NotContains(t, err.Error(), "evil", u)
	}
}
