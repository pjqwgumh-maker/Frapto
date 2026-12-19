// SPDX-License-Identifier: Apache-2.0
package jobs

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const keyValue = "value-of-K1"

// clock is a fake clock; its Sleep advances it instead of waiting.
type clock struct {
	mu     sync.Mutex
	now    time.Time
	sleeps []time.Duration
	gate   chan struct{} // when non-nil, Sleep blocks until a token arrives or ctx ends
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) Sleep(ctx context.Context, d time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if c.gate != nil {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-c.gate:
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sleeps = append(c.sleeps, d)
	c.now = c.now.Add(d)
	return nil
}

type env struct {
	m     *Manager
	st    *store.Store
	ms    *media.Store
	video tool.VideoAdapter
	fake  *toolfake.VideoAdapter
	clk   *clock
	logs  *syncBuf
	cfg   *config.Store
	reg   *tool.Registry
	rt    *router.Router
	led   *cost.Ledger
	opts  Options

	mu     sync.Mutex
	events []store.JobRecord
}

func (e *env) onUpdate(j store.JobRecord) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.events = append(e.events, j)
}

func (e *env) updates() []store.JobRecord {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]store.JobRecord(nil), e.events...)
}

type envOpt struct {
	scripts   map[string][]string // submit scripts by provider
	polls     map[string][]string // poll scripts by provider
	mut       func(*config.Config)
	video     func(*toolfake.VideoAdapter) tool.VideoAdapter
	gate      bool
	wrapStore func(*store.Store) JobStore
	keyOK     *atomic.Bool
	envFn     func(name string) string // when set, resolves env: key values
	dbPath    string                   // reuse a database (restart tests)
	mediaDir  string
}

func newEnv(t *testing.T, o envOpt) *env {
	t.Helper()
	dir := t.TempDir()
	if o.dbPath == "" {
		o.dbPath = filepath.Join(dir, "relay.db")
	}
	if o.mediaDir == "" {
		o.mediaDir = filepath.Join(dir, "media")
	}
	st, err := store.Open(o.dbPath)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	ms, err := media.Open(o.mediaDir)
	require.NoError(t, err)

	c := &config.Config{Defaults: config.Defaults{Chat: "main", Video: "vid"}}
	c.Providers = []config.Provider{{ID: "chat1", Type: "fake", Fake: &config.FakeSpec{}}}
	for _, id := range []string{"v1", "v2"} {
		c.Providers = append(c.Providers, config.Provider{ID: id, Type: "fake", Category: "video", Keys: []string{"env:K1"},
			Fake: &config.FakeSpec{Script: o.scripts[id], PollScript: o.polls[id]}})
	}
	c.Routes = []config.Route{
		{Name: "main", Targets: []config.Target{{Model: "chat1/m"}}},
		{Name: "vid", Category: "video", Targets: []config.Target{{Model: "v1/m"}, {Model: "v2/m"}}},
	}
	if o.mut != nil {
		o.mut(c)
	}
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
	cfg := config.NewStore(c)
	res := &secrets.Resolver{Env: func(name string) string {
		if o.keyOK != nil && !o.keyOK.Load() {
			return ""
		}
		if o.envFn != nil {
			return o.envFn(name)
		}
		return "value-of-" + name
	}}
	rt := router.New(cfg, builtin.NewRegistry(c.Policy), res, health.NewTracker(c.Policy, nil), slog.New(slog.DiscardHandler), health.NewBreaker(c.Policy, nil))
	fake := toolfake.NewVideo()
	var va tool.VideoAdapter = fake
	if o.video != nil {
		va = o.video(fake)
	}
	reg := tool.NewRegistry()
	reg.RegisterVideo("fake", va)
	led := cost.NewLedger(st, nil)
	rt.SetTools(reg, led)

	e := &env{st: st, ms: ms, video: va, fake: fake, clk: &clock{now: time.Now().UTC()}, logs: &syncBuf{}, cfg: cfg, reg: reg, rt: rt, led: led}
	if o.gate {
		e.clk.gate = make(chan struct{}, 1000)
	}
	var js JobStore = st
	if o.wrapStore != nil {
		js = o.wrapStore(st)
	}
	e.opts = Options{
		Router: rt, Store: js, Media: ms, Tools: reg, Secrets: res, Config: cfg,
		Now: e.clk.Now, Sleep: e.clk.Sleep, OnUpdate: e.onUpdate,
		Log: slog.New(slog.NewTextHandler(e.logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	e.m = e.newManager(t)
	return e
}

// newManager makes a manager that is closed at cleanup (before the store).
func (e *env) newManager(t *testing.T) *Manager {
	t.Helper()
	m := NewManager(e.opts)
	t.Cleanup(func() { _ = m.Close() })
	return m
}

func (e *env) waitState(t *testing.T, id string, states ...string) store.JobRecord {
	t.Helper()
	var got store.JobRecord
	require.Eventually(t, func() bool {
		j, ok, err := e.st.GetJob(context.Background(), id)
		if err != nil || !ok {
			return false
		}
		got = j
		for _, s := range states {
			if j.State == s {
				return true
			}
		}
		return false
	}, 5*time.Second, 5*time.Millisecond, "job %s never reached %v", id, states)
	return got
}

func submit(t *testing.T, e *env) SubmitResult {
	t.Helper()
	r, err := e.m.Submit(context.Background(), "", tool.VideoRequest{Prompt: "a secret prompt", DurationSec: 5, AspectRatio: "16:9"}, 0)
	require.NoError(t, err)
	return r
}

func readFile(t *testing.T, ms *media.Store, id string) string {
	t.Helper()
	f, mt, err := ms.Open(id)
	require.NoError(t, err)
	defer func() { _ = f.Close() }()
	require.Equal(t, "video/mp4", mt)
	b, err := io.ReadAll(f)
	require.NoError(t, err)
	return string(b)
}

func TestVideoLifecycle(t *testing.T) {
	e := newEnv(t, envOpt{polls: map[string][]string{"v1": {"queued", "running:0.5", "succeeded"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	require.Equal(t, "job_", r.Job.ID[:4])
	require.Equal(t, tool.StateQueued, r.Job.State)
	require.Equal(t, "v1/m", r.Job.Target)
	require.Equal(t, "K1", r.Job.KeyName)
	require.NotEmpty(t, r.Job.UpstreamID)
	require.Greater(t, r.Job.EstCostUSD, 0.0)

	j := e.waitState(t, r.Job.ID, tool.StateSucceeded)
	require.Equal(t, 1.0, j.Progress)
	require.NotNil(t, j.FinishedAt)
	require.Equal(t, "fake-mp4-body-16", readFile(t, e.ms, j.FileID))

	// waitState reads the database; OnUpdate for the final state fires after
	// the write, so wait for it instead of assuming it already has.
	require.Eventually(t, func() bool {
		us := e.updates()
		return len(us) > 0 && us[len(us)-1].State == tool.StateSucceeded
	}, 10*time.Second, 5*time.Millisecond, "the succeeded job.updated event arrives")
	var sawRunning bool
	var states []string
	for _, u := range e.updates() {
		states = append(states, u.State)
		sawRunning = sawRunning || (u.State == tool.StateRunning && u.Progress == 0.5)
	}
	require.True(t, sawRunning, "job.updated reports the running progress: %v", states)
	require.Equal(t, tool.StateSucceeded, states[len(states)-1])
	// Backoff: 5s, then doubling.
	e.clk.mu.Lock()
	sleeps := append([]time.Duration(nil), e.clk.sleeps...)
	e.clk.mu.Unlock()
	require.Equal(t, []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second}, sleeps)
	// The cost was committed at submit.
	spent, err := e.st.SpentToday(context.Background(), e.clk.Now(), "", "")
	require.NoError(t, err)
	require.InDelta(t, r.Job.EstCostUSD, spent, 1e-9)
}

func TestBackoffCapsAtSixtySeconds(t *testing.T) {
	e := newEnv(t, envOpt{polls: map[string][]string{"v1": {"running:0.1"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, ClassTimeout, j.ErrClass)
	e.clk.mu.Lock()
	defer e.clk.mu.Unlock()
	require.Equal(t, []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second, 40 * time.Second, 60 * time.Second}, e.clk.sleeps[:5])
	for _, d := range e.clk.sleeps {
		require.LessOrEqual(t, d, 60*time.Second)
	}
}

func TestPollTimeoutAfterVideoPollMax(t *testing.T) {
	e := newEnv(t, envOpt{
		polls: map[string][]string{"v1": {"running:0.2"}},
		mut:   func(c *config.Config) { c.Policy.VideoPollMax = config.Duration{Duration: 10 * time.Minute} },
	})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, ClassTimeout, j.ErrClass)
	require.Equal(t, 1, e.fake.Submits("v1")+e.fake.Submits("v2"), "a timeout never resubmits")
	require.GreaterOrEqual(t, e.clk.Now().Sub(r.Job.CreatedAt), 10*time.Minute)
	require.Less(t, e.clk.Now().Sub(r.Job.CreatedAt), 12*time.Minute)
}

func TestSubmitFallbackOnSubmitFailure(t *testing.T) {
	e := newEnv(t, envOpt{scripts: map[string][]string{"v1": {"500"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	require.Equal(t, "v2/m", r.Job.Target)
	require.Len(t, r.Attempts, 2)
	require.Equal(t, chat.ClassServer, r.Attempts[0].Class)
	require.Equal(t, "v1/m", r.Attempts[0].Target)
	require.Empty(t, r.Attempts[1].Class)
	require.Equal(t, 1, e.fake.Submits("v2"))
	e.waitState(t, r.Job.ID, tool.StateSucceeded)
}

func TestPollFailureDoesNotResubmit(t *testing.T) {
	e := newEnv(t, envOpt{polls: map[string][]string{"v1": {"running:0.3", "failed"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, "server", j.ErrClass)
	require.Equal(t, 1, e.fake.Submits("v1")+e.fake.Submits("v2"))
	require.Equal(t, 0, e.fake.Submits("v2"))
}

func TestTransientPollErrorKeepsPolling(t *testing.T) {
	e := newEnv(t, envOpt{polls: map[string][]string{"v1": {"500", "500", "succeeded"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateSucceeded)
	require.Equal(t, 3, e.fake.Polls("v1"))
	require.Equal(t, 1, e.fake.Submits("v1")+e.fake.Submits("v2"))
	require.NotEmpty(t, j.FileID)
}

func seedJob(t *testing.T, st *store.Store, j store.JobRecord) {
	t.Helper()
	if j.CreatedAt.IsZero() {
		j.CreatedAt = time.Now().UTC()
	}
	j.UpdatedAt = j.CreatedAt
	j.Kind = "video"
	require.NoError(t, st.PutJob(context.Background(), j))
}

func TestResumeRunningJobsOnStart(t *testing.T) {
	e := newEnv(t, envOpt{polls: map[string][]string{"v1": {"running:0.4", "succeeded"}}})
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", State: tool.StateRunning, Target: "v1/m", ProviderID: "v1", KeyName: "K1", UpstreamID: "fake-v1-1", Progress: 0.2})
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZY", State: tool.StateQueued, Target: "v1/m", ProviderID: "v1", KeyName: "K1", UpstreamID: "fake-v1-2"})
	require.NoError(t, e.m.Start(context.Background()))
	for _, id := range []string{"job_01HZZZZZZZZZZZZZZZZZZZZZZZ", "job_01HZZZZZZZZZZZZZZZZZZZZZZY"} {
		j := e.waitState(t, id, tool.StateSucceeded)
		require.NotEmpty(t, j.FileID)
	}
	require.Equal(t, 0, e.fake.Submits("v1")+e.fake.Submits("v2"), "resuming never resubmits")
}

func TestQueuedJobWithoutUpstreamIDFailsOnStart(t *testing.T) {
	e := newEnv(t, envOpt{})
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", State: tool.StateQueued})
	require.NoError(t, e.m.Start(context.Background()))
	j := e.waitState(t, "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", tool.StateFailed)
	require.Equal(t, ClassInterrupted, j.ErrClass)
	require.Equal(t, 0, e.fake.Submits("v1")+e.fake.Submits("v2"))
	require.Equal(t, 0, e.fake.Polls("v1"))
}

func TestResumeFailsJobWhoseProviderIsGone(t *testing.T) {
	e := newEnv(t, envOpt{})
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", State: tool.StateRunning, Target: "gone/m", ProviderID: "gone", KeyName: "K1", UpstreamID: "x"})
	require.NoError(t, e.m.Start(context.Background()))
	j := e.waitState(t, "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", tool.StateFailed)
	require.Equal(t, ClassProviderGone, j.ErrClass)
}

func TestCancelStopsPolling(t *testing.T) {
	e := newEnv(t, envOpt{gate: true, polls: map[string][]string{"v1": {"running:0.5"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	e.clk.gate <- struct{}{} // one poll
	require.Eventually(t, func() bool { return e.fake.Polls("v1") == 1 }, 5*time.Second, 5*time.Millisecond)

	j, err := e.m.Cancel(context.Background(), r.Job.ID)
	require.NoError(t, err)
	require.Equal(t, "canceled", j.State)
	require.NotNil(t, j.FinishedAt)

	for i := 0; i < 5; i++ {
		e.clk.gate <- struct{}{}
	}
	require.NoError(t, e.m.Close()) // waits for the poller
	got, _, err := e.m.Get(context.Background(), r.Job.ID)
	require.NoError(t, err)
	require.Equal(t, "canceled", got.State)
	require.LessOrEqual(t, e.fake.Polls("v1"), 2, "polling stopped")

	// Cancelling again, or a finished job, changes nothing.
	again, err := e.m.Cancel(context.Background(), r.Job.ID)
	require.NoError(t, err)
	require.Equal(t, "canceled", again.State)
	_, err = e.m.Cancel(context.Background(), "job_01HZZZZZZZZZZZZZZZZZZZZZZZ")
	require.ErrorIs(t, err, ErrNotFound)
}

func TestManagerCloseNoLeak(t *testing.T) {
	opt := goleak.IgnoreCurrent()
	e := newEnv(t, envOpt{gate: true, polls: map[string][]string{"v1": {"running:0.5"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r1, r2 := submit(t, e), submit(t, e)
	require.NoError(t, e.m.Close())
	_, err := e.m.Submit(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	require.ErrorIs(t, err, ErrClosed)
	require.NoError(t, e.m.Close(), "Close is idempotent")
	// Unfinished jobs stay for the next start.
	for _, id := range []string{r1.Job.ID, r2.Job.ID} {
		j, _, err := e.st.GetJob(context.Background(), id)
		require.NoError(t, err)
		require.NotContains(t, []string{tool.StateSucceeded, tool.StateFailed, "canceled"}, j.State)
	}
	goleak.VerifyNone(t, opt, goleak.IgnoreAnyFunction("database/sql.(*DB).connectionOpener"))
}

func TestStartContextCancelStopsManager(t *testing.T) {
	e := newEnv(t, envOpt{gate: true, polls: map[string][]string{"v1": {"running:0.5"}}})
	ctx, cancel := context.WithCancel(context.Background())
	require.NoError(t, e.m.Start(ctx))
	submit(t, e)
	cancel()
	require.NoError(t, e.m.Close()) // returns promptly; pollers already stopping
}

// leaky returns a signed download URL and an error that quotes it and the key.
type leaky struct {
	*toolfake.VideoAdapter
	failDownload bool
}

const signed = "https://cdn.example.invalid/v.mp4?sig=SECRET"

func (l leaky) Poll(ctx context.Context, t chat.Target, k secrets.Secret, id string) (tool.VideoStatus, error) {
	return tool.VideoStatus{State: tool.StateSucceeded, DownloadURL: signed}, nil
}

func (l leaky) Download(ctx context.Context, t chat.Target, k secrets.Secret, st tool.VideoStatus) (io.ReadCloser, string, error) {
	if l.failDownload {
		return nil, "", fmt.Errorf("GET %s failed with key %s", st.DownloadURL, k.Value)
	}
	return l.VideoAdapter.Download(ctx, t, k, st)
}

func (e *env) dump(t *testing.T) string {
	t.Helper()
	js, err := e.st.ListJobs(context.Background(), nil, 100)
	require.NoError(t, err)
	return fmt.Sprintf("%+v", js)
}

func TestJobRecordHasNoUpstreamURL(t *testing.T) {
	for _, fail := range []bool{false, true} {
		t.Run(fmt.Sprintf("failDownload=%v", fail), func(t *testing.T) {
			e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { return leaky{f, fail} }})
			require.NoError(t, e.m.Start(context.Background()))
			r := submit(t, e)
			j := e.waitState(t, r.Job.ID, tool.StateSucceeded, tool.StateFailed)
			if fail {
				require.Equal(t, tool.StateFailed, j.State)
				require.Equal(t, ClassDownloadFailed, j.ErrClass)
			} else {
				require.Equal(t, tool.StateSucceeded, j.State)
			}
			for _, s := range []string{e.dump(t), e.logs.String(), fmt.Sprintf("%+v", e.updates())} {
				require.NotContains(t, s, "SECRET")
				require.NotContains(t, s, "cdn.example.invalid")
				require.NotContains(t, s, keyValue)
				require.NotContains(t, s, "a secret prompt")
			}
		})
	}
}

// failing reports an upstream failure whose message quotes the key.
type failing struct{ *toolfake.VideoAdapter }

func (f failing) Poll(context.Context, chat.Target, secrets.Secret, string) (tool.VideoStatus, error) {
	return tool.VideoStatus{State: tool.StateFailed, Err: &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "bad key " + keyValue + " rejected"}}, nil
}

func TestFailedJobMessageIsScrubbed(t *testing.T) {
	e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { return failing{f} }})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, "bad_request", j.ErrClass)
	require.Equal(t, "bad key *** rejected", j.ErrMessage)
	require.NotContains(t, e.dump(t), keyValue)
}

// bigBody is endless.
type bigBody struct{ *toolfake.VideoAdapter }

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func (b bigBody) Download(context.Context, chat.Target, secrets.Secret, tool.VideoStatus) (io.ReadCloser, string, error) {
	return io.NopCloser(zeros{}), "video/mp4", nil
}

func TestOversizedDownloadFailsWithTooLarge(t *testing.T) {
	if testing.Short() {
		t.Skip("streams 512 MiB")
	}
	e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { return bigBody{f} }})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, ClassTooLarge, j.ErrClass)
	ents, _ := os.ReadDir(filepath.Join(e.ms.Dir()))
	require.Empty(t, ents, "nothing left behind")
}

func TestCostRefusedSubmitRecordsFailedJobAndReleases(t *testing.T) {
	e := newEnv(t, envOpt{mut: func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 0.0001 }})
	require.NoError(t, e.m.Start(context.Background()))
	_, err := e.m.Submit(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	var cr *router.CostRefusedError
	require.ErrorAs(t, err, &cr)
	js, err := e.st.ListJobs(context.Background(), nil, 10)
	require.NoError(t, err)
	require.Len(t, js, 1)
	require.Equal(t, tool.StateFailed, js[0].State)
	require.Equal(t, "cost_cap_exceeded", js[0].ErrClass)
	require.Equal(t, 0, e.fake.Submits("v1")+e.fake.Submits("v2"))
	spent, _ := e.st.SpentToday(context.Background(), time.Now(), "", "")
	require.Zero(t, spent)
}

func TestSweepRemovesOldJobsAndMedia(t *testing.T) {
	e := newEnv(t, envOpt{})
	oldFile, err := e.ms.Save(bytes.NewReader([]byte("old")), "video/mp4", 100)
	require.NoError(t, err)
	imgFile, err := e.ms.Save(bytes.NewReader([]byte("img")), "image/png", 100) // no job row
	require.NoError(t, err)
	keepFile, err := e.ms.Save(bytes.NewReader([]byte("new")), "video/mp4", 100)
	require.NoError(t, err)
	old := time.Now().Add(-8 * 24 * time.Hour)
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZA", State: tool.StateSucceeded, FileID: oldFile, CreatedAt: old})
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZB", State: tool.StateSucceeded, FileID: keepFile})
	require.NoError(t, os.Chtimes(filepath.Join(e.ms.Dir(), imgFile+".png"), old, old))

	require.NoError(t, e.m.Start(context.Background())) // sweeps at start
	require.Eventually(t, func() bool {
		_, ok, _ := e.st.GetJob(context.Background(), "job_01HZZZZZZZZZZZZZZZZZZZZZZA")
		_, _, e1 := e.ms.Open(oldFile)
		_, _, e2 := e.ms.Open(imgFile)
		return !ok && e1 != nil && e2 != nil
	}, 5*time.Second, 10*time.Millisecond)
	_, ok, _ := e.st.GetJob(context.Background(), "job_01HZZZZZZZZZZZZZZZZZZZZZZB")
	require.True(t, ok)
	f, _, err := e.ms.Open(keepFile)
	require.NoError(t, err)
	_ = f.Close()
}

// syncBuf is a bytes.Buffer safe for a logger and a test reading at once.
type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}
