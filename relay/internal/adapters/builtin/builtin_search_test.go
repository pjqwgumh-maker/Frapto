// SPDX-License-Identifier: Apache-2.0

package builtin

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func TestNewToolRegistryHasSearchAdapters(t *testing.T) {
	r := NewToolRegistry(config.Policy{})
	for _, typ := range []string{"tavily", "brave", "serper"} {
		_, ok := r.Search(typ)
		require.True(t, ok, typ)
	}
}
