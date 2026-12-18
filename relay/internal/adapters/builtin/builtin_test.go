// SPDX-License-Identifier: Apache-2.0
package builtin

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/openaicompat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func TestRegistryHasBuiltins(t *testing.T) {
	r := NewRegistry(config.Policy{})
	a, ok := r.For("openai-compat")
	require.True(t, ok)
	require.IsType(t, &openaicompat.Adapter{}, a)
	f, ok := r.For("fake")
	require.True(t, ok)
	require.IsType(t, &fake.Adapter{}, f)
}
