// SPDX-License-Identifier: Apache-2.0

package tool

import "sync"

// Registry maps a provider type name to its adapter, per category.
type Registry struct {
	mu     sync.RWMutex
	search map[string]SearchAdapter
	image  map[string]ImageAdapter
	video  map[string]VideoAdapter
}

// NewRegistry returns an empty registry.
func NewRegistry() *Registry {
	return &Registry{search: map[string]SearchAdapter{}, image: map[string]ImageAdapter{}, video: map[string]VideoAdapter{}}
}

// RegisterSearch adds or replaces the search adapter for typ.
func (r *Registry) RegisterSearch(typ string, a SearchAdapter) { register(r, r.search, typ, a) }

// RegisterImage adds or replaces the image adapter for typ.
func (r *Registry) RegisterImage(typ string, a ImageAdapter) { register(r, r.image, typ, a) }

// RegisterVideo adds or replaces the video adapter for typ.
func (r *Registry) RegisterVideo(typ string, a VideoAdapter) { register(r, r.video, typ, a) }

// Search returns the search adapter for typ.
func (r *Registry) Search(typ string) (SearchAdapter, bool) { return lookup(r, r.search, typ) }

// Image returns the image adapter for typ.
func (r *Registry) Image(typ string) (ImageAdapter, bool) { return lookup(r, r.image, typ) }

// Video returns the video adapter for typ.
func (r *Registry) Video(typ string) (VideoAdapter, bool) { return lookup(r, r.video, typ) }

func register[A any](r *Registry, m map[string]A, typ string, a A) {
	r.mu.Lock()
	defer r.mu.Unlock()
	m[typ] = a
}

func lookup[A any](r *Registry, m map[string]A, typ string) (A, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	a, ok := m[typ]
	return a, ok
}
