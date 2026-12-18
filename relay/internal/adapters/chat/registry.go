// SPDX-License-Identifier: Apache-2.0
package chat

import "sync"

// Registry maps a provider type name to its Adapter.
type Registry struct {
	mu       sync.RWMutex
	adapters map[string]Adapter
}

// NewRegistry returns an empty registry. See package builtin for the
// registry pre-filled with the relay's own adapters.
func NewRegistry() *Registry { return &Registry{adapters: map[string]Adapter{}} }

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
