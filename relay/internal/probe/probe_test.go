// SPDX-License-Identifier: Apache-2.0

package probe

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"go/parser"
	"go/token"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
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

// The probe package must not reach the request path: Tracker, Breaker, the
// request log and the usage ledger live in these packages.
func TestProbeImportsNoRequestPathPackage(t *testing.T) {
	files, err := filepath.Glob("*.go")
	require.NoError(t, err)
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		af, err := parser.ParseFile(token.NewFileSet(), f, nil, parser.ImportsOnly)
		require.NoError(t, err)
		for _, imp := range af.Imports {
			for _, banned := range []string{"/internal/health", "/internal/store", "/internal/router", "/internal/cost", "/internal/server"} {
				require.False(t, strings.HasSuffix(strings.Trim(imp.Path.Value, `"`), banned), "%s imports %s", f, imp.Path.Value)
			}
		}
	}
}

func TestProbeDoesNotTouchTrackerOrBreaker(t *testing.T) {
	cfg := config.Policy{}
	cfg.BreakerFailures = 1
	tr := health.NewTracker(cfg, nil)
	br := health.NewBreaker(cfg, nil)
	l := &lister{fn: func(context.Context, *config.Provider, secrets.Secret) ([]string, error) {
		return nil, &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429}
	}}
	p := newProber(t, "x-chat", l, map[string]string{"K1": "v"})
	kid := health.KeyID("a/env:K1")
	stateBefore, _ := tr.State(kid)
	beforeB := mustJSON(t, br.Snapshot())
	for i := 0; i < 5; i++ {
		_, err := p.Provider(context.Background(), chatProv("a", "env:K1"))
		require.NoError(t, err)
	}
	stateAfter, _ := tr.State(kid)
	require.Equal(t, stateBefore, stateAfter)
	require.True(t, tr.Available(kid), "rate_limited probes must not cool the key")
	require.Equal(t, beforeB, mustJSON(t, br.Snapshot()))
	require.Equal(t, health.BreakerClosed, br.State("a/m"))
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return string(b)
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
			require.NoError(t, err)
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
		require.NoError(t, err)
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
			require.NoError(t, err)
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

func TestProbeTimeoutIs10s(t *testing.T) {
	b := newBlocker()
	p := newProber(t, "x-chat", &lister{fn: b.fn}, map[string]string{"K": "v"})
	fire := make(chan time.Time)
	var asked atomic.Int64
	p.timer = func(d time.Duration) (<-chan time.Time, func()) {
		asked.Store(int64(d))
		return fire, func() {}
	}
	done := make(chan Result, 1)
	go func() {
		r, err := p.Provider(context.Background(), chatProv("a", "env:K"))
		require.NoError(t, err)
		done <- r
	}()
	<-b.started
	fire <- time.Time{} // ten seconds have passed
	r := <-done
	require.Equal(t, 10*time.Second, time.Duration(asked.Load()))
	require.False(t, r.OK)
	require.Equal(t, ClassTimeout, r.Class)
	require.Equal(t, ClassTimeout, r.Keys[0].Class)
}

func TestProbeTimeoutLeavesLaterKeysTimedOut(t *testing.T) {
	b := newBlocker()
	p := newProber(t, "x-chat", &lister{fn: b.fn}, map[string]string{"K1": "v", "K2": "v"})
	fire := make(chan time.Time)
	p.timer = func(time.Duration) (<-chan time.Time, func()) { return fire, func() {} }
	done := make(chan Result, 1)
	go func() {
		r, _ := p.Provider(context.Background(), chatProv("a", "env:K1", "env:K2"))
		done <- r
	}()
	<-b.started
	fire <- time.Time{}
	r := <-done
	require.Equal(t, ClassTimeout, r.Keys[0].Class)
	require.Equal(t, ClassTimeout, r.Keys[1].Class)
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
		require.NoError(t, err)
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
