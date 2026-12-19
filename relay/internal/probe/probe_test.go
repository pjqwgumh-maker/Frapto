// SPDX-License-Identifier: Apache-2.0

package probe

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// lister is a chat adapter whose ListModels is a function.
type lister struct {
	calls atomic.Int32
	fn    func(ctx context.Context, p *config.Provider, key secrets.Secret) ([]string, error)
}

func (l *lister) Chat(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (*ir.ChatResponse, error) {
	return nil, errors.New("not used")
}

func (l *lister) ChatStream(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (ir.ChunkStream, error) {
	return nil, errors.New("not used")
}

func (l *lister) ListModels(ctx context.Context, p *config.Provider, key secrets.Secret) ([]string, error) {
	l.calls.Add(1)
	return l.fn(ctx, p, key)
}

func newProber(t *testing.T, typ string, l *lister, env map[string]string) *Prober {
	t.Helper()
	reg := chat.NewRegistry()
	reg.Register(typ, l)
	res := &secrets.Resolver{Env: func(k string) string { return env[k] }}
	return NewProber(reg, res)
}

func chatProv(id string, keys ...string) *config.Provider {
	return &config.Provider{ID: id, Type: "x-chat", Keys: keys}
}

func models(n int) func(context.Context, *config.Provider, secrets.Secret) ([]string, error) {
	return func(context.Context, *config.Provider, secrets.Secret) ([]string, error) {
		out := make([]string, n)
		for i := range out {
			out[i] = "m" + strconv.Itoa(i)
		}
		return out, nil
	}
}

func TestProbeChatProviderListsModels(t *testing.T) {
	l := &lister{fn: models(3)}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "secret-value-1"})
	r, err := p.Provider(context.Background(), chatProv("a", "env:K1"))
	require.NoError(t, err)
	require.True(t, r.OK)
	require.Equal(t, KindListModels, r.Kind)
	require.Equal(t, 3, r.Models)
	require.Empty(t, r.Class)
	require.Equal(t, []KeyResult{{Ref: "env:K1", Name: "K1", OK: true}}, r.Keys)
	require.EqualValues(t, 1, l.calls.Load())
}

func TestProbeTestsEveryKey(t *testing.T) {
	var seen []string
	var mu sync.Mutex
	l := &lister{fn: func(_ context.Context, _ *config.Provider, key secrets.Secret) ([]string, error) {
		mu.Lock()
		seen = append(seen, key.Value)
		mu.Unlock()
		if key.Value == "v2" {
			return nil, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401, Message: "no"}
		}
		return []string{"m"}, nil
	}}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v1", "K2": "v2"})
	r, err := p.Provider(context.Background(), chatProv("a", "env:K1", "env:K2", "env:MISSING", "nope"))
	require.NoError(t, err)
	require.Equal(t, []string{"v1", "v2"}, seen)
	require.False(t, r.OK)
	require.Len(t, r.Keys, 4)
	require.True(t, r.Keys[0].OK)
	require.Equal(t, KeyResult{Ref: "env:K2", Name: "K2", Class: "auth", Status: 401}, r.Keys[1])
	require.Equal(t, KeyResult{Ref: "env:MISSING", Name: "MISSING", Class: ClassKeyUnavailable}, r.Keys[2])
	require.Equal(t, KeyResult{Class: ClassKeyInvalid}, r.Keys[3], "an unparsable reference is never repeated")
	require.Equal(t, "auth", r.Class)
}

func TestProbeKeylessProviderProbedOnce(t *testing.T) {
	l := &lister{fn: models(1)}
	p := newProber(t, "x-chat", l, nil)
	r, err := p.Provider(context.Background(), chatProv("a"))
	require.NoError(t, err)
	require.True(t, r.OK)
	require.Equal(t, []KeyResult{{OK: true}}, r.Keys)
	require.EqualValues(t, 1, l.calls.Load())
}

func TestProbeHeaderSecretUnresolvedSkipsUpstream(t *testing.T) {
	l := &lister{fn: models(1)}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v1"})
	prov := chatProv("a", "env:K1")
	prov.Headers = map[string]string{"X-Org": "env:NOPE"}
	r, err := p.Provider(context.Background(), prov)
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, ClassHeaderUnavailable, r.Class)
	require.Zero(t, l.calls.Load())
}

// The upstream's message, URL and body never leave the probe: only a class and
// a status do.
func TestProbeAuthFailureClassOnly(t *testing.T) {
	l := &lister{fn: func(context.Context, *config.Provider, secrets.Secret) ([]string, error) {
		return nil, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401,
			Message: "bad key sk-LEAKED-123 for https://upstream.example/v1/models?sig=abc"}
	}}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "super-secret-value"})
	r, err := p.Provider(context.Background(), chatProv("a", "env:K1"))
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, "auth", r.Class)
	require.Equal(t, 401, r.Keys[0].Status)
	b, err := json.Marshal(r)
	require.NoError(t, err)
	for _, bad := range []string{"sk-LEAKED", "upstream.example", "sig=abc", "super-secret-value", "bad key"} {
		require.NotContains(t, string(b), bad)
	}
}

func TestProbeNonUpstreamErrorIsUnreachableWithoutText(t *testing.T) {
	l := &lister{fn: func(context.Context, *config.Provider, secrets.Secret) ([]string, error) {
		return nil, errors.New(`Get "https://secret.example/x?token=zzz": dial tcp: refused`)
	}}
	p := newProber(t, "x-chat", l, nil)
	r, err := p.Provider(context.Background(), chatProv("a"))
	require.NoError(t, err)
	require.Equal(t, ClassUnreachable, r.Class)
	b, _ := json.Marshal(r)
	require.NotContains(t, string(b), "secret.example")
	require.NotContains(t, string(b), "zzz")
}

// A search, image or video provider is billed per call: a probe resolves its
// keys and makes no upstream call, neither through an adapter nor over HTTP.
func TestProbeToolProviderResolveOnly(t *testing.T) {
	var hits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer up.Close()
	l := &lister{fn: models(1)}
	for _, typ := range []string{"tavily", "brave", "openai-image", "luma"} {
		reg := chat.NewRegistry()
		reg.Register(typ, l) // even an adapter that could list must stay unused
		p := NewProber(reg, &secrets.Resolver{Env: func(string) string { return "v" }})
		r, err := p.Provider(context.Background(), &config.Provider{ID: "t", Type: typ, BaseURL: up.URL, Keys: []string{"env:K", "env:NONE_"}})
		require.NoError(t, err, typ)
		require.Equal(t, KindResolveOnly, r.Kind, typ)
		require.Len(t, r.Keys, 2)
	}
	// a fake provider whose category says search is a tool provider too
	reg := chat.NewRegistry()
	reg.Register("fake", l)
	p := NewProber(reg, &secrets.Resolver{Env: func(string) string { return "v" }})
	r, err := p.Provider(context.Background(), &config.Provider{ID: "f", Type: "fake", Category: "search", Keys: []string{"env:K"}})
	require.NoError(t, err)
	require.Equal(t, KindResolveOnly, r.Kind)
	require.True(t, r.OK)
	require.Zero(t, l.calls.Load(), "no adapter call for a tool provider")
	require.Zero(t, hits.Load(), "no upstream request for a tool provider")
}

func TestProbeToolProviderUnresolvedKeyFails(t *testing.T) {
	p := NewProber(chat.NewRegistry(), &secrets.Resolver{Env: func(string) string { return "" }})
	r, err := p.Provider(context.Background(), &config.Provider{ID: "t", Type: "tavily", Keys: []string{"env:GONE"}})
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, ClassKeyUnavailable, r.Class)
}

// blocker is a ListModels that waits until released or cancelled.
type blocker struct {
	started chan string
	release chan struct{}
}

func newBlocker() *blocker {
	return &blocker{started: make(chan string, 16), release: make(chan struct{})}
}

func (b *blocker) fn(ctx context.Context, p *config.Provider, _ secrets.Secret) ([]string, error) {
	b.started <- p.ID
	select {
	case <-b.release:
		return []string{"m"}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestProbeConcurrencyCapReturnsBusy(t *testing.T) {
	b := newBlocker()
	p := newProber(t, "x-chat", &lister{fn: b.fn}, nil)
	var wg sync.WaitGroup
	for i := 0; i < MaxConcurrent; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := p.Provider(context.Background(), chatProv("p"+strconv.Itoa(i)))
			assert.NoError(t, err)
		}()
	}
	for i := 0; i < MaxConcurrent; i++ {
		<-b.started
	}
	_, err := p.Provider(context.Background(), chatProv("one-too-many"))
	require.ErrorIs(t, err, ErrBusy)
	// a caller asking for a provider that is already being probed joins it
	// instead of needing a slot
	done := make(chan Result, 1)
	go func() {
		r, err := p.Provider(context.Background(), chatProv("p0"))
		assert.NoError(t, err)
		done <- r
	}()
	require.Eventually(t, func() bool { return p.waiters("p0") == 2 }, 2*time.Second, time.Millisecond)
	close(b.release)
	wg.Wait()
	require.True(t, (<-done).OK)
	// the slots are free again
	r, err := p.Provider(context.Background(), chatProv("after"))
	require.NoError(t, err)
	require.True(t, r.OK)
}

// waiters is how many callers wait for the probe of provider id (test helper).
func (p *Prober) waiters(id string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	h := sumKey(&config.Provider{ID: id, Type: "x-chat"})
	if f, ok := p.flights[h]; ok {
		return f.waiters
	}
	return 0
}

func sumKey(prov *config.Provider) string {
	// the same key Provider uses
	sum, _ := json.Marshal(prov)
	h := sha256.Sum256(sum)
	return "provider:" + hex.EncodeToString(h[:8])
}

func TestProbeSingleFlightPerProvider(t *testing.T) {
	b := newBlocker()
	l := &lister{fn: b.fn}
	p := newProber(t, "x-chat", l, nil)
	var wg sync.WaitGroup
	results := make([]Result, 3)
	for i := range results {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := p.Provider(context.Background(), chatProv("same"))
			assert.NoError(t, err)
			results[i] = r
		}()
	}
	<-b.started
	require.Eventually(t, func() bool { return p.waiters("same") == 3 }, 2*time.Second, time.Millisecond)
	close(b.release)
	wg.Wait()
	require.EqualValues(t, 1, l.calls.Load(), "three callers, one upstream call")
	for _, r := range results {
		require.True(t, r.OK)
	}
	// once finished, a new call probes again
	_, err := p.Provider(context.Background(), chatProv("same"))
	require.NoError(t, err)
	require.EqualValues(t, 2, l.calls.Load())
}

func TestProbeClientCancelIsNotFailure(t *testing.T) {
	b := newBlocker()
	l := &lister{fn: b.fn}
	p := newProber(t, "x-chat", l, nil)
	ctx, cancel := context.WithCancel(context.Background())
	errc := make(chan error, 1)
	resc := make(chan Result, 1)
	go func() {
		r, err := p.Provider(ctx, chatProv("a"))
		resc <- r
		errc <- err
	}()
	<-b.started
	cancel()
	require.ErrorIs(t, <-errc, context.Canceled)
	require.Equal(t, Result{}, <-resc, "no Result for a caller that left")
	// the probe was cancelled and its slot comes back
	require.Eventually(t, func() bool { return len(p.slots) == 0 }, 2*time.Second, time.Millisecond)
	// an already cancelled context never starts a probe
	_, err := p.Provider(ctx, chatProv("a"))
	require.ErrorIs(t, err, context.Canceled)
	require.EqualValues(t, 1, l.calls.Load())
}

// One caller leaving must not stop a probe another caller still waits for.
func TestProbeOneWaiterLeavingKeepsTheProbe(t *testing.T) {
	b := newBlocker()
	p := newProber(t, "x-chat", &lister{fn: b.fn}, nil)
	ctx, cancel := context.WithCancel(context.Background())
	gone := make(chan error, 1)
	go func() { _, err := p.Provider(ctx, chatProv("a")); gone <- err }()
	<-b.started
	stay := make(chan Result, 1)
	go func() {
		r, err := p.Provider(context.Background(), chatProv("a"))
		assert.NoError(t, err)
		stay <- r
	}()
	require.Eventually(t, func() bool { return p.waiters("a") == 2 }, 2*time.Second, time.Millisecond)
	cancel()
	require.ErrorIs(t, <-gone, context.Canceled)
	close(b.release)
	require.True(t, (<-stay).OK)
}

func TestProbeAdapterPanicIsRecovered(t *testing.T) {
	old := slog.Default()
	slog.SetDefault(slog.New(slog.DiscardHandler))
	t.Cleanup(func() { slog.SetDefault(old) })
	l := &lister{fn: func(context.Context, *config.Provider, secrets.Secret) ([]string, error) {
		panic("kaboom sk-SECRETVALUE")
	}}
	p := newProber(t, "x-chat", l, nil)
	r, err := p.Provider(context.Background(), chatProv("a"))
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, ClassInternal, r.Class)
	b, _ := json.Marshal(r)
	require.NotContains(t, string(b), "SECRETVALUE")
	require.Len(t, p.slots, 0, "the slot is released after a panic")
}

func TestProbeKeyProbesEachUsingProvider(t *testing.T) {
	var seen []string
	var mu sync.Mutex
	l := &lister{fn: func(_ context.Context, p *config.Provider, key secrets.Secret) ([]string, error) {
		mu.Lock()
		seen = append(seen, p.ID+":"+key.Value)
		mu.Unlock()
		return []string{"m"}, nil
	}}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v1", "K2": "v2"})
	r, err := p.Key(context.Background(), "env:K1", []*config.Provider{chatProv("a", "env:K1", "env:K2"), chatProv("b", "env:K1")})
	require.NoError(t, err)
	require.True(t, r.OK)
	require.Equal(t, []string{"a:v1", "b:v1"}, seen, "only that key, at each provider that uses it")
	require.Equal(t, []KeyResult{
		{Provider: "a", Ref: "env:K1", Name: "K1", OK: true},
		{Provider: "b", Ref: "env:K1", Name: "K1", OK: true},
	}, r.Keys)

	r, err = p.Key(context.Background(), "env:K2", nil)
	require.NoError(t, err)
	require.True(t, r.OK, "an unused key is only resolved")
	require.Equal(t, KindResolveOnly, r.Kind)
	r, err = p.Key(context.Background(), "env:GONE", nil)
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, ClassKeyUnavailable, r.Class)
}

func TestMain(m *testing.M) { goleak.VerifyTestMain(m) }

// fakeTimers stands in for the Prober's clock: a timer fires only when a test
// says so, and the tests can see which durations were asked for.
type fakeTimers struct {
	mu      sync.Mutex
	chans   map[time.Duration][]chan time.Time
	stopped atomic.Int32
}

func (f *fakeTimers) timer(d time.Duration) (<-chan time.Time, func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.chans == nil {
		f.chans = map[time.Duration][]chan time.Time{}
	}
	ch := make(chan time.Time, 1)
	f.chans[d] = append(f.chans[d], ch)
	return ch, func() { f.stopped.Add(1) }
}

// fire fires the n-th (1-based) timer asked for with duration d, waiting until
// it has been asked for.
func (f *fakeTimers) fire(t *testing.T, d time.Duration, n int) {
	t.Helper()
	require.Eventually(t, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.chans[d]) >= n
	}, 5*time.Second, time.Millisecond, "no timer of %s was asked for", d)
	f.mu.Lock()
	ch := f.chans[d][n-1]
	f.mu.Unlock()
	ch <- time.Time{}
}

func (f *fakeTimers) asked(d time.Duration) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.chans[d])
}

// Each upstream call has 10 s of its own; a key that times out does not take
// the others with it.
func TestProbeKeyTimeoutIs10sPerKey(t *testing.T) {
	var n atomic.Int32
	l := &lister{fn: func(ctx context.Context, _ *config.Provider, _ secrets.Secret) ([]string, error) {
		if n.Add(1) == 1 {
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return []string{"m"}, nil
	}}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v", "K2": "v"})
	ft := &fakeTimers{}
	p.timer = ft.timer
	done := make(chan Result, 1)
	go func() {
		r, err := p.Provider(context.Background(), chatProv("a", "env:K1", "env:K2"))
		assert.NoError(t, err)
		done <- r
	}()
	ft.fire(t, 10*time.Second, 1)
	r := <-done
	require.Equal(t, 1, ft.asked(30*time.Second), "the probe as a whole has 30 s")
	require.Equal(t, 2, ft.asked(10*time.Second), "each key has its own 10 s")
	require.False(t, r.OK)
	require.Equal(t, ClassTimeout, r.Class)
	require.Equal(t, ClassTimeout, r.Keys[0].Class)
	require.True(t, r.Keys[1].OK, "the next key is still tried")
}

// When the probe as a whole runs out of time the keys it did not get to are
// skipped, not timed out.
func TestProbeTotalTimeoutSkipsLaterKeys(t *testing.T) {
	b := newBlocker()
	p := newProber(t, "x-chat", &lister{fn: b.fn}, map[string]string{"K1": "v", "K2": "v", "K3": "v"})
	ft := &fakeTimers{}
	p.timer = ft.timer
	done := make(chan Result, 1)
	go func() {
		r, err := p.Provider(context.Background(), chatProv("a", "env:K1", "env:K2", "env:GONE"))
		assert.NoError(t, err)
		done <- r
	}()
	<-b.started
	ft.fire(t, 30*time.Second, 1)
	r := <-done
	require.False(t, r.OK)
	require.Equal(t, ClassTimeout, r.Class)
	require.Equal(t, ClassTimeout, r.Keys[0].Class)
	require.Equal(t, ClassSkipped, r.Keys[1].Class)
	require.Equal(t, ClassKeyUnavailable, r.Keys[2].Class, "what is known is not overwritten")
}

// A key reference that cannot be resolved in time (a locked keychain, a FIFO
// behind file:) must neither hang the caller nor wedge the probe slots.
func TestProbeHungResolverAnswersAndKeepsItsSlot(t *testing.T) {
	block := make(chan struct{})
	l := &lister{fn: models(1)}
	reg := chat.NewRegistry()
	reg.Register("x-chat", l)
	p := NewProber(reg, &secrets.Resolver{Env: func(string) string { <-block; return "v" }})
	ft := &fakeTimers{}
	p.timer = ft.timer
	done := make(chan Result, 1)
	go func() {
		r, err := p.Provider(context.Background(), chatProv("a", "env:K1"))
		assert.NoError(t, err)
		done <- r
	}()
	ft.fire(t, 30*time.Second, 1)
	r := <-done // the resolver is still blocked
	require.False(t, r.OK)
	require.Equal(t, ClassTimeout, r.Class)
	require.Len(t, p.slots, 1, "the stuck probe still holds its slot: stuck probes are bounded")
	require.Zero(t, l.calls.Load())
	close(block)
	require.Eventually(t, func() bool { return len(p.slots) == 0 }, 5*time.Second, time.Millisecond)
	require.Zero(t, l.calls.Load(), "an answered probe does not go on to call the upstream")
}

func TestProbeHungResolverUsesUpAtMostTheSlots(t *testing.T) {
	block := make(chan struct{})
	reg := chat.NewRegistry()
	reg.Register("x-chat", &lister{fn: models(1)})
	p := NewProber(reg, &secrets.Resolver{Env: func(string) string { <-block; return "v" }})
	ft := &fakeTimers{}
	p.timer = ft.timer
	for i := 0; i < MaxConcurrent; i++ {
		go func() { _, _ = p.Provider(context.Background(), chatProv("p"+strconv.Itoa(i), "env:K")) }()
	}
	for i := 1; i <= MaxConcurrent; i++ {
		ft.fire(t, 30*time.Second, i)
	}
	require.Eventually(t, func() bool { return p.flightCount() == 0 }, 5*time.Second, time.Millisecond)
	_, err := p.Provider(context.Background(), chatProv("one-more", "env:K"))
	require.ErrorIs(t, err, ErrBusy, "the stuck probes keep their slots")
	close(block)
	require.Eventually(t, func() bool { return len(p.slots) == 0 }, 5*time.Second, time.Millisecond)
}

func TestProbeResolverPanicIsRecovered(t *testing.T) {
	old := slog.Default()
	slog.SetDefault(slog.New(slog.DiscardHandler))
	t.Cleanup(func() { slog.SetDefault(old) })
	reg := chat.NewRegistry()
	reg.Register("x-chat", &lister{fn: models(1)})
	p := NewProber(reg, &secrets.Resolver{Env: func(string) string { panic("boom sk-SECRETVALUE") }})
	r, err := p.Provider(context.Background(), chatProv("a", "env:K"))
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, ClassInternal, r.Class)
	b, _ := json.Marshal(r)
	require.NotContains(t, string(b), "SECRETVALUE")
	require.Eventually(t, func() bool { return len(p.slots) == 0 }, 5*time.Second, time.Millisecond)
}

func TestProbeFileKeyReportsItsFileNameOnly(t *testing.T) {
	l := &lister{fn: models(1)}
	p := newProber(t, "x-chat", l, nil)
	r, err := p.Provider(context.Background(), chatProv("a", "file:/home/someone/private/dir/groq.key"))
	require.NoError(t, err)
	require.Equal(t, KeyResult{Ref: "file:groq.key", Name: "groq.key", Class: ClassKeyUnavailable}, r.Keys[0])
	b, _ := json.Marshal(r)
	require.NotContains(t, string(b), "someone")
}

// A probe that nobody waits for any more is not joined by a later caller: that
// one gets a probe of its own.
func TestProbeCancelledProbeIsNotJoinedByNewCaller(t *testing.T) {
	b := newBlocker()
	l := &lister{fn: b.fn}
	p := newProber(t, "x-chat", l, nil)
	ctx, cancel := context.WithCancel(context.Background())
	gone := make(chan error, 1)
	go func() { _, err := p.Provider(ctx, chatProv("a")); gone <- err }()
	<-b.started
	cancel()
	require.ErrorIs(t, <-gone, context.Canceled)

	next := make(chan Result, 1)
	go func() {
		r, err := p.Provider(context.Background(), chatProv("a"))
		assert.NoError(t, err)
		next <- r
	}()
	<-b.started // a second upstream call: a new probe, not the cancelled one
	close(b.release)
	r := <-next
	require.True(t, r.OK)
	require.EqualValues(t, 2, l.calls.Load())
}

// The probe is shared per provider as configured, not per id: another key list
// under the same id is another probe.
func TestProbeSingleFlightKeyedByConfigNotOnlyID(t *testing.T) {
	b := newBlocker()
	l := &lister{fn: b.fn}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v", "K2": "v"})
	var wg sync.WaitGroup
	for _, k := range []string{"env:K1", "env:K2"} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := p.Provider(context.Background(), chatProv("same", k))
			assert.NoError(t, err)
			assert.True(t, r.OK)
		}()
	}
	<-b.started
	<-b.started
	close(b.release)
	wg.Wait()
	require.EqualValues(t, 2, l.calls.Load())
}

// Nothing on the request path, not even indirectly, is linked into the probe:
// Tracker, Breaker, the request log and the usage ledger cannot be reached.
func TestProbeDependsOnNoRequestPathPackage(t *testing.T) {
	out, err := exec.Command("go", "list", "-deps", "-f", "{{.ImportPath}}", ".").CombinedOutput()
	require.NoError(t, err, string(out))
	for _, dep := range strings.Fields(string(out)) {
		for _, banned := range []string{"/internal/health", "/internal/store", "/internal/router", "/internal/cost", "/internal/server", "/internal/jobs", "/internal/catalog"} {
			require.False(t, strings.HasSuffix(dep, banned), "probe depends on %s", dep)
		}
	}
}

func (p *Prober) flightCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.flights)
}

// A provider-wide probe leaves a disabled key alone: it is not resolved, not
// sent upstream and reported as skipped (disabled), without failing the others.
func TestProbeProviderSkipsDisabledKeys(t *testing.T) {
	var seen []string
	var mu sync.Mutex
	l := &lister{fn: func(_ context.Context, _ *config.Provider, key secrets.Secret) ([]string, error) {
		mu.Lock()
		seen = append(seen, key.Value)
		mu.Unlock()
		return []string{"m"}, nil
	}}
	var resolved []string
	reg := chat.NewRegistry()
	reg.Register("x-chat", l)
	res := &secrets.Resolver{Env: func(k string) string {
		mu.Lock()
		resolved = append(resolved, k)
		mu.Unlock()
		return "v-" + k
	}}
	p := NewProber(reg, res)
	p.Disabled = func(ref string) bool { return ref == "env:K1" }
	r, err := p.Provider(context.Background(), chatProv("a", "env:K1", "env:K2"))
	require.NoError(t, err)
	require.Equal(t, []string{"v-K2"}, seen, "the disabled key is never sent")
	require.Equal(t, []string{"K2"}, resolved, "nor is it even resolved")
	require.True(t, r.OK, "a skipped disabled key is not a failure")
	require.Equal(t, []KeyResult{
		{Ref: "env:K1", Name: "K1", Class: ClassSkipped, Disabled: true},
		{Ref: "env:K2", Name: "K2", OK: true},
	}, r.Keys)
}

func TestProbeProviderWithOnlyDisabledKeysIsNotOK(t *testing.T) {
	l := &lister{fn: models(1)}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v1"})
	p.Disabled = func(string) bool { return true }
	r, err := p.Provider(context.Background(), chatProv("a", "env:K1"))
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, ClassKeyDisabled, r.Class)
	require.Zero(t, l.calls.Load())

	// a tool provider (resolve only) behaves the same
	tool := &config.Provider{ID: "t", Type: "tavily", Category: "search", Keys: []string{"env:K1"}}
	r, err = p.Provider(context.Background(), tool)
	require.NoError(t, err)
	require.False(t, r.OK)
	require.Equal(t, ClassKeyDisabled, r.Class)
	require.True(t, r.Keys[0].Disabled)
}

// Testing one key on purpose is allowed on a disabled key: Key ignores Disabled.
func TestProbeKeyTestsADisabledKeyOnPurpose(t *testing.T) {
	l := &lister{fn: models(2)}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v1"})
	p.Disabled = func(string) bool { return true }
	r, err := p.Key(context.Background(), "env:K1", []*config.Provider{chatProv("a", "env:K1")})
	require.NoError(t, err)
	require.True(t, r.OK)
	require.EqualValues(t, 1, l.calls.Load())
	require.False(t, r.Keys[0].Disabled)
}

// A reference that does not parse is its own fault, not "disabled".
func TestProbeDisabledDoesNotHideInvalidReference(t *testing.T) {
	l := &lister{fn: models(1)}
	p := newProber(t, "x-chat", l, nil)
	p.Disabled = func(string) bool { return true }
	r, err := p.Provider(context.Background(), chatProv("a", "nope"))
	require.NoError(t, err)
	require.Equal(t, ClassKeyInvalid, r.Keys[0].Class)
	require.False(t, r.Keys[0].Disabled)
}
