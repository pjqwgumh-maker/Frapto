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
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const (
	// KeyTimeout is how long one upstream call (one key) may take.
	KeyTimeout = 10 * time.Second
	// TotalTimeout caps a whole probe, every key and every key reference
	// resolved. It is what frees a caller when something that cannot be
	// interrupted (a locked OS keychain, a FIFO behind a file: reference) hangs.
	TotalTimeout = 30 * time.Second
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
	// ClassTimeout: the call, or the whole probe, ran out of time.
	ClassTimeout = string(chat.ClassTimeout)
	// ClassSkipped: the key was not tried, because the probe ended first.
	ClassSkipped = "skipped"
	// ClassInternal: the adapter panicked; the probe went on.
	ClassInternal = "internal_error"
	// ClassKeyDisabled: every key of the provider is disabled, so nothing was
	// tried. (The same word the router uses for an attempt it skipped.)
	ClassKeyDisabled = "key_disabled"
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
	// Disabled marks a key the operator disabled that a provider-wide probe
	// skipped (Class skipped, not OK, and not a failure of the provider).
	Disabled bool `json:"disabled,omitempty"`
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
	// Disabled is set by a caller that tested one disabled key on purpose (an
	// explicit test of a key is allowed; only the provider-wide probes skip
	// disabled keys).
	Disabled bool `json:"disabled,omitempty"`
}

// Prober runs probes. At most MaxConcurrent run at once (more get ErrBusy),
// callers asking for the same provider at the same time share one probe, each
// upstream call has KeyTimeout and the probe as a whole TotalTimeout. A probe
// that is stuck in something that cannot be interrupted is answered with what
// it had when TotalTimeout ran out, and keeps its slot until it really
// returns, so such probes can never pile up beyond MaxConcurrent. A Prober is
// safe for concurrent use.
type Prober struct {
	reg *chat.Registry
	res *secrets.Resolver

	keyTimeout, totalTimeout time.Duration
	// timer returns a channel that fires after d and a function that stops it;
	// tests replace it so that no test waits for real time.
	timer func(d time.Duration) (<-chan time.Time, func())
	now   func() time.Time

	slots chan struct{}

	// Disabled, when set, says whether the operator disabled the key
	// reference. Provider skips a disabled key (nothing is resolved and nothing
	// is sent with it) and reports it as skipped; Key does not: testing one key
	// on purpose is allowed. Set it before the Prober is used.
	Disabled func(ref string) bool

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
		reg: reg, res: res, keyTimeout: KeyTimeout, totalTimeout: TotalTimeout,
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
	return p.do(ctx, "provider:"+hex.EncodeToString(h[:8]), func(ctx context.Context, st *state) {
		p.probeProvider(ctx, st, prov, "", "")
	})
}

// Key probes the key ref (as written in the config, such as keychain:groq) at
// each of the providers that use it. uses lists those providers; with none the
// key is only resolved. The Result has one KeyResult per provider.
func (p *Prober) Key(ctx context.Context, ref string, uses []*config.Provider) (Result, error) {
	return p.do(ctx, "key:"+ref, func(ctx context.Context, st *state) {
		if len(uses) == 0 {
			s := p.resolveKey(ref)
			s.kr.OK = s.ok
			st.append("", []KeyResult{s.kr})
		}
		for _, prov := range uses {
			p.probeProvider(ctx, st, prov, ref, prov.ID)
		}
	})
}

// state is the Result of a running probe, which its caller can read at any
// moment (to answer when the probe runs out of time), and whether the whole
// probe has run out of time.
type state struct {
	overall atomic.Bool
	mu      sync.Mutex
	res     Result
}

func (s *state) setKind(kind string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if kind == KindListModels || s.res.Kind == "" {
		s.res.Kind = kind
	}
}

// append adds results (stamped with provider) and returns the index of the first.
func (s *state) append(provider string, krs []KeyResult) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	at := len(s.res.Keys)
	for _, k := range krs {
		k.Provider = provider
		s.res.Keys = append(s.res.Keys, k)
	}
	return at
}

func (s *state) set(i int, k KeyResult) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k.Provider = s.res.Keys[i].Provider
	s.res.Keys[i] = k
}

func (s *state) setClass(class string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.res.Class == "" {
		s.res.Class = class
	}
}

func (s *state) addModels(n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if n > s.res.Models {
		s.res.Models = n
	}
}

// snapshot copies the result so far.
func (s *state) snapshot() Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.res
	r.Keys = append([]KeyResult(nil), s.res.Keys...)
	return r
}

// do runs fn as the probe named key: it joins a probe already running under
// that name, or starts one if a slot is free (else ErrBusy). The probe runs on
// its own context so one waiter leaving does not stop it for the others; when
// the last waiter has left it is cancelled.
func (p *Prober) do(ctx context.Context, key string, fn func(ctx context.Context, st *state)) (Result, error) {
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

// run runs fn in its own goroutine and publishes its Result, or, when the whole
// probe runs out of time first, what it has so far with class timeout. The slot
// is freed when fn has really returned, not when the answer is published: a
// probe stuck in something uninterruptible keeps its slot (and so the number of
// such stuck probes stays bounded by MaxConcurrent).
func (p *Prober) run(ctx context.Context, key string, f *flight, fn func(ctx context.Context, st *state)) {
	defer f.cancel()
	start := p.now()
	st := &state{}
	st.res.Kind = KindResolveOnly
	tctx, cancel := context.WithCancel(ctx)
	defer cancel()
	expired, stop := p.timer(p.totalTimeout)
	defer stop()

	finished := make(chan struct{})
	go func() {
		defer func() { <-p.slots }()
		defer close(finished)
		defer func() {
			// Anything that panics outside an adapter call (a key resolver, say)
			// must not take the server down. The value is dropped.
			if recover() != nil {
				slog.Error("probe: panic while probing")
				st.setClass(ClassInternal)
			}
		}()
		fn(tctx, st)
	}()

	var res Result
	select {
	case <-finished:
		res = st.snapshot()
	case <-expired:
		st.overall.Store(true)
		cancel()
		res = st.snapshot()
		res.Class = ClassTimeout
	}
	finish(&res, p.now().Sub(start))

	p.mu.Lock()
	if p.flights[key] == f {
		delete(p.flights, key)
	}
	p.mu.Unlock()
	f.res = res
	close(f.done)
}

// callContext derives a context that ends after d, by the Prober's timer;
// expired reports whether it was the timer that ended it. Call done when the
// work is over.
func (p *Prober) callContext(ctx context.Context, d time.Duration) (c context.Context, expired *atomic.Bool, done func()) {
	c, cancel := context.WithCancel(ctx)
	fire, stop := p.timer(d)
	expired = &atomic.Bool{}
	fin := make(chan struct{})
	go func() {
		select {
		case <-fire:
			expired.Store(true)
			cancel()
		case <-fin:
		}
	}()
	return c, expired, func() { close(fin); stop(); cancel() }
}

// slotKey is one key to probe: how it resolved, and the secret if it did.
type slotKey struct {
	kr     KeyResult
	secret secrets.Secret
	ok     bool
}

// skipDisabled returns the slot of a key the operator disabled, which a
// provider-wide probe leaves alone: it is not resolved (a disabled key is not
// read from the keychain or sent anywhere) and is reported as skipped. A
// reference that does not parse is not "disabled": it reports its own fault.
func (p *Prober) skipDisabled(ref string) (slotKey, bool) {
	if p.Disabled == nil {
		return slotKey{}, false
	}
	pr, err := secrets.ParseRef(ref)
	if err != nil || !p.Disabled(pr.String()) {
		return slotKey{}, false
	}
	kr := keyIdentity(pr)
	kr.Class, kr.Disabled = ClassSkipped, true
	return slotKey{kr: kr}, true
}

// keyIdentity is how a key is named in a result: the reference, and for a file
// reference only the file's name.
func keyIdentity(pr secrets.Ref) KeyResult {
	kr := KeyResult{Ref: pr.String(), Name: pr.Name}
	if pr.Scheme == "file" {
		// The path of a key file is not for an API response: its file name will do.
		kr.Name = filepath.Base(pr.Name)
		kr.Ref = "file:" + kr.Name
	}
	return kr
}

// resolveKey parses and resolves a key reference. Neither the reference's
// content (when it does not parse) nor the value is ever put in the result.
func (p *Prober) resolveKey(ref string) slotKey {
	pr, err := secrets.ParseRef(ref)
	if err != nil {
		return slotKey{kr: KeyResult{Class: ClassKeyInvalid}}
	}
	kr := keyIdentity(pr)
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
// set) into st. label is the Provider each KeyResult is stamped with.
func (p *Prober) probeProvider(ctx context.Context, st *state, prov *config.Provider, onlyRef, label string) {
	var lister chat.ModelLister
	if categoryOf(prov) == "chat" {
		if a, ok := p.reg.For(prov.Type); ok {
			lister, _ = a.(chat.ModelLister)
		}
	}
	if lister != nil {
		st.setKind(KindListModels)
	}

	var slots []slotKey
	switch {
	case onlyRef != "":
		slots = append(slots, p.resolveKey(onlyRef))
	case len(prov.Keys) == 0:
		slots = append(slots, slotKey{ok: true}) // a keyless provider: one probe with no key
	default:
		for _, ref := range prov.Keys {
			if s, skipped := p.skipDisabled(ref); skipped {
				slots = append(slots, s)
				continue
			}
			slots = append(slots, p.resolveKey(ref))
		}
	}

	krs := make([]KeyResult, len(slots))
	for i, s := range slots {
		krs[i] = s.kr
		if s.kr.Disabled {
			continue // skipped for good: not OK, class skipped, not a failure
		}
		krs[i].OK = lister == nil && s.ok // a tool provider, or an adapter that cannot list: resolving is all there is
		if lister != nil && s.ok {
			krs[i].Class = ClassSkipped // until it has been tried
		}
	}
	base := st.append(label, krs)
	if lister == nil {
		return
	}

	rp, err := chat.ResolveHeaders(p.res, prov)
	if err != nil {
		st.setClass(ClassHeaderUnavailable)
		for i, s := range slots {
			if s.ok {
				krs[i].Class = ClassHeaderUnavailable
				st.set(base+i, krs[i])
			}
		}
		return
	}
	for i := range slots {
		s := &slots[i]
		if !s.ok {
			continue
		}
		if ctx.Err() != nil {
			return // out of time or cancelled: the rest stay skipped
		}
		kr := krs[i]
		kr.Class = ClassTimeout // what it is if the probe ends while this call runs
		st.set(base+i, kr)
		kctx, hit, done := p.callContext(ctx, p.keyTimeout)
		models, err := listModels(kctx, lister, rp, s.secret)
		timedOut := hit.Load() || st.overall.Load()
		done()
		kr.Class = ""
		if err != nil {
			kr.Class, kr.Status = classify(err, timedOut)
		} else {
			kr.OK = true
			st.addModels(len(models))
		}
		st.set(base+i, kr)
	}
}

// finish sets the totals of a Result from its KeyResults.
func finish(r *Result, took time.Duration) {
	if r.Keys == nil {
		r.Keys = []KeyResult{}
	}
	r.LatencyMS = took.Milliseconds()
	r.OK = r.Class == ""
	disabled := 0
	for _, k := range r.Keys {
		if k.Disabled {
			disabled++ // skipped on purpose: not a failure
			continue
		}
		if !k.OK {
			r.OK = false
			if r.Class == "" {
				r.Class = k.Class
			}
		}
	}
	if disabled > 0 && disabled == len(r.Keys) {
		// Nothing was left to try, so nothing can be said to work.
		r.OK = false
		if r.Class == "" {
			r.Class = ClassKeyDisabled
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
