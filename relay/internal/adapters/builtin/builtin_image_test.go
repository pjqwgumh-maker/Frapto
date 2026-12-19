// SPDX-License-Identifier: Apache-2.0

package builtin

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func TestNewToolRegistryHasImageAdapters(t *testing.T) {
	r := NewToolRegistry(config.Policy{})
	for _, typ := range []string{"openai-image", "bfl", "stability", "imagen", "fake"} {
		_, ok := r.Image(typ)
		require.True(t, ok, typ)
	}
}

func TestImageTypesHaveDefaultBaseURLs(t *testing.T) {
	c := &config.Config{Providers: []config.Provider{{ID: "a", Type: "openai-image"}, {ID: "b", Type: "bfl"}, {ID: "c", Type: "stability"}, {ID: "d", Type: "imagen"}}}
	c.ApplyDefaults()
	want := []string{"https://api.openai.com", "https://api.bfl.ai", "https://api.stability.ai", "https://generativelanguage.googleapis.com"}
	for i, p := range c.Providers {
		require.Equal(t, want[i], p.BaseURL, p.Type)
	}
}
