// SPDX-License-Identifier: Apache-2.0

// Package probe checks that a provider and its keys work: the shared
// connectivity check behind `frapto doctor` and the Admin API's :test
// endpoints.
//
// A probe is not a request. It never touches the health Tracker, the circuit
// Breaker, the request log or the usage ledger, so testing a key cannot cool it
// down, open a circuit or cost money in the books. (The package does not import
// them; TestProbeImportsNoRequestPathPackage keeps it so.) Search, image and
// video providers bill per call and have no free "list models" call, so for
// them a probe only resolves the keys and makes no upstream call at all.
//
// A Result holds a class and an HTTP status for a failure, never the upstream's
// message, body or URL, and never a key value.
package probe

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const (
	// Timeout is how long one probe may take, all of its keys together.
	Timeout = 10 * time.Second
	// MaxConcurrent is how many probes may run at once.
	MaxConcurrent = 4
)

// What a probe did.
const (
	// KindListModels asked the upstream to list its models (chat providers).
	KindListModels = "list_models"
	// KindResolveOnly only resolved the secret references; nothing was sent.
	KindResolveOnly = "resolve_only"
)

// Classes besides the chat.ErrClass values an upstream failure carries.
const (
	// ClassKeyUnavailable: the key reference is valid but does not resolve (no
	// such keychain entry, empty variable, unreadable file).
	ClassKeyUnavailable = "key_unavailable"
	// ClassKeyInvalid: the key reference cannot be parsed.
	ClassKeyInvalid = "key_invalid"
	// ClassHeaderUnavailable: a header's secret reference does not resolve.
	ClassHeaderUnavailable = "header_unavailable"
	// ClassUnreachable: the upstream could not be reached or answered in a way
	// that has no class.
	ClassUnreachable = "unreachable"
	// ClassTimeout: the probe ran out of time.
	ClassTimeout = string(chat.ClassTimeout)
	// ClassInternal: the adapter panicked; the probe went on.
	ClassInternal = "internal_error"
)

// ErrBusy means MaxConcurrent probes are already running.
var ErrBusy = errors.New("probe capacity reached")

// KeyResult is the outcome for one key. Provider is set by Key, which probes
// the key at each provider that uses it. A provider with no keys is probed once
// and reports one KeyResult with no Ref.
type KeyResult struct {
	Provider string `json:"provider,omitempty"`
	Ref      string `json:"ref,omitempty"`
	Name     string `json:"name,omitempty"`
	OK       bool   `json:"ok"`
	// Class is a chat.ErrClass or one of the Class constants here, empty when OK.
	Class  string `json:"class,omitempty"`
	Status int    `json:"status,omitempty"`
}

// Result is what a probe found. Class is the first thing that went wrong, empty
// when OK.
type Result struct {
	OK        bool        `json:"ok"`
	Kind      string      `json:"kind"`
	Models    int         `json:"models"`
	LatencyMS int64       `json:"latency_ms"`
	Class     string      `json:"class,omitempty"`
	Keys      []KeyResult `json:"keys"`
}

// Prober runs probes. At most MaxConcurrent run at once (more get ErrBusy),
// callers asking for the same provider at the same time share one probe, and
// each probe has Timeout. A Prober is safe for concurrent use.
type Prober struct {
	reg *chat.Registry
	res *secrets.Resolver

	timeout time.Duration
	// timer returns a channel that fires after d and a function that stops it;
	// tests replace it so that no test waits for real time.
	timer func(d time.Duration) (<-chan time.Time, func())
	now   func() time.Time

	slots chan struct{}

	mu      sync.Mutex
	flights map[string]*flight
}

// flight is one probe in progress and the callers waiting for it.
type flight struct {
	done    chan struct{}
	res     Result
	waiters int
	cancel  context.CancelFunc
}

// NewProber returns a Prober that uses reg's adapters and res to resolve keys.
func NewProber(reg *chat.Registry, res *secrets.Resolver) *Prober {
	return &Prober{
		reg: reg, res: res, timeout: Timeout,
		timer: func(d time.Duration) (<-chan time.Time, func()) {
			t := time.NewTimer(d)
			return t.C, func() { t.Stop() }
		},
		now:     time.Now,
		slots:   make(chan struct{}, MaxConcurrent),
		flights: map[string]*flight{},
	}
}

// Provider probes every key of prov, or once if it has none. A chat provider is
// asked for its models; any other category only has its keys resolved. If ctx
// ends first it returns ctx's error and no Result (a caller that went away is
// not a failure of the provider).
func (p *Prober) Provider(ctx context.Context, prov *config.Provider) (Result, error) {
	if prov == nil {
		return Result{}, errors.New("probe: no provider")
	}
	sum, err := json.Marshal(prov)
	if err != nil {
		return Result{}, errors.New("probe: provider cannot be encoded")
	}
	h := sha256.Sum256(sum)
	return p.do(ctx, "provider:"+hex.EncodeToString(h[:8]), func(ctx context.Context, st *state) Result {
		return p.probeProvider(ctx, st, prov, "")
	})
}

// Key probes the key ref (as written in the config, such as keychain:groq) at
// each of the providers that use it. uses lists those providers; with none the
// key is only resolved. The Result has one KeyResult per provider.
func (p *Prober) Key(ctx context.Context, ref string, uses []*config.Provider) (Result, error) {
	return p.do(ctx, "key:"+ref, func(ctx context.Context, st *state) Result {
		start := p.now()
		out := Result{Kind: KindResolveOnly}
		if len(uses) == 0 {
			s := p.resolveKey(ref)
			s.kr.OK = s.ok
			out.Keys = []KeyResult{s.kr}
		}
		for _, prov := range uses {
			r := p.probeProvider(ctx, st, prov, ref)
			if r.Kind == KindListModels {
				out.Kind = KindListModels
			}
			if r.Models > out.Models {
				out.Models = r.Models
			}
			for _, k := range r.Keys {
				k.Provider = prov.ID
				out.Keys = append(out.Keys, k)
			}
			if r.Class != "" && out.Class == "" {
				out.Class = r.Class
			}
		}
		finish(&out, p.now().Sub(start))
		return out
	})
}

// state is what one running probe shares with its adapter calls.
type state struct{ timedOut atomic.Bool }

// do runs fn as the probe named key: it joins a probe already running under
// that name, or starts one if a slot is free (else ErrBusy). The probe runs on
// its own context so one waiter leaving does not stop it for the others; when
// the last waiter has left it is cancelled.
func (p *Prober) do(ctx context.Context, key string, fn func(ctx context.Context, st *state) Result) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	p.mu.Lock()
	f, ok := p.flights[key]
	if ok {
		f.waiters++
	} else {
		select {
		case p.slots <- struct{}{}:
		default:
			p.mu.Unlock()
			return Result{}, ErrBusy
		}
		runCtx, cancel := context.WithCancel(context.Background())
		f = &flight{done: make(chan struct{}), waiters: 1, cancel: cancel}
		p.flights[key] = f
		go p.run(runCtx, key, f, fn)
	}
	p.mu.Unlock()

	select {
	case <-f.done:
		return f.res, nil
	case <-ctx.Done():
		p.mu.Lock()
		f.waiters--
		if f.waiters == 0 {
			// Nobody wants the answer: stop the work, and do not let a new
			// caller join a probe that is being cancelled.
			f.cancel()
			if p.flights[key] == f {
				delete(p.flights, key)
			}
		}
		p.mu.Unlock()
		return Result{}, ctx.Err()
	}
}

// run runs fn under the probe timeout, publishes its Result and frees the slot.
func (p *Prober) run(ctx context.Context, key string, f *flight, fn func(ctx context.Context, st *state) Result) {
	defer f.cancel()
	st := &state{}
	tctx, cancel := context.WithCancel(ctx)
	defer cancel()
	expired, stop := p.timer(p.timeout)
	fin := make(chan struct{})
	go func() {
		select {
		case <-expired:
			st.timedOut.Store(true)
			cancel()
		case <-fin:
		}
	}()
	res := fn(tctx, st)
	close(fin)
	stop()

	p.mu.Lock()
	if p.flights[key] == f {
		delete(p.flights, key)
	}
	p.mu.Unlock()
	<-p.slots
	f.res = res
	close(f.done)
}

// slotKey is one key to probe: how it resolved, and the secret if it did.
type slotKey struct {
	kr     KeyResult
	secret secrets.Secret
	ok     bool
}

// resolveKey parses and resolves a key reference. Neither the reference's
// content (when it does not parse) nor the value is ever put in the result.
func (p *Prober) resolveKey(ref string) slotKey {
	pr, err := secrets.ParseRef(ref)
	if err != nil {
		return slotKey{kr: KeyResult{Class: ClassKeyInvalid}}
	}
	kr := KeyResult{Ref: pr.String(), Name: pr.Name}
	s, err := p.res.Resolve(pr)
	if err != nil {
		kr.Class = ClassKeyUnavailable
		return slotKey{kr: kr}
	}
	return slotKey{kr: kr, secret: s, ok: true}
}

// categoryOf is the category prov has once defaults are applied.
func categoryOf(prov *config.Provider) string {
	if prov.Category != "" {
		return prov.Category
	}
	if cat, ok := config.CategoryOf(prov.Type); ok && cat != "" {
		return cat
	}
	return "chat"
}

// probeProvider probes prov's keys (only the one equal to onlyRef when that is
// set). It does the work of Provider and Key inside a running probe.
func (p *Prober) probeProvider(ctx context.Context, st *state, prov *config.Provider, onlyRef string) (out Result) {
	start := p.now()
	out = Result{Kind: KindResolveOnly}
	defer func() { finish(&out, p.now().Sub(start)) }()

	var slots []slotKey
	switch {
	case onlyRef != "":
		slots = append(slots, p.resolveKey(onlyRef))
	case len(prov.Keys) == 0:
		slots = append(slots, slotKey{ok: true}) // a keyless provider: one probe with no key
	default:
		for _, ref := range prov.Keys {
			slots = append(slots, p.resolveKey(ref))
		}
	}
	collect := func() {
		for _, s := range slots {
			out.Keys = append(out.Keys, s.kr)
		}
	}

	var lister chat.ModelLister
	if categoryOf(prov) == "chat" {
		if a, ok := p.reg.For(prov.Type); ok {
			lister, _ = a.(chat.ModelLister)
		}
	}
	if lister == nil {
		// A tool provider (billed per call), or a chat adapter that cannot list
		// models: resolving the keys is all that can be checked.
		for i := range slots {
			slots[i].kr.OK = slots[i].ok
		}
		collect()
		return out
	}

	out.Kind = KindListModels
	rp, err := chat.ResolveHeaders(p.res, prov)
	if err != nil {
		out.Class = ClassHeaderUnavailable
		for i := range slots {
			if slots[i].ok {
				slots[i].kr.Class = ClassHeaderUnavailable
			}
		}
		collect()
		return out
	}
	for i := range slots {
		s := &slots[i]
		if !s.ok {
			continue
		}
		if ctx.Err() != nil {
			if st.timedOut.Load() {
				s.kr.Class = ClassTimeout
				continue
			}
			break // cancelled: nobody is waiting for the answer
		}
		models, err := listModels(ctx, lister, rp, s.secret)
		if err != nil {
			s.kr.Class, s.kr.Status = classify(err, st.timedOut.Load())
			continue
		}
		s.kr.OK = true
		if len(models) > out.Models {
			out.Models = len(models)
		}
	}
	collect()
	return out
}

// finish sets the totals of a Result from its KeyResults.
func finish(r *Result, took time.Duration) {
	if r.Keys == nil {
		r.Keys = []KeyResult{}
	}
	r.LatencyMS = took.Milliseconds()
	r.OK = r.Class == ""
	for _, k := range r.Keys {
		if !k.OK {
			r.OK = false
			if r.Class == "" {
				r.Class = k.Class
			}
		}
	}
}

var errPanicked = errors.New("adapter panicked")

// listModels calls the adapter and turns a panic into an error: a probe must
// never take the server down, and the panic value (which could hold anything)
// is not kept.
func listModels(ctx context.Context, l chat.ModelLister, prov *config.Provider, key secrets.Secret) (models []string, err error) {
	defer func() {
		if recover() != nil {
			slog.Error("probe: adapter panicked", "provider", prov.ID)
			models, err = nil, errPanicked
		}
	}()
	return l.ListModels(ctx, prov, key)
}

// classify reduces an adapter error to a class and an HTTP status. Nothing of
// the error's text is kept.
func classify(err error, timedOut bool) (class string, status int) {
	var ue *chat.UpstreamError
	switch {
	case errors.Is(err, errPanicked):
		return ClassInternal, 0
	case timedOut:
		return ClassTimeout, 0
	case errors.As(err, &ue):
		return string(ue.Class), ue.Status
	}
	return ClassUnreachable, 0
}
