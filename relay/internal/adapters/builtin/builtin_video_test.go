// SPDX-License-Identifier: Apache-2.0

package builtin

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func TestNewToolRegistryHasVideoAdapters(t *testing.T) {
	r := NewToolRegistry(config.Policy{})
	for _, typ := range []string{"luma", "veo", "fake"} {
		_, ok := r.Video(typ)
		require.True(t, ok, typ)
	}
}

func TestVideoTypesHaveDefaultBaseURLsAndCategory(t *testing.T) {
	c := &config.Config{Providers: []config.Provider{{ID: "a", Type: "luma"}, {ID: "b", Type: "veo"}}}
	c.ApplyDefaults()
	want := []string{"https://api.lumalabs.ai", "https://generativelanguage.googleapis.com"}
	for i, p := range c.Providers {
		require.Equal(t, want[i], p.BaseURL, p.Type)
		cat, ok := config.CategoryOf(p.Type)
		require.True(t, ok, p.Type)
		require.Equal(t, "video", cat, p.Type)
	}
}
