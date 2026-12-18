// SPDX-License-Identifier: Apache-2.0
package chat

import (
	"sync"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// Registry maps a provider type name to its Adapter.
type Registry struct {
	mu       sync.RWMutex
	adapters map[string]Adapter
}

var (
	builtinMu sync.Mutex
	builtins  = map[string]func(config.Policy) Adapter{}
)

// RegisterBuiltin records a constructor that NewRegistry instantiates. Adapter
// packages call it from init (adapter packages import this one, so the
// registry cannot import them directly without an import cycle).
func RegisterBuiltin(providerType string, f func(config.Policy) Adapter) {
	builtinMu.Lock()
	defer builtinMu.Unlock()
	builtins[providerType] = f
}

// NewRegistry builds a registry holding every builtin adapter (openai-compat).
func NewRegistry(p config.Policy) *Registry {
	r := &Registry{adapters: map[string]Adapter{}}
	builtinMu.Lock()
	defer builtinMu.Unlock()
	for name, f := range builtins {
		r.adapters[name] = f(p)
	}
	return r
}

// Register adds or replaces the adapter for providerType.
func (r *Registry) Register(providerType string, a Adapter) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.adapters[providerType] = a
}

// For returns the adapter for providerType.
func (r *Registry) For(providerType string) (Adapter, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	a, ok := r.adapters[providerType]
	return a, ok
}
