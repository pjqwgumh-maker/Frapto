// SPDX-License-Identifier: Apache-2.0
package jobs

import (
	"context"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// panicky panics in Poll with a value that must never be logged or stored.
type panicky struct{ *toolfake.VideoAdapter }

func (panicky) Poll(context.Context, chat.Target, secrets.Secret, string) (tool.VideoStatus, error) {
	panic("BOOM-PANIC-VALUE")
}

func TestPollerPanicFailsJobAndCleansUp(t *testing.T) {
	e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { return panicky{f} }})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, ClassInternal, j.ErrClass)
	require.Equal(t, messageInternal, j.ErrMessage)
	require.NotContains(t, e.logs.String(), "BOOM-PANIC-VALUE")
	require.Contains(t, e.logs.String(), r.Job.ID)
	require.Eventually(t, func() bool {
		e.m.mu.Lock()
		defer e.m.mu.Unlock()
		return len(e.m.active) == 0
	}, 5*time.Second, 5*time.Millisecond)
	require.NoError(t, e.m.Close()) // the WaitGroup was released; goleak runs in TestMain
	states := e.updates()
	require.Equal(t, tool.StateFailed, states[len(states)-1].State, "OnUpdate saw the failure")
}

// panicStore panics in PruneJobs, i.e. inside the sweep goroutine.
type panicStore struct{ *store.Store }

func (panicStore) PruneJobs(context.Context, time.Duration) ([]string, error) {
	panic("SWEEP-PANIC-VALUE")
}

func TestSweepPanicIsContained(t *testing.T) {
	e := newEnv(t, envOpt{wrapStore: func(s *store.Store) JobStore { return panicStore{s} }})
	require.NoError(t, e.m.Start(context.Background()))
	require.Eventually(t, func() bool { return strings.Contains(e.logs.String(), "sweep panicked") }, 5*time.Second, 5*time.Millisecond)
	require.NotContains(t, e.logs.String(), "SWEEP-PANIC-VALUE")
	require.NoError(t, e.m.Close())
}

// flakyStore fails PutJob of terminal states while failures > 0 (or always,
// when failures < 0).
type flakyStore struct {
	*store.Store
	mu       sync.Mutex
	failures int
	attempts int
}

func (f *flakyStore) PutJob(ctx context.Context, j store.JobRecord) error {
	if j.State == tool.StateSucceeded || j.State == tool.StateFailed {
		f.mu.Lock()
		f.attempts++
		fail := f.failures != 0
		if f.failures > 0 {
			f.failures--
		}
		f.mu.Unlock()
		if fail {
			return fmt.Errorf("disk full")
		}
	}
	return f.Store.PutJob(ctx, j)
}

func TestFinishRetriesTransientWriteFailure(t *testing.T) {
	var fs *flakyStore
	e := newEnv(t, envOpt{wrapStore: func(s *store.Store) JobStore { fs = &flakyStore{Store: s, failures: 2}; return fs }})
	var slept atomic.Int32
	e.opts.RetrySleep = func(time.Duration) { slept.Add(1) }
	e.m = e.newManager(t)
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateSucceeded)
	require.NotEmpty(t, j.FileID)
	require.EqualValues(t, 2, slept.Load())
	f, _, err := e.ms.Open(j.FileID)
	require.NoError(t, err)
	_ = f.Close()
}

func TestFinishWriteFailureKeepsFileAndLeavesRowForNextStart(t *testing.T) {
	var fs *flakyStore
	e := newEnv(t, envOpt{wrapStore: func(s *store.Store) JobStore { fs = &flakyStore{Store: s, failures: -1}; return fs }})
	e.opts.RetrySleep = func(time.Duration) {}
	e.m = e.newManager(t)
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	require.Eventually(t, func() bool { fs.mu.Lock(); defer fs.mu.Unlock(); return fs.attempts >= finishAttempts }, 5*time.Second, 5*time.Millisecond)
	require.NoError(t, e.m.Close())
	j, _, err := e.st.GetJob(context.Background(), r.Job.ID)
	require.NoError(t, err)
	require.NotContains(t, []string{tool.StateSucceeded, tool.StateFailed}, j.State, "row left for the next start")
	ents, err := os.ReadDir(e.ms.Dir())
	require.NoError(t, err)
	require.Len(t, ents, 1, "the downloaded file is not removed on a write failure")
	require.Contains(t, e.logs.String(), r.Job.ID)
	require.NotContains(t, e.logs.String(), "disk full")
}

// slowDownload blocks Download until released.
type slowDownload struct {
	*toolfake.VideoAdapter
	entered chan struct{}
	release chan struct{}
}

func (s slowDownload) Download(ctx context.Context, t chat.Target, k secrets.Secret, st tool.VideoStatus) (io.ReadCloser, string, error) {
	s.entered <- struct{}{}
	<-s.release
	return s.VideoAdapter.Download(ctx, t, k, st)
}

func TestFileRemovedWhenJobCanceledDuringDownload(t *testing.T) {
	sd := slowDownload{entered: make(chan struct{}, 1), release: make(chan struct{})}
	e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { sd.VideoAdapter = f; return sd }})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	<-sd.entered
	j, err := e.m.Cancel(context.Background(), r.Job.ID)
	require.NoError(t, err)
	require.Equal(t, "canceled", j.State)
	close(sd.release)
	require.NoError(t, e.m.Close())
	ents, _ := os.ReadDir(e.ms.Dir())
	require.Empty(t, ents, "a canceled job leaves no file")
	got, _, _ := e.st.GetJob(context.Background(), r.Job.ID)
	require.Equal(t, "canceled", got.State)
}

// urlErr fails Poll with a message that carries a signed URL.
type urlErr struct {
	*toolfake.VideoAdapter
	viaStatus bool
}

const urlMsg = "fetch https://x.example/f?sig=SECRET failed, key " + keyValue

func (u urlErr) Poll(context.Context, chat.Target, secrets.Secret, string) (tool.VideoStatus, error) {
	e := &chat.UpstreamError{Class: chat.ClassBadRequest, Message: urlMsg}
	if u.viaStatus {
		return tool.VideoStatus{State: tool.StateFailed, Err: e}, nil
	}
	return tool.VideoStatus{}, e
}

func TestStoredMessagesNeverContainURLs(t *testing.T) {
	for _, via := range []bool{false, true} {
		t.Run(fmt.Sprintf("viaStatus=%v", via), func(t *testing.T) {
			e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { return urlErr{f, via} }})
			require.NoError(t, e.m.Start(context.Background()))
			r := submit(t, e)
			j := e.waitState(t, r.Job.ID, tool.StateFailed)
			require.Equal(t, "fetch [url] failed, key ***", j.ErrMessage)
			for _, s := range []string{e.dump(t), e.logs.String(), fmt.Sprintf("%+v", e.updates())} {
				require.NotContains(t, s, "SECRET")
				require.NotContains(t, s, "x.example")
				require.NotContains(t, s, keyValue)
			}
		})
	}
}

func TestStoredMessageRedaction(t *testing.T) {
	require.Equal(t, "a [url] b [url]", storedMessage("a http://h/x?s=1 b https://h2/y", secrets.Secret{}))
	require.Equal(t, "no url", storedMessage("no url", secrets.Secret{}))
}

// blockingSubmit holds Submit until released.
type blockingSubmit struct {
	*toolfake.VideoAdapter
	entered chan struct{}
	release chan struct{}
}

func (b blockingSubmit) Submit(ctx context.Context, t chat.Target, k secrets.Secret, r tool.VideoRequest) (string, error) {
	b.entered <- struct{}{}
	<-b.release
	return b.VideoAdapter.Submit(ctx, t, k, r)
}

func TestCloseDrainsSubmitInFlight(t *testing.T) {
	bs := blockingSubmit{entered: make(chan struct{}, 1), release: make(chan struct{})}
	e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { bs.VideoAdapter = f; return bs }})
	require.NoError(t, e.m.Start(context.Background()))
	type res struct {
		r   SubmitResult
		err error
	}
	got := make(chan res, 1)
	go func() {
		r, err := e.m.Submit(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
		got <- res{r, err}
	}()
	<-bs.entered
	closed := make(chan struct{})
	go func() { _ = e.m.Close(); close(closed) }()
	select {
	case <-closed:
		t.Fatal("Close returned while a Submit was in flight")
	case <-time.After(100 * time.Millisecond):
	}
	close(bs.release)
	r := <-got
	require.NoError(t, r.err)
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("Close did not return after the Submit finished")
	}
	// The accepted job is stored with its upstream id and resumes at the next start.
	j, ok, err := e.st.GetJob(context.Background(), r.r.Job.ID)
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, tool.StateQueued, j.State)
	require.NotEmpty(t, j.UpstreamID)
}

func TestKeyBrieflyUnavailableDoesNotFailPaidJob(t *testing.T) {
	var keyOK atomic.Bool
	keyOK.Store(true)
	e := newEnv(t, envOpt{gate: true, keyOK: &keyOK, polls: map[string][]string{"v1": {"succeeded"}}})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	keyOK.Store(false)
	e.clk.gate <- struct{}{}
	e.clk.gate <- struct{}{}
	require.Eventually(t, func() bool { e.clk.mu.Lock(); defer e.clk.mu.Unlock(); return len(e.clk.sleeps) >= 2 }, 5*time.Second, 5*time.Millisecond)
	require.Zero(t, e.fake.Polls("v1"), "no poll without a key")
	j, _, _ := e.st.GetJob(context.Background(), r.Job.ID)
	require.NotEqual(t, tool.StateFailed, j.State)
	keyOK.Store(true)
	e.clk.gate <- struct{}{}
	e.waitState(t, r.Job.ID, tool.StateSucceeded)
}

func TestKeyMissingAtPollingLimitFailsWithKeyUnavailable(t *testing.T) {
	var keyOK atomic.Bool
	keyOK.Store(true)
	e := newEnv(t, envOpt{keyOK: &keyOK, mut: func(c *config.Config) { c.Policy.VideoPollMax = config.Duration{Duration: time.Minute} }})
	require.NoError(t, e.m.Start(context.Background()))
	keyOK.Store(false)
	r, err := e.m.Submit(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	// With the key gone the router cannot even submit.
	require.Error(t, err)
	require.Empty(t, r.Job.ID)

	keyOK.Store(true)
	e2 := newEnv(t, envOpt{keyOK: &keyOK, mut: func(c *config.Config) { c.Policy.VideoPollMax = config.Duration{Duration: time.Minute} }})
	seedJob(t, e2.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", State: tool.StateRunning, Target: "v1/m", ProviderID: "v1", KeyName: "K1", UpstreamID: "up", CreatedAt: e2.clk.Now()})
	keyOK.Store(false)
	require.NoError(t, e2.m.Start(context.Background()))
	j := e2.waitState(t, "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", tool.StateFailed)
	require.Equal(t, ClassKeyUnavailable, j.ErrClass)
	require.Equal(t, messageKeyGone, j.ErrMessage)
	require.Zero(t, e2.fake.Polls("v1"))
}

func TestStartIsIdempotent(t *testing.T) {
	e := newEnv(t, envOpt{polls: map[string][]string{"v1": {"running:0.4", "succeeded"}}})
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", State: tool.StateRunning, Target: "v1/m", ProviderID: "v1", KeyName: "K1", UpstreamID: "up"})
	require.NoError(t, e.m.Start(context.Background()))
	require.NoError(t, e.m.Start(context.Background()))
	e.waitState(t, "job_01HZZZZZZZZZZZZZZZZZZZZZZZ", tool.StateSucceeded)
	require.Equal(t, 2, e.fake.Polls("v1"), "one poller, not two")
}

func TestStartPagesPastTheFirstPage(t *testing.T) {
	e := newEnv(t, envOpt{})
	n := resumePage*2 + 50
	for i := 0; i < n; i++ {
		seedJob(t, e.st, store.JobRecord{ID: fmt.Sprintf("job_%026d", i), State: tool.StateRunning, Target: "gone/m", ProviderID: "gone", UpstreamID: "up"})
	}
	require.NoError(t, e.m.Start(context.Background()))
	left, err := e.st.ListUnfinishedJobs(context.Background(), "", 10)
	require.NoError(t, err)
	require.Empty(t, left, "every unfinished job was handled, not just the first page")
}

func TestJobFinishingAtTheLimitIsNotFailed(t *testing.T) {
	e := newEnv(t, envOpt{
		polls: map[string][]string{"v1": {"succeeded"}},
		mut:   func(c *config.Config) { c.Policy.VideoPollMax = config.Duration{Duration: pollFirst} },
	})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	// The first poll happens exactly at the limit and finds the video ready.
	j := e.waitState(t, r.Job.ID, tool.StateSucceeded, tool.StateFailed)
	require.Equal(t, tool.StateSucceeded, j.State)
}

func TestRunningJobOlderThanRetentionSurvivesSweep(t *testing.T) {
	e := newEnv(t, envOpt{gate: true, polls: map[string][]string{"v1": {"running:0.5"}}})
	old := time.Now().UTC().Add(-30 * 24 * time.Hour)
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZR", State: tool.StateRunning, Target: "v1/m", ProviderID: "v1", KeyName: "K1", UpstreamID: "up", CreatedAt: old})
	seedJob(t, e.st, store.JobRecord{ID: "job_01HZZZZZZZZZZZZZZZZZZZZZZF", State: tool.StateFailed, CreatedAt: old})
	require.NoError(t, e.m.Start(context.Background()))
	require.Eventually(t, func() bool {
		_, ok, _ := e.st.GetJob(context.Background(), "job_01HZZZZZZZZZZZZZZZZZZZZZZF")
		return !ok
	}, 5*time.Second, 10*time.Millisecond)
	j, ok, _ := e.st.GetJob(context.Background(), "job_01HZZZZZZZZZZZZZZZZZZZZZZR")
	require.True(t, ok)
	require.Equal(t, tool.StateRunning, j.State)
}
