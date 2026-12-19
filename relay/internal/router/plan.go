// SPDX-License-Identifier: Apache-2.0
package router

import (
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// plannedTarget is one target with the keys to try on it, in order.
type plannedTarget struct {
	name     string // "provider/model"; just "provider" for a provider-only (tool) target
	target   config.Target
	provider *config.Provider
	model    string   // model name sent upstream (provider prefix removed)
	keys     []string // config key references; [""] for a keyless provider
	// forced marks a target placed last because its circuit is open or it has
	// no available key; it is tried without asking the breaker.
	forced bool
	// reason says why forced: ReasonCircuitOpen, ReasonNoAvailableKey or
	// ReasonKeysDisabled. In the last case keys is empty: the target is never
	// called, only recorded as skipped.
	reason string
}

func keyID(providerID, ref string) health.KeyID {
	return health.KeyID(providerID + "/" + ref)
}

// buildPlan orders targets and keys (spec §5.5). Keys are rotated
// round-robin, starting one further along per target. Targets with no
// available key go last and then try their cooling keys too. Targets whose
// circuit is open also go last (spec §5.5); they are never dropped.
//
// A key the operator disabled is removed first, before availability is
// judged, so no path (rotation, the forced round of cooling keys, fallback)
// can reach it. A provider whose keys are all disabled becomes a forced target
// with no keys at the very end, which the loop records without calling it.
func buildPlan(c *config.Config, targets []config.Target, tr *health.Tracker, br *health.Breaker, rr uint64) []plannedTarget {
	var ready, deferred, disabled []plannedTarget
	for i, t := range targets {
		name := t.Model
		pid, model, ok := strings.Cut(t.Model, "/")
		if t.Model == "" && t.Provider != "" { // provider-only target (tool routes)
			pid, model, ok, name = t.Provider, "", true, t.Provider
		}
		if !ok {
			continue
		}
		p, ok := c.Provider(pid)
		if !ok {
			continue
		}
		keys := p.Keys
		if len(keys) == 0 {
			keys = []string{""}
		}
		start := int((rr + uint64(i)) % uint64(len(keys)))
		rotated := append(append([]string(nil), keys[start:]...), keys[:start]...)
		var usable, avail []string // usable: not disabled; avail: usable and not cooling or invalid
		for _, k := range rotated {
			switch st, _ := tr.State(keyID(p.ID, k)); st {
			case health.StateDisabled:
			case health.StateOK:
				usable = append(usable, k)
				avail = append(avail, k)
			default:
				usable = append(usable, k)
			}
		}
		pt := plannedTarget{name: name, target: t, provider: p, model: model}
		if len(usable) == 0 { // every configured key is disabled (keyless providers have [""])
			pt.forced = true
			pt.reason = ReasonKeysDisabled
			disabled = append(disabled, pt)
			continue
		}
		if len(avail) == 0 {
			pt.keys = usable
			pt.forced = true
			pt.reason = ReasonNoAvailableKey
			deferred = append(deferred, pt)
			continue
		}
		pt.keys = avail
		if br.State(name) == health.BreakerOpen {
			pt.forced = true
			pt.reason = ReasonCircuitOpen
			deferred = append(deferred, pt)
			continue
		}
		ready = append(ready, pt)
	}
	return append(append(ready, deferred...), disabled...)
}

// filterTargets drops targets the catalog says cannot serve req (spec §5.5):
// tools requested but tools "no" or "partial"; image parts but no vision;
// estimated tokens above the context window. Models the catalog does not
// know pass. If nothing is left, the unfiltered targets are returned. It
// runs before buildPlan, so breaker and key ordering apply to the result.
func filterTargets(c *config.Config, targets []config.Target, cat *catalog.Catalog, req ir.ChatRequest) []config.Target {
	if cat == nil || len(targets) == 0 {
		return targets
	}
	wantTools := len(req.Tools) > 0 && string(req.Tools) != "null" && string(req.Tools) != "[]"
	wantVision := catalog.HasImages(req)
	need := catalog.EstimateTokens(req)
	var out []config.Target
	for _, t := range targets {
		pid, model, ok := strings.Cut(t.Model, "/")
		if !ok {
			out = append(out, t)
			continue
		}
		p, ok := c.Provider(pid)
		if !ok {
			out = append(out, t)
			continue
		}
		info, known := cat.Lookup(p.Type, model)
		if known {
			if wantTools && (info.Tools == "no" || info.Tools == "partial") {
				continue
			}
			if wantVision && !info.Vision {
				continue
			}
			if info.ContextWindow > 0 && need > info.ContextWindow {
				continue
			}
		}
		out = append(out, t)
	}
	if len(out) == 0 {
		return targets
	}
	return out
}
