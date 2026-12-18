// SPDX-License-Identifier: Apache-2.0

// Package router resolves the requested model to targets and runs the
// fallback loop over providers and keys.
package router

import (
	"errors"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// ErrUnknownModel is returned when the model field matches nothing.
var ErrUnknownModel = errors.New("unknown model or route")

// AutoModel selects the default chat route.
const AutoModel = "frapto/auto"

const fallbackSuffix = "!fallback"

// Resolution is the outcome of resolving a model field.
type Resolution struct {
	Route         *config.Route // nil for a direct provider/model
	Targets       []config.Target
	AllowFallback bool
}

// Resolve maps a request's model field to targets (spec §5.2).
func Resolve(c *config.Config, model string) (Resolution, error) {
	if base, ok := strings.CutSuffix(model, fallbackSuffix); ok {
		res, err := resolve(c, base, false)
		if err != nil {
			return Resolution{}, err
		}
		if res.Route != nil {
			return Resolution{}, ErrUnknownModel
		}
		targets := append([]config.Target(nil), res.Targets...)
		if def, ok := c.Route(c.Defaults.Chat); ok {
			for _, t := range def.Targets {
				if !containsTarget(targets, t) {
					targets = append(targets, t)
				}
			}
		}
		return Resolution{Targets: targets, AllowFallback: true}, nil
	}
	return resolve(c, model, true)
}

func resolve(c *config.Config, model string, aliases bool) (Resolution, error) {
	routeRes := func(name string) (Resolution, error) {
		r, ok := c.Route(name)
		if !ok {
			return Resolution{}, ErrUnknownModel
		}
		return Resolution{Route: r, Targets: r.Targets, AllowFallback: true}, nil
	}
	switch {
	case model == "" || model == AutoModel:
		if c.Defaults.Chat == "" {
			return Resolution{}, ErrUnknownModel
		}
		return routeRes(c.Defaults.Chat)
	case strings.HasPrefix(model, "route:"):
		return routeRes(strings.TrimPrefix(model, "route:"))
	}
	if aliases {
		if to, ok := c.Aliases[model]; ok {
			return resolve(c, to, false)
		}
	}
	pid, m, ok := strings.Cut(model, "/")
	if !ok {
		return routeRes(model)
	}
	if pid == "" || m == "" {
		return Resolution{}, ErrUnknownModel
	}
	if _, ok := c.Provider(pid); !ok {
		return Resolution{}, ErrUnknownModel
	}
	return Resolution{Targets: []config.Target{{Model: model}}}, nil
}

func containsTarget(ts []config.Target, t config.Target) bool {
	for _, x := range ts {
		if x == t {
			return true
		}
	}
	return false
}
