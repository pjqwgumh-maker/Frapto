// SPDX-License-Identifier: Apache-2.0
package builtin

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/openaicompat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func TestRegistryHasOpenAICompat(t *testing.T) {
	r := NewRegistry(config.Policy{})
	a, ok := r.For("openai-compat")
	require.True(t, ok)
	require.IsType(t, &openaicompat.Adapter{}, a)
	_, ok = r.For("fake")
	require.False(t, ok)
	r.Register("fake", a)
	_, ok = r.For("fake")
	require.True(t, ok)
}
