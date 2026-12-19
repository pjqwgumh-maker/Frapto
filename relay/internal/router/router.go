// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// Attempt records one upstream call.
type Attempt struct {
	Target   string        // "groq/llama-3.3-70b-versatile"
	KeyName  string        // the key Ref's Name, never its value
	Class    chat.ErrClass // "" on success
	Duration time.Duration
}

// Result is a successful routing outcome.
type Result struct {
	Route    string // route name; "" for a direct model
	Target   string // the target that succeeded
	Attempts []Attempt
	Response *ir.ChatResponse // non-streaming
	Stream   ir.ChunkStream   // streaming (first chunk already fetched)
}

// AllFailedError is returned when no attempt succeeded.
type AllFailedError struct {
	Attempts []Attempt
	Last     *chat.UpstreamError
}

func (e *AllFailedError) Error() string {
	if e.Last == nil {
		return fmt.Sprintf("all %d attempts failed", len(e.Attempts))
	}
	return fmt.Sprintf("all %d attempts failed; last: %v", len(e.Attempts), e.Last)
}

// Attempt classes for targets that could not be called at all. They are
// never reported to the key tracker or the circuit breaker.
const (
	ClassKeyUnavailable chat.ErrClass = "key_unavailable" // the key reference could not be resolved
	ClassNoAdapter      chat.ErrClass = "no_adapter"      // no adapter for the provider type
	ClassKeyDisabled    chat.ErrClass = "key_disabled"    // every key of the target is disabled by the operator
)

// Router runs requests against the configured routes.
type Router struct {
	store *config.Store
	reg   *chat.Registry
	res   *secrets.Resolver
	tr    *health.Tracker
	br    *health.Breaker
	log   *slog.Logger
	rr    atomic.Uint64
	cat   atomic.Pointer[catalog.Catalog]
	tools atomic.Pointer[toolDeps]
}

// New returns a Router. br may be nil to disable the circuit breaker.
func New(s *config.Store, reg *chat.Registry, res *secrets.Resolver, tr *health.Tracker, log *slog.Logger, br *health.Breaker) *Router {
	if log == nil {
		log = slog.Default()
	}
	return &Router{store: s, reg: reg, res: res, tr: tr, br: br, log: log}
}

// SetCatalog enables the capability filter (spec §5.5) using cat.
func (r *Router) SetCatalog(cat *catalog.Catalog) { r.cat.Store(cat) }

// Do resolves req.Model and tries targets in order until one succeeds.
func (r *Router) Do(ctx context.Context, req ir.ChatRequest) (*Result, error) {
	c := r.store.Current() // one immutable snapshot per call
	resn, err := Resolve(c, req.Model)
	if err != nil {
		return nil, err
	}
	targets := resn.Targets
	if !resn.AllowFallback && len(targets) > 1 {
		targets = targets[:1]
	}
	targets = filterTargets(c, targets, r.cat.Load(), req)
	plan := buildPlan(c, targets, r.tr, r.br, r.rr.Add(1)-1)

	route := ""
	if resn.Route != nil {
		route = resn.Route.Name
	}
	dctx, cancel := context.WithTimeout(ctx, c.Policy.RequestDeadline.Duration)
	keepCtx := false
	defer func() {
		if !keepCtx {
			cancel()
		}
	}()

	var resp *ir.ChatResponse
	var stream ir.ChunkStream
	out, err := r.tryLoop(ctx, dctx, loopSpec{
		c:    c,
		plan: plan,
		hasAdapter: func(typ string) bool {
			_, ok := r.reg.For(typ)
			return ok
		},
		call: func(cctx context.Context, ct chat.Target, key secrets.Secret) error {
			ad, _ := r.reg.For(ct.Provider.Type)
			var err error
			resp, stream = nil, nil
			if req.Stream {
				stream, err = ad.ChatStream(cctx, ct, key, req)
			} else {
				resp, err = ad.Chat(cctx, ct, key, req)
			}
			return err
		},
	})
	if err != nil {
		return nil, err
	}
	res := &Result{Route: route, Target: out.pt.name, Attempts: out.attempts, Response: resp}
	if stream != nil {
		keepCtx = true
		res.Stream = &cancelStream{ChunkStream: stream, cancel: cancel}
	}
	return res, nil
}

// refName is the Name of a key reference ("" for the keyless placeholder or a
// reference that does not parse); never a value.
func refName(ref string) string {
	pr, err := secrets.ParseRef(ref)
	if err != nil {
		return ""
	}
	return pr.Name
}

func (r *Router) secret(ref string) (secrets.Secret, string, error) {
	if ref == "" {
		return secrets.Secret{}, "", nil
	}
	pr, err := secrets.ParseRef(ref)
	if err != nil {
		return secrets.Secret{}, "", err
	}
	s, err := r.res.Resolve(pr)
	return s, pr.Name, err
}

// cancelStream releases the request deadline context when closed.
type cancelStream struct {
	ir.ChunkStream
	cancel context.CancelFunc
}

func (s *cancelStream) Close() error {
	err := s.ChunkStream.Close()
	s.cancel()
	return err
}

// adapterErrorMessage replaces the text of an adapter error that is not an
// UpstreamError: such errors may embed upstream URLs or request details.
const adapterErrorMessage = "adapter request failed"
