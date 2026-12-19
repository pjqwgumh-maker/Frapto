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
	reason string // why forced: ReasonCircuitOpen or ReasonNoAvailableKey
}

func keyID(providerID, ref string) health.KeyID {
	return health.KeyID(providerID + "/" + ref)
}

// buildPlan orders targets and keys (spec §5.5). Keys are rotated
// round-robin, starting one further along per target. Targets with no
// available key go last and then try their cooling keys too. Targets whose
// circuit is open also go last (spec §5.5); they are never dropped.
func buildPlan(c *config.Config, targets []config.Target, tr *health.Tracker, br *health.Breaker, rr uint64) []plannedTarget {
	var ready, deferred []plannedTarget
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
		var avail []string
		for _, k := range rotated {
			if tr.Available(keyID(p.ID, k)) {
				avail = append(avail, k)
			}
		}
		pt := plannedTarget{name: name, target: t, provider: p, model: model}
		if len(avail) == 0 {
			pt.keys = rotated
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
	return append(ready, deferred...)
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
