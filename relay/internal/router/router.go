// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"errors"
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

	var attempts []Attempt
	var last *chat.UpstreamError
	failed := func() error { return &AllFailedError{Attempts: attempts, Last: last} }

targetLoop:
	for i := 0; i < len(plan); i++ { // plan can grow: see "probe in flight" below
		pt := plan[i]
		ad, ok := r.reg.For(pt.provider.Type)
		if !ok {
			r.log.Warn("no adapter for provider type", "target", pt.name, "type", pt.provider.Type)
			last = &chat.UpstreamError{Class: ClassNoAdapter, Message: "no adapter for the provider type"}
			attempts = append(attempts, Attempt{Target: pt.name, Class: ClassNoAdapter})
			continue
		}
		owner := false // this request owns the half-open probe for pt
		if !pt.forced {
			var allowed bool
			allowed, owner = r.br.Allow(pt.name)
			if !allowed {
				// Another request holds the half-open probe. Like an open
				// target, try this one last rather than never.
				pt.forced = true
				plan = append(plan, pt)
				continue
			}
		}
		// The owner must end the probe on every path out of this target, even
		// when no attempt reaches a final Report (key errors, client cancel,
		// non-failure classes). Only the owner ever releases.
		releaseProbe := func() {
			if owner {
				r.br.Release(pt.name)
				owner = false
			}
		}
		prov, err := r.withHeaders(pt.provider)
		if err != nil {
			r.log.Warn("cannot resolve header secret", "target", pt.name, "err", err)
			last = &chat.UpstreamError{Class: ClassKeyUnavailable, Message: "a header secret could not be resolved"}
			attempts = append(attempts, Attempt{Target: pt.name, Class: ClassKeyUnavailable})
			releaseProbe()
			continue
		}
		ct := chat.Target{Provider: prov, Model: pt.model}
		for _, ref := range pt.keys {
			key, keyName, err := r.secret(ref)
			if err != nil {
				r.log.Warn("cannot resolve key", "target", pt.name, "key", keyName, "err", err)
				last = &chat.UpstreamError{Class: ClassKeyUnavailable, Message: "the key could not be resolved"}
				attempts = append(attempts, Attempt{Target: pt.name, KeyName: keyName, Class: ClassKeyUnavailable})
				continue
			}
			start := time.Now()
			var resp *ir.ChatResponse
			var stream ir.ChunkStream
			if req.Stream {
				stream, err = ad.ChatStream(dctx, ct, key, req)
			} else {
				resp, err = ad.Chat(dctx, ct, key, req)
			}
			a := Attempt{Target: pt.name, KeyName: keyName, Duration: time.Since(start)}
			kid := keyID(pt.provider.ID, ref)
			if err == nil {
				attempts = append(attempts, a)
				r.tr.ReportSuccess(kid)
				r.br.Report(pt.name, "", owner)
				owner = false
				r.log.Info("attempt", "target", pt.name, "key", keyName, "class", "ok", "duration", a.Duration)
				res := &Result{Route: route, Target: pt.name, Attempts: attempts, Response: resp}
				if stream != nil {
					keepCtx = true
					res.Stream = &cancelStream{ChunkStream: stream, cancel: cancel}
				}
				return res, nil
			}
			if ctx.Err() != nil { // client went away: not the key's or target's fault
				releaseProbe()
				return nil, ctx.Err()
			}
			var ue *chat.UpstreamError
			if !errors.As(err, &ue) {
				if dctx.Err() != nil {
					ue = &chat.UpstreamError{Class: chat.ClassTimeout, Message: "request deadline exceeded"}
				} else {
					ue = &chat.UpstreamError{Class: chat.ClassServer, Message: chat.TruncateMessage(err.Error())}
				}
			}
			a.Class = ue.Class
			attempts = append(attempts, a)
			last = ue
			r.log.Info("attempt", "target", pt.name, "key", keyName, "class", string(ue.Class), "status", ue.Status, "duration", a.Duration)
			if dctx.Err() != nil {
				// The whole-request deadline ran out: the request's budget,
				// not the key's or the target's fault.
				releaseProbe()
				return nil, failed()
			}
			r.tr.ReportFailure(kid, ue)
			r.br.Report(pt.name, ue.Class, owner)
			if ue.Class == chat.ClassServer || ue.Class == chat.ClassTimeout {
				owner = false // the report reopened the circuit and ended the probe
			}
			switch ue.Class {
			case chat.ClassBadRequest:
				releaseProbe()
				return nil, failed()
			case chat.ClassContentFilter:
				releaseProbe()
				if c.Policy.OnContentFilter == "fallback" {
					continue targetLoop
				}
				return nil, failed()
			case chat.ClassRateLimited, chat.ClassQuotaExhausted, chat.ClassAuth:
				continue // next key on the same target
			default: // server, timeout, context_length
				releaseProbe()
				continue targetLoop
			}
		}
		releaseProbe() // no key produced a report (e.g. unresolvable keys)
	}
	return nil, failed()
}

// withHeaders returns p with secret references in header values resolved.
// p itself (part of the immutable config snapshot) is not modified.
func (r *Router) withHeaders(p *config.Provider) (*config.Provider, error) {
	var out map[string]string
	for k, v := range p.Headers {
		if !config.IsSecretRef(v) {
			continue
		}
		if out == nil {
			out = make(map[string]string, len(p.Headers))
			for k2, v2 := range p.Headers {
				out[k2] = v2
			}
		}
		pr, err := secrets.ParseRef(v)
		if err != nil {
			return nil, fmt.Errorf("header %s: %w", k, err)
		}
		s, err := r.res.Resolve(pr)
		if err != nil {
			return nil, fmt.Errorf("header %s: %w", k, err)
		}
		out[k] = s.Value
	}
	if out == nil {
		return p, nil
	}
	cp := *p
	cp.Headers = out
	return &cp, nil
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
