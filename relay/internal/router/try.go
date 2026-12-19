// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"errors"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// loopSpec is what the category-agnostic attempt loop needs from its caller.
// The chat Do and the tool routing (search, image, video submit) share it, so
// the key rotation, breaker and health semantics cannot drift apart.
type loopSpec struct {
	c    *config.Config
	plan []plannedTarget
	// hasAdapter reports whether an adapter exists for the provider type.
	hasAdapter func(providerType string) bool
	// admit, when non-nil, runs for each target before its circuit breaker is
	// consulted. A non-empty class skips the target without reporting it to the
	// tracker or the breaker (the class is recorded in the Attempt). A non-nil
	// reservation is held while the target is tried: the loop releases it when
	// it moves on or fails, and hands it back to the caller on success.
	admit func(ctx context.Context, pt plannedTarget) (skip chat.ErrClass, hold *cost.Reservation)
	// call makes one upstream call. The caller keeps the result in a closure.
	call func(ctx context.Context, ct chat.Target, key secrets.Secret) error
	// contextLengthIsBadRequest ends the loop on context_length like
	// bad_request (tools have no context window), instead of trying the next
	// target (chat).
	contextLengthIsBadRequest bool
	// stopIfUncertain ends the loop, without trying another target, on a
	// failure after which the provider may still have accepted the request
	// (see certainNotAccepted). Used for video submits, which cost money.
	stopIfUncertain bool
}

// certainNotAccepted reports whether a failed call certainly did not make the
// provider accept (and bill) the request: it answered with an HTTP status
// (4xx or 5xx), or the connection was never made. A read timeout, or a
// transport error after the request was sent, leaves it uncertain: the
// provider may have started the job, and submitting the same job to the next
// target would then pay for it twice.
func certainNotAccepted(ue *chat.UpstreamError) bool {
	return ue.Status != 0 || ue.NotSent
}

// loopOutcome describes a successful loop.
type loopOutcome struct {
	attempts []Attempt
	pt       plannedTarget
	ref      string // config key reference that succeeded
	keyName  string
	key      secrets.Secret
	hold     *cost.Reservation // owned by the caller now
}

// tryLoop walks the plan, picks keys and calls spec.call, deciding what to do
// next from the error class (spec §5.5, §5.6). dctx is the request deadline
// context derived from ctx. It returns ctx.Err() when the client went away,
// an *AllFailedError when nothing succeeded, else the outcome.
func (r *Router) tryLoop(ctx, dctx context.Context, spec loopSpec) (*loopOutcome, error) {
	c := spec.c
	plan := spec.plan
	var attempts []Attempt
	var last *chat.UpstreamError
	failed := func() error { return &AllFailedError{Attempts: attempts, Last: last} }
	// skip records a target or key that was passed over without an upstream
	// call. A real upstream error that happened earlier stays the last one: the
	// HTTP status mapping and a job's err_class depend on it.
	skip := func(class chat.ErrClass, msg string) {
		if last == nil {
			last = &chat.UpstreamError{Class: class, Message: msg}
		}
	}

targetLoop:
	for i := 0; i < len(plan); i++ { // plan can grow: see "probe in flight" below
		// A client that went away must not be reported as a cost refusal or
		// any other per-target outcome by the checks below.
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		pt := plan[i]
		if !spec.hasAdapter(pt.provider.Type) {
			r.log.Warn("no adapter for provider type", "target", pt.name, "type", pt.provider.Type)
			skip(ClassNoAdapter, "no adapter for the provider type")
			attempts = append(attempts, Attempt{Target: pt.name, Class: ClassNoAdapter})
			continue
		}
		if pt.reason == ReasonKeysDisabled {
			// Every key of the target is disabled by the operator. Nothing is
			// called, resolved or reserved, and neither the tracker nor the
			// breaker hears about it.
			skip(ClassKeyDisabled, "every key of the target is disabled")
			attempts = append(attempts, Attempt{Target: pt.name, Class: ClassKeyDisabled})
			continue
		}
		var hold *cost.Reservation
		if spec.admit != nil {
			why, h := spec.admit(dctx, pt)
			if why != "" {
				skip(why, "target excluded by cost policy")
				attempts = append(attempts, Attempt{Target: pt.name, Class: why})
				continue
			}
			hold = h
		}
		owner := false // this request owns the half-open probe for pt
		if !pt.forced {
			var allowed bool
			allowed, owner = r.br.Allow(pt.name)
			if !allowed {
				// Another request holds the half-open probe. Like an open
				// target, try this one last rather than never.
				hold.Release()
				pt.forced = true
				plan = append(plan, pt)
				continue
			}
		}
		// The owner must end the probe on every path out of this target, even
		// when no attempt reaches a final Report (key errors, client cancel,
		// non-failure classes). Only the owner ever releases. The cost
		// reservation, if any, is dropped on the same paths.
		releaseProbe := func() {
			if owner {
				r.br.Release(pt.name)
				owner = false
			}
			hold.Release()
		}
		prov, err := chat.ResolveHeaders(r.res, pt.provider)
		if err != nil {
			r.log.Warn("cannot resolve header secret", "target", pt.name, "err", err)
			skip(ClassKeyUnavailable, "a header secret could not be resolved")
			attempts = append(attempts, Attempt{Target: pt.name, Class: ClassKeyUnavailable})
			releaseProbe()
			continue
		}
		ct := chat.Target{Provider: prov, Model: pt.model}
		for _, ref := range pt.keys {
			// The operator may have disabled the key since the plan was made
			// (this request, or an earlier attempt of it, may be long).
			if st, _ := r.tr.State(keyID(pt.provider.ID, ref)); st == health.StateDisabled {
				skip(ClassKeyDisabled, "the key is disabled")
				attempts = append(attempts, Attempt{Target: pt.name, KeyName: refName(ref), Class: ClassKeyDisabled})
				continue
			}
			key, keyName, err := r.secret(ref)
			if err != nil {
				r.log.Warn("cannot resolve key", "target", pt.name, "key", keyName, "err", err)
				skip(ClassKeyUnavailable, "the key could not be resolved")
				attempts = append(attempts, Attempt{Target: pt.name, KeyName: keyName, Class: ClassKeyUnavailable})
				continue
			}
			start := time.Now()
			err = guardedCall(dctx, spec.call, ct, key, releaseProbe)
			a := Attempt{Target: pt.name, KeyName: keyName, Duration: time.Since(start)}
			kid := keyID(pt.provider.ID, ref)
			if err == nil {
				attempts = append(attempts, a)
				r.tr.ReportSuccess(kid)
				r.br.Report(pt.name, "", owner)
				owner = false
				r.log.Info("attempt", "target", pt.name, "key", keyName, "class", "ok", "duration", a.Duration)
				return &loopOutcome{attempts: attempts, pt: pt, ref: ref, keyName: keyName, key: key, hold: hold}, nil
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
					ue = &chat.UpstreamError{Class: chat.ClassServer, Message: adapterErrorMessage}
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
			if spec.stopIfUncertain && !certainNotAccepted(ue) {
				releaseProbe()
				return nil, failed()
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
			case chat.ClassContextLength:
				releaseProbe()
				if spec.contextLengthIsBadRequest {
					return nil, failed()
				}
				continue targetLoop
			default: // server, timeout
				releaseProbe()
				continue targetLoop
			}
		}
		releaseProbe() // no key produced a report (e.g. unresolvable keys)
	}
	return nil, failed()
}

// guardedCall runs call and, if it panics, releases the half-open probe and the
// cost reservation (via release) before the panic continues to propagate.
func guardedCall(ctx context.Context, call func(context.Context, chat.Target, secrets.Secret) error, ct chat.Target, key secrets.Secret, release func()) error {
	ok := false
	defer func() {
		if !ok {
			release()
		}
	}()
	err := call(ctx, ct, key)
	ok = true
	return err
}
