// SPDX-License-Identifier: Apache-2.0

package config

import "sync/atomic"

// Store holds the current Config and allows lock-free reads and atomic swaps.
type Store struct {
	p atomic.Pointer[Config]
}

// NewStore returns a Store holding c.
func NewStore(c *Config) *Store {
	s := &Store{}
	s.p.Store(c)
	return s
}

// Current returns the active configuration.
func (s *Store) Current() *Config { return s.p.Load() }

// Swap atomically replaces the active configuration.
func (s *Store) Swap(c *Config) { s.p.Store(c) }
