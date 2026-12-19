// SPDX-License-Identifier: Apache-2.0
package builtin

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/anthropic"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/gemini"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/openaicompat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func TestRegistryHasBuiltins(t *testing.T) {
	r := NewRegistry(config.Policy{})
	a, ok := r.For("openai-compat")
	require.True(t, ok)
	require.IsType(t, &openaicompat.Adapter{}, a)
	an, ok := r.For("anthropic")
	require.True(t, ok)
	require.IsType(t, &anthropic.Adapter{}, an)
	g, ok := r.For("gemini")
	require.True(t, ok)
	require.IsType(t, &gemini.Adapter{}, g)
	f, ok := r.For("fake")
	require.True(t, ok)
	require.IsType(t, &fake.Adapter{}, f)
}

func TestNewToolRegistryHasFakes(t *testing.T) {
	r := NewToolRegistry(config.Policy{})
	_, ok := r.Search("fake")
	require.True(t, ok)
	_, ok = r.Image("fake")
	require.True(t, ok)
	_, ok = r.Video("fake")
	require.True(t, ok)
}
