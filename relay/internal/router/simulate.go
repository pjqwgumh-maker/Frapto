// SPDX-License-Identifier: Apache-2.0
package router

import (
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// Reasons a PlannedAttempt was moved to the end of the plan.
const (
	ReasonCircuitOpen    = "circuit_open"
	ReasonNoAvailableKey = "no_available_key"
	ReasonKeysDisabled   = "all_keys_disabled"
)

// PlannedAttempt is one (target, key) pair in the order Do would try it now.
type PlannedAttempt struct {
	Target  string `json:"target"`
	KeyName string `json:"key_name"`         // the key Ref's Name, never its value
	Reason  string `json:"reason,omitempty"` // why it was moved last; "" if not
}

// Simulate returns the order in which Do would try targets and keys for model
// given the current key and circuit state. It makes no upstream calls,
// changes no state and does not apply the catalog capability filter (which
// depends on the request body).
func (r *Router) Simulate(c *config.Config, model string) ([]PlannedAttempt, error) {
	resn, err := Resolve(c, model)
	if err != nil {
		return nil, err
	}
	targets := resn.Targets
	if !resn.AllowFallback && len(targets) > 1 {
		targets = targets[:1]
	}
	var out []PlannedAttempt
	for _, pt := range buildPlan(c, targets, r.tr, r.br, r.rr.Load()) {
		if _, ok := r.reg.For(pt.provider.Type); !ok {
			continue
		}
		if pt.reason == ReasonKeysDisabled {
			out = append(out, PlannedAttempt{Target: pt.name, Reason: pt.reason})
			continue
		}
		for _, ref := range pt.keys {
			name := ""
			if ref != "" {
				pr, err := secrets.ParseRef(ref)
				if err != nil {
					continue
				}
				name = pr.Name
			}
			out = append(out, PlannedAttempt{Target: pt.name, KeyName: name, Reason: pt.reason})
		}
	}
	return out, nil
}
