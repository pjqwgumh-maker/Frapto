// SPDX-License-Identifier: Apache-2.0

// Package jobs runs asynchronous video jobs: submit through the router (with
// fallback at submit time only), poll the chosen target until it finishes,
// download and store the result. Job state lives in SQLite so that polling
// resumes after a restart. A job is never resubmitted (spec §5.9).
package jobs

import (
	"context"
	"crypto/rand"
	"errors"
	"log/slog"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/oklog/ulid/v2"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// Retention is how long finished jobs and generated media are kept (spec §4.7).
const Retention = 7 * 24 * time.Hour

// Poll backoff (spec §5.9): first 5 s, doubling, at most 60 s apart.
const (
	pollFirst = 5 * time.Second
	pollMax   = 60 * time.Second
	// defaultPollMax is the whole-job limit when the policy sets none.
	defaultPollMax = 30 * time.Minute
	// pollCallTimeout bounds one Poll call; downloadTimeout one Download+save.
	pollCallTimeout = 60 * time.Second
	downloadTimeout = 10 * time.Minute
	// writeTimeout bounds a job state write. State changes use a context
	// detached from any request (a lost transition would lose track of money
	// already spent upstream).
	writeTimeout  = 10 * time.Second
	sweepInterval = time.Hour
)

// Error classes the manager itself writes to jobs.err_class (the others are
// chat.ErrClass values from the adapter).
const (
	ClassInterrupted     = "interrupted"
	ClassProviderGone    = "provider_gone"
	ClassKeyUnavailable  = "key_unavailable"
	ClassInternal        = "internal"
	ClassTimeout         = "timeout"
	ClassDownloadFailed  = "download_failed"
	ClassTooLarge        = "too_large"
	ClassStoreFailed     = "media_error"
	ClassSubmitFailed    = "submit_failed"
	ClassClientCanceled  = "client_canceled"
	messageInterrupted   = "the relay restarted before the job was submitted upstream"
	messageTimeout       = "the job did not finish within the polling limit"
	messageDownload      = "the finished video could not be downloaded"
	messageTooLarge      = "the finished video is too large"
	messageStore         = "the finished video could not be stored"
	messageProviderGone  = "the provider is no longer configured"
	messageKeyGone       = "the key is no longer available"
	messageSubmitFailed  = "the job could not be submitted"
	messageUpstreamError = "the provider reported an error"
	messageInternal      = "the job failed because of an internal error"
)

// ErrClosed is returned by Submit after Close.
var ErrClosed = errors.New("job manager is closed")

// ErrStore wraps a failure to persist job state.
var ErrStore = errors.New("job state could not be stored")

// JobStore is the part of *store.Store the manager uses.
type JobStore interface {
	PutJob(ctx context.Context, j store.JobRecord) error
	GetJob(ctx context.Context, id string) (store.JobRecord, bool, error)
	ListJobs(ctx context.Context, states []string, limit int) ([]store.JobRecord, error)
	ListUnfinishedJobs(ctx context.Context, afterID string, limit int) ([]store.JobRecord, error)
	PruneJobs(ctx context.Context, keep time.Duration) ([]string, error)
}

// Options configures a Manager.
type Options struct {
	Router  *router.Router
	Store   JobStore
	Media   *media.Store
	Tools   *tool.Registry
	Secrets *secrets.Resolver
	// Config supplies providers when polling resumes after a restart.
	Config *config.Store
	// Policy returns the current policy (video_poll_max). Defaults to Config's.
	Policy func() config.Policy
	// Now and Sleep default to the wall clock; tests inject fakes. Sleep must
	// return ctx.Err() as soon as ctx is done.
	Now   func() time.Time
	Sleep func(ctx context.Context, d time.Duration) error
	Log   *slog.Logger
	// OnUpdate is called after every stored state change, outside any lock.
	OnUpdate func(store.JobRecord)
	// RetrySleep waits between attempts to write a final job state (default
	// time.Sleep). Tests inject a fake.
	RetrySleep func(time.Duration)
	// Retention overrides Retention (tests).
	Retention time.Duration
}

// active is a job being polled by this process.
type active struct {
	cancel   context.CancelFunc
	canceled bool // set under Manager.mu by Cancel
}

// Manager owns the poller goroutines of every in-flight job.
type Manager struct {
	o      Options
	ctx    context.Context
	cancel context.CancelFunc

	mu        sync.Mutex // guards closed, active and the state writes of polled jobs
	closed    bool
	started   bool
	active    map[string]*active
	wg        sync.WaitGroup
	stopAfter func() bool
}

// NewManager returns a Manager. Call Start to resume jobs and begin the
// retention sweep, and Close to stop every goroutine.
func NewManager(o Options) *Manager {
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Sleep == nil {
		o.Sleep = sleepCtx
	}
	if o.RetrySleep == nil {
		o.RetrySleep = time.Sleep
	}
	if o.Log == nil {
		o.Log = slog.Default()
	}
	if o.Retention <= 0 {
		o.Retention = Retention
	}
	if o.Policy == nil {
		cfg := o.Config
		o.Policy = func() config.Policy {
			if cfg == nil {
				return config.Policy{}
			}
			return cfg.Current().Policy
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{o: o, ctx: ctx, cancel: cancel, active: map[string]*active{}}
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Start resumes unfinished jobs and starts the hourly retention sweep. A
// queued job with no upstream ID may or may not have been submitted, so it
// becomes failed (class "interrupted"); every other unfinished job resumes
// polling its own target without resubmitting. ctx ends the manager like Close.
func (m *Manager) Start(ctx context.Context) error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return ErrClosed
	}
	if m.started { // a second call does nothing
		m.mu.Unlock()
		return nil
	}
	m.started = true
	m.stopAfter = context.AfterFunc(ctx, m.cancel)
	m.wg.Add(1) // the sweep goroutine below
	m.mu.Unlock()

	if err := m.resume(ctx); err != nil {
		m.wg.Done()
		return err
	}
	go func() {
		defer m.wg.Done()
		defer m.recoverSweep()
		m.sweep()
		for sleepCtx(m.ctx, sweepInterval) == nil {
			m.sweep()
		}
	}()
	return nil
}

// resumePage is how many unfinished jobs Start reads at a time.
const resumePage = 500

// resume restarts the polling of every unfinished job, page by page.
func (m *Manager) resume(ctx context.Context) error {
	after := ""
	for {
		page, err := m.o.Store.ListUnfinishedJobs(ctx, after, resumePage)
		if err != nil {
			return err
		}
		if len(page) == 0 {
			return nil
		}
		for _, j := range page {
			after = j.ID
			switch {
			case j.UpstreamID == "":
				m.finish(j, failure(ClassInterrupted, messageInterrupted))
			case m.pollTarget(j).why == reasonProviderGone:
				m.finish(j, failure(ClassProviderGone, messageProviderGone))
			default:
				// A key that cannot be resolved right now does not fail the
				// job: the poller retries the lookup until the polling limit.
				m.startPoller(j)
			}
		}
	}
}

func failure(class, msg string) store.JobRecord {
	return store.JobRecord{State: tool.StateFailed, ErrClass: class, ErrMessage: msg}
}

// recoverSweep keeps a panic in the retention sweep from killing the relay.
func (m *Manager) recoverSweep() {
	if recover() != nil {
		m.o.Log.Error("job retention sweep panicked")
	}
}

// sweep deletes jobs older than the retention period with their result files,
// then every media file older than that (generated images have no job row).
func (m *Manager) sweep() {
	ctx, cancel := context.WithTimeout(m.ctx, writeTimeout)
	defer cancel()
	ids, err := m.o.Store.PruneJobs(ctx, m.o.Retention)
	if err != nil {
		m.o.Log.Warn("job retention sweep failed", "err", err)
	}
	if m.o.Media == nil {
		return
	}
	for _, id := range ids {
		if err := m.o.Media.Remove(id); err != nil {
			m.o.Log.Warn("removing an expired result file failed", "err", err)
		}
	}
	if _, err := m.o.Media.PruneOlderThan(time.Now().Add(-m.o.Retention)); err != nil {
		m.o.Log.Warn("media retention sweep failed", "err", err)
	}
}

// Close stops every poller and waits for them. Unfinished jobs stay in the
// database and resume at the next Start.
func (m *Manager) Close() error {
	m.mu.Lock()
	m.closed = true
	stop := m.stopAfter
	m.mu.Unlock()
	if stop != nil {
		stop()
	}
	m.cancel()
	m.wg.Wait()
	return nil
}

// SubmitResult is what an accepted submission returns.
type SubmitResult struct {
	Job      store.JobRecord
	Route    string
	Attempts []router.Attempt // submit attempts in order, the accepted one last
}

func newJobID() string {
	return "job_" + ulid.MustNew(ulid.Timestamp(time.Now()), rand.Reader).String()
}

// detached returns a context for a state write that does not depend on the
// request that caused it.
func detached() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), writeTimeout)
}

// write stores j synchronously (without notifying: callers holding m.mu must
// not call OnUpdate under it).
func (m *Manager) write(j store.JobRecord) (store.JobRecord, error) {
	ctx, cancel := detached()
	defer cancel()
	j.UpdatedAt = m.o.Now().UTC()
	if err := m.o.Store.PutJob(ctx, j); err != nil {
		m.o.Log.Error("job state write failed", "job", j.ID, "state", j.State)
		return j, errors.Join(ErrStore, err)
	}
	return j, nil
}

// put writes j and then reports it to OnUpdate. Do not call it with m.mu held.
func (m *Manager) put(j store.JobRecord) error {
	j, err := m.write(j)
	if err == nil {
		m.notify(j)
	}
	return err
}

func (m *Manager) notify(j store.JobRecord) {
	if m.o.OnUpdate != nil {
		m.o.OnUpdate(j)
	}
}

// Submit records a queued job, submits it through the router (fallback across
// targets applies here only) and starts polling. Failures return the router's
// error unchanged (the job is recorded as failed and no job id is returned).
func (m *Manager) Submit(ctx context.Context, spec string, req tool.VideoRequest, reqCap float64) (SubmitResult, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return SubmitResult{}, ErrClosed
	}
	m.wg.Add(1) // Close waits for a submission in flight
	m.mu.Unlock()
	defer m.wg.Done()
	now := m.o.Now().UTC()
	j := store.JobRecord{ID: newJobID(), Kind: "video", State: tool.StateQueued, CreatedAt: now, UpdatedAt: now}
	if err := m.put(j); err != nil {
		return SubmitResult{}, err
	}
	res, err := m.o.Router.SubmitVideo(ctx, spec, req, reqCap)
	if err != nil {
		fin := m.o.Now().UTC()
		j.State, j.ErrClass, j.ErrMessage, j.FinishedAt = tool.StateFailed, submitClass(err), messageSubmitFailed, &fin
		_ = m.put(j)
		return SubmitResult{}, err
	}
	defer res.Reservation.Release()
	// The upstream accepted the job: the cost is incurred whatever happens next.
	est := res.Reservation.Held()
	if err := res.Reservation.Commit(est); err != nil {
		m.o.Log.Warn("video cost could not be recorded", "job", j.ID, "err", err)
	}
	j.Route, j.Target, j.ProviderID, j.KeyName, j.UpstreamID, j.EstCostUSD = res.Route, res.Target, res.Key.ProviderID, res.Key.KeyName, res.Value, est
	if err := m.put(j); err != nil {
		return SubmitResult{}, err
	}
	out := SubmitResult{Job: j, Route: res.Route, Attempts: res.Attempts}
	if m.pollTarget(j).why == reasonProviderGone {
		// The config changed under the request. The job is paid for but can no
		// longer be polled.
		m.finish(j, failure(ClassProviderGone, messageProviderGone))
		return out, nil
	}
	// If the manager is closing, the job stays queued with its upstream id and
	// resumes at the next start.
	m.startPoller(j)
	return out, nil
}

// submitClass is the err_class of a job whose submission failed.
func submitClass(err error) string {
	var af *router.AllFailedError
	var cr *router.CostRefusedError
	switch {
	case errors.As(err, &cr):
		return string(cr.Reason)
	case errors.As(err, &af) && af.Last != nil:
		return string(af.Last.Class)
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return ClassClientCanceled
	}
	return ClassSubmitFailed
}

// Get returns the job with the given id.
func (m *Manager) Get(ctx context.Context, id string) (store.JobRecord, bool, error) {
	return m.o.Store.GetJob(ctx, id)
}

// List returns jobs in any of states (all if empty), newest first, at most
// limit (see store.ListJobs).
func (m *Manager) List(ctx context.Context, states []string, limit int) ([]store.JobRecord, error) {
	return m.o.Store.ListJobs(ctx, states, limit)
}

// Cancel stops this relay's polling and marks the job canceled. The upstream
// job is not cancelled (no provider cancel API is called). Cancelling a
// finished job returns it unchanged.
func (m *Manager) Cancel(ctx context.Context, id string) (store.JobRecord, error) {
	j, ok, err := m.o.Store.GetJob(ctx, id)
	if err != nil {
		return store.JobRecord{}, err
	}
	if !ok {
		return store.JobRecord{}, ErrNotFound
	}
	m.mu.Lock()
	// Re-read under the lock: a poller may have finished the job meanwhile.
	if j, ok, err = m.o.Store.GetJob(ctx, id); err != nil || !ok {
		m.mu.Unlock()
		if err == nil {
			err = ErrNotFound
		}
		return store.JobRecord{}, err
	}
	if terminal(j.State) {
		m.mu.Unlock()
		return j, nil
	}
	if a := m.active[id]; a != nil {
		a.canceled = true
		a.cancel()
	}
	fin := m.o.Now().UTC()
	j.State, j.FinishedAt, j.ErrClass, j.ErrMessage = "canceled", &fin, "", ""
	j, err = m.write(j)
	m.mu.Unlock()
	if err != nil {
		return store.JobRecord{}, err
	}
	m.notify(j)
	return j, nil
}

// ErrNotFound is returned by Cancel for an unknown job.
var ErrNotFound = errors.New("job not found")

func terminal(state string) bool {
	return state == tool.StateSucceeded || state == tool.StateFailed || state == "canceled"
}

const (
	reasonProviderGone = "provider"
	reasonKeyGone      = "key"
)

type pollSetup struct {
	ct  chat.Target
	key secrets.Secret
	why string // "", reasonProviderGone or reasonKeyGone
}

// pollTarget rebuilds the chat.Target and key a job polls with from the
// current config; secret values are resolved again and never stored.
func (m *Manager) pollTarget(j store.JobRecord) pollSetup {
	if m.o.Config == nil {
		return pollSetup{why: reasonProviderGone}
	}
	p, ok := m.o.Config.Current().Provider(j.ProviderID)
	if !ok {
		return pollSetup{why: reasonProviderGone}
	}
	prov, err := chat.ResolveHeaders(m.o.Secrets, p)
	if err != nil {
		m.o.Log.Warn("cannot resolve header secret", "job", j.ID)
		return pollSetup{why: reasonKeyGone}
	}
	_, model, _ := strings.Cut(j.Target, "/")
	out := pollSetup{ct: chat.Target{Provider: prov, Model: model}}
	if j.KeyName == "" {
		return out
	}
	for _, ref := range p.Keys {
		pr, err := secrets.ParseRef(ref)
		if err != nil || pr.Name != j.KeyName {
			continue
		}
		if m.o.Secrets == nil {
			break
		}
		key, err := m.o.Secrets.Resolve(pr)
		if err != nil {
			m.o.Log.Warn("cannot resolve key", "job", j.ID, "key", j.KeyName)
			return pollSetup{why: reasonKeyGone}
		}
		out.key = key
		return out
	}
	return pollSetup{why: reasonKeyGone}
}

// startPoller launches the poller of j. It reports false when the manager is
// closed (nothing was started). The goroutine always cleans up after itself
// and turns a panic into a failed job instead of killing the relay.
func (m *Manager) startPoller(j store.JobRecord) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return false
	}
	ctx, cancel := context.WithCancel(m.ctx)
	a := &active{cancel: cancel}
	m.active[j.ID] = a
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer func() { // after the panic handler below has run
			m.mu.Lock()
			delete(m.active, j.ID)
			m.mu.Unlock()
		}()
		defer cancel()
		defer func() {
			if recover() != nil { // never log the panic value: it may hold request data
				m.o.Log.Error("job poller panicked", "job", j.ID)
				m.finish(j, failure(ClassInternal, messageInternal))
			}
		}()
		m.poll(ctx, j)
	}()
	return true
}

// outcome is what finish did.
type outcome int

const (
	written     outcome = iota // the final state is stored
	skipped                    // the job was canceled or is already final: nothing written
	writeFailed                // the store kept failing; the row is left for the next Start
)

const (
	finishAttempts   = 3
	finishRetryDelay = 200 * time.Millisecond
)

var urlRe = regexp.MustCompile(`https?://\S+`)

// storedMessage prepares an upstream or adapter message for the jobs table and
// for clients: the key value is scrubbed and truncated (tool.Scrub), then any
// URL (which may be signed) is replaced by "[url]".
func storedMessage(msg string, key secrets.Secret) string {
	return urlRe.ReplaceAllString(tool.Scrub(msg, key), "[url]")
}

// finish writes a final state for j unless the job was canceled (or already
// finished) meanwhile. A failing write is retried a few times with a detached
// context; if it keeps failing the row is left as it is (the next Start
// resumes it) and only the job id is logged.
func (m *Manager) finish(j store.JobRecord, to store.JobRecord) outcome {
	for attempt := 1; ; attempt++ {
		res, rec := m.tryFinish(j, to)
		if res != writeFailed {
			if res == written {
				m.notify(rec)
			}
			return res
		}
		if attempt >= finishAttempts {
			m.o.Log.Error("final job state could not be stored; the job resumes at the next start", "job", j.ID)
			return writeFailed
		}
		m.o.RetrySleep(finishRetryDelay)
	}
}

func (m *Manager) tryFinish(j store.JobRecord, to store.JobRecord) (outcome, store.JobRecord) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if a := m.active[j.ID]; a != nil && a.canceled {
		return skipped, j
	}
	ctx, cancel := detached()
	cur, ok, err := m.o.Store.GetJob(ctx, j.ID)
	cancel()
	if err == nil && ok && terminal(cur.State) {
		return skipped, j
	}
	fin := m.o.Now().UTC()
	j.State, j.FileID, j.ErrClass, j.FinishedAt = to.State, to.FileID, to.ErrClass, &fin
	j.ErrMessage = urlRe.ReplaceAllString(to.ErrMessage, "[url]")
	if to.State == tool.StateSucceeded {
		j.Progress = 1
	}
	w, err := m.write(j)
	if err != nil {
		return writeFailed, j
	}
	return written, w
}
