// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/jobs"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

type videoEnv struct {
	*env
	st   *store.Store
	rec  *store.Recorder
	mgr  *jobs.Manager
	logs *bytes.Buffer

	mu     sync.Mutex
	events []store.JobRecord
}

// newVideoEnv serves video providers v1,v2 (route "vid") with a job manager
// whose sleeps are instant. Everything is closed at cleanup, manager first.
func newVideoEnv(t *testing.T, scripts, polls map[string][]string, mut func(*config.Config), wrap ...func(tool.VideoAdapter) tool.VideoAdapter) *videoEnv {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "relay.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	rec := store.NewRecorder(st, slog.New(slog.DiscardHandler))
	t.Cleanup(func() { _ = rec.Close() })
	ms, err := media.Open(filepath.Join(dir, "media"))
	require.NoError(t, err)
	ve := &videoEnv{st: st, rec: rec, logs: &bytes.Buffer{}}
	ve.env = newEnvRec(t, nil, func(c *config.Config) {
		for _, id := range []string{"v1", "v2"} {
			c.Providers = append(c.Providers, config.Provider{ID: id, Type: "fake", Category: "video", Keys: []string{"env:K1"},
				Fake: &config.FakeSpec{Script: scripts[id], PollScript: polls[id]}})
		}
		c.Routes = append(c.Routes, config.Route{Name: "vid", Category: "video", Targets: []config.Target{{Model: "v1/m"}, {Model: "v2/m"}}})
		c.Defaults.Video = "vid"
		if mut != nil {
			mut(c)
		}
	}, rec, func(o *Options) {
		o.Log = slog.New(slog.NewTextHandler(ve.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
		o.Media = ms
		reg := builtin.NewToolRegistry(o.Store.Current().Policy)
		for _, w := range wrap {
			a, _ := reg.Video("fake")
			reg.RegisterVideo("fake", w(a))
		}
		o.Router.SetTools(reg, cost.NewLedger(st, nil))
		ve.mgr = jobs.NewManager(jobs.Options{
			Router: o.Router, Store: st, Media: ms, Tools: reg, Config: o.Store,
			Secrets: &secrets.Resolver{Env: func(string) string { return "v" }},
			Sleep:   func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
			OnUpdate: func(j store.JobRecord) {
				ve.mu.Lock()
				defer ve.mu.Unlock()
				ve.events = append(ve.events, j)
			},
			Log: slog.New(slog.NewTextHandler(ve.logs, nil)),
		})
		o.Jobs = ve.mgr
	})
	t.Cleanup(func() { _ = ve.mgr.Close() }) // before the recorder and the store
	require.NoError(t, ve.mgr.Start(context.Background()))
	return ve
}

func (ve *videoEnv) post(t *testing.T, body string) (int, map[string]any) {
	t.Helper()
	resp := ve.do(t, "POST", "/frapto/v1/videos", strings.NewReader(body), nil)
	var out map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&out))
	return resp.StatusCode, out
}

func (ve *videoEnv) getJob(t *testing.T, id string) (int, map[string]any, string) {
	t.Helper()
	resp := ve.do(t, "GET", "/frapto/v1/jobs/"+id, nil, nil)
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out, string(raw)
}

func (ve *videoEnv) waitJob(t *testing.T, id, state string) map[string]any {
	t.Helper()
	var got map[string]any
	require.Eventually(t, func() bool {
		code, j, _ := ve.getJob(t, id)
		got = j
		return code == 200 && j["state"] == state
	}, 5*time.Second, 5*time.Millisecond)
	return got
}

func TestVideosEndpoint202AndJobGet(t *testing.T) {
	ve := newVideoEnv(t, nil, map[string][]string{"v1": {"running:0.5", "succeeded"}}, nil)
	code, out := ve.post(t, `{"prompt":"a secret prompt","duration_sec":4}`)
	require.Equal(t, 202, code, "%v", out)
	id := out["job_id"].(string)
	require.Regexp(t, `^job_[0-9A-HJKMNP-TV-Z]{26}$`, id)
	require.Contains(t, []any{"queued", "running"}, out["state"])
	fr := out["frapto"].(map[string]any)
	require.Equal(t, "v1/m", fr["target"])
	require.EqualValues(t, 1, fr["attempts"])
	require.Greater(t, fr["est_cost_usd"], 0.0)

	j := ve.waitJob(t, id, "succeeded")
	require.Equal(t, "video", j["kind"])
	res := j["result"].(map[string]any)
	require.Equal(t, "video/mp4", res["mime"])
	require.Regexp(t, `^/frapto/v1/files/file_[0-9A-HJKMNP-TV-Z]{26}$`, res["url"])
	require.Nil(t, j["error"])

	f := ve.do(t, "GET", res["url"].(string), nil, nil)
	body, _ := io.ReadAll(f.Body)
	require.Equal(t, 200, f.StatusCode)
	require.Equal(t, "fake-mp4-body-16", string(body))

	_, _, raw := ve.getJob(t, id)
	for _, bad := range []string{"upstream", "example.invalid", "a secret prompt", "fake-v1"} {
		require.NotContains(t, raw, bad)
		require.NotContains(t, ve.logs.String(), bad)
	}
	// The request was recorded as a tool request.
	require.NoError(t, ve.rec.Close())
	recs, err := ve.st.ListRequests(context.Background(), store.RequestFilter{})
	require.NoError(t, err)
	require.Len(t, recs, 1)
	require.Greater(t, recs[0].CostUSD, 0.0)
	require.Equal(t, 202, recs[0].Status)
	require.Equal(t, "v1/m", recs[0].Target)
}

func TestVideosValidation(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	for name, body := range map[string]string{
		"no prompt":      `{}`,
		"bad json":       `{`,
		"zero seconds":   `{"prompt":"p","duration_sec":0}`,
		"huge seconds":   `{"prompt":"p","duration_sec":99999}`,
		"bad aspect":     `{"prompt":"p","aspect_ratio":"wide"}`,
		"bad cap":        `{"prompt":"p","max_cost_usd":-1}`,
		"model != route": `{"prompt":"p","model":"v1/m","route":"vid"}`,
	} {
		code, _ := ve.post(t, body)
		require.Equal(t, 400, code, name)
	}
	js, err := ve.st.ListJobs(context.Background(), nil, 10)
	require.NoError(t, err)
	require.Empty(t, js, "invalid requests create no job")
}

func TestVideosCostCap402NoJob(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 0.0001 })
	code, out := ve.post(t, `{"prompt":"p"}`)
	require.Equal(t, 402, code)
	require.Equal(t, "cost_cap_exceeded", out["error"].(map[string]any)["type"])
	require.NotContains(t, out, "job_id")
	js, err := ve.st.ListJobs(context.Background(), []string{"queued", "running"}, 10)
	require.NoError(t, err)
	require.Empty(t, js, "no job is left in flight")
}

func TestVideosFallbackOnSubmit(t *testing.T) {
	ve := newVideoEnv(t, map[string][]string{"v1": {"500"}}, nil, nil)
	code, out := ve.post(t, `{"prompt":"p"}`)
	require.Equal(t, 202, code)
	fr := out["frapto"].(map[string]any)
	require.Equal(t, "v2/m", fr["target"])
	require.EqualValues(t, 2, fr["attempts"])
}

func TestVideosFallbackShowsAttemptsAndHeader(t *testing.T) {
	ve := newVideoEnv(t, map[string][]string{"v1": {"500"}}, nil, nil)
	resp := ve.do(t, "POST", "/frapto/v1/videos", strings.NewReader(`{"prompt":"p"}`), nil)
	require.Equal(t, 202, resp.StatusCode)
	require.Equal(t, "v2/m", resp.Header.Get("X-Frapto-Target"))
	require.Equal(t, "2", resp.Header.Get("X-Frapto-Attempts"))
	require.Equal(t, "v1:server", resp.Header.Get("X-Frapto-Fallback-Reason"))
	require.NoError(t, ve.rec.Close())
	got, err := ve.st.ListRequests(context.Background(), store.RequestFilter{})
	require.NoError(t, err)
	var found bool
	for _, r := range got {
		if r.Route == "vid" {
			found = true
			require.Len(t, r.Attempts, 2)
			require.Equal(t, "v1/m", r.Attempts[0].Target)
			require.Equal(t, "server", r.Attempts[0].Class)
			require.Equal(t, "v2/m", r.Attempts[1].Target)
			require.Empty(t, r.Attempts[1].Class)
		}
	}
	require.True(t, found, "the submit was recorded with its attempts: %+v", got)
}

func TestVideosUnknownRouteAndCategory(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	code, _ := ve.post(t, `{"prompt":"p","model":"nope/x"}`)
	require.Equal(t, 404, code)
	code, _ = ve.post(t, `{"prompt":"p","route":"fast"}`)
	require.Equal(t, 400, code, "a chat route is not a video route")
}

func TestJobNotFound404(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	for _, id := range []string{"job_01HZZZZZZZZZZZZZZZZZZZZZZZ", "bogus", "job_../../etc/passwd"} {
		code, _, _ := ve.getJob(t, id)
		require.Equal(t, 404, code, id)
	}
	resp := ve.do(t, "POST", "/frapto/v1/jobs/job_01HZZZZZZZZZZZZZZZZZZZZZZZ:cancel", nil, nil)
	require.Equal(t, 404, resp.StatusCode)
}

func TestJobsRequireToken(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	for _, p := range [][2]string{{"POST", "/frapto/v1/videos"}, {"GET", "/frapto/v1/jobs/job_01HZZZZZZZZZZZZZZZZZZZZZZZ"}, {"POST", "/frapto/v1/jobs/job_01HZZZZZZZZZZZZZZZZZZZZZZZ:cancel"}} {
		resp := ve.do(t, p[0], p[1], strings.NewReader(`{}`), map[string]string{"Authorization": "Bearer wrong"})
		require.Equal(t, 401, resp.StatusCode, p[1])
	}
}

func TestJobCancelEndpoint(t *testing.T) {
	ve := newVideoEnv(t, nil, map[string][]string{"v1": {"running:0.5"}}, nil)
	// A sleep that never returns keeps the job in flight.
	code, out := ve.post(t, `{"prompt":"p"}`)
	require.Equal(t, 202, code)
	id := out["job_id"].(string)
	resp := ve.do(t, "POST", "/frapto/v1/jobs/"+id+":cancel", nil, nil)
	require.Equal(t, 200, resp.StatusCode)
	var j map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&j))
	require.Contains(t, []any{"canceled", "failed", "succeeded"}, j["state"])
}

func TestJobUpdatedEvent(t *testing.T) {
	ve := newVideoEnv(t, nil, map[string][]string{"v1": {"running:0.5", "succeeded"}}, nil)
	_, out := ve.post(t, `{"prompt":"p"}`)
	id := out["job_id"].(string)
	ve.waitJob(t, id, "succeeded")
	ve.mu.Lock()
	defer ve.mu.Unlock()
	require.NotEmpty(t, ve.events)
	require.Equal(t, "succeeded", ve.events[len(ve.events)-1].State)
}

func TestVideosAfterManagerCloseReturns503(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	require.NoError(t, ve.mgr.Close())
	code, out := ve.post(t, `{"prompt":"p"}`)
	require.Equal(t, 503, code)
	require.Equal(t, "shutting_down", out["error"].(map[string]any)["type"])
}

// urlFail fails every poll with a message that carries a signed URL.
type urlFail struct{ tool.VideoAdapter }

func (urlFail) Poll(context.Context, chat.Target, secrets.Secret, string) (tool.VideoStatus, error) {
	return tool.VideoStatus{}, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "cannot fetch https://x.example/f?sig=SECRET now"}
}

func TestJobErrorHasNoURLOverTheAPI(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil, func(a tool.VideoAdapter) tool.VideoAdapter { return urlFail{a} })
	_, out := ve.post(t, `{"prompt":"p"}`)
	id := out["job_id"].(string)
	j := ve.waitJob(t, id, "failed")
	require.Equal(t, "cannot fetch [url] now", j["error"].(map[string]any)["message"])
	_, _, raw := ve.getJob(t, id)
	row, _, err := ve.st.GetJob(context.Background(), id)
	require.NoError(t, err)
	for _, s := range []string{raw, row.ErrMessage, ve.logs.String()} {
		require.NotContains(t, s, "SECRET")
		require.NotContains(t, s, "x.example")
	}
}
