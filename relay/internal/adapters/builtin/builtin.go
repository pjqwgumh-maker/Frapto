// SPDX-License-Identifier: Apache-2.0

// Package builtin wires the relay's own chat adapters into a registry.
package builtin

import (
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/anthropic"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/gemini"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/openaicompat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// NewRegistry returns a registry holding every builtin adapter.
func NewRegistry(p config.Policy) *chat.Registry {
	r := chat.NewRegistry()
	r.Register(openaicompat.ProviderType, openaicompat.New(p))
	r.Register(anthropic.ProviderType, anthropic.New(p))
	r.Register(gemini.ProviderType, gemini.New(p))
	r.Register(fake.ProviderType, fake.New(p))
	return r
}
