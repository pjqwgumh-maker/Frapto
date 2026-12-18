// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// testCatalog knows fake models: notools (tools "no"), partial (tools
// "partial"), novision, small (context 100), full (everything).
func testCatalog(t *testing.T) *catalog.Catalog {
	t.Helper()
	c, err := catalog.FromJSON([]byte(`{"fake":{
		"notools":  {"context_window":100000,"tools":"no","vision":true},
		"partial":  {"context_window":100000,"tools":"partial","vision":true},
		"novision": {"context_window":100000,"tools":"yes","vision":false},
		"small":    {"context_window":100,"tools":"yes","vision":true},
		"full":     {"context_window":100000,"tools":"yes","vision":true}}}`))
	require.NoError(t, err)
	return c
}

// filterEnv routes "main" over a/<m0>, b/<m1>, c/<m2>.
func filterEnv(t *testing.T, models ...string) *env {
	t.Helper()
	e := newEnv(t, nil, nil, func(c *config.Config) {
		var ts []config.Target
		for i, m := range models {
			ts = append(ts, config.Target{Model: string(rune('a'+i)) + "/" + m})
		}
		c.Routes[0].Targets = ts
	})
	e.r.SetCatalog(testCatalog(t))
	return e
}

func userMsg(t *testing.T, content any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(map[string]any{"role": "user", "content": content})
	require.NoError(t, err)
	return b
}

func TestFilterToolsExcludesNoTools(t *testing.T) {
	e := filterEnv(t, "notools", "partial", "full")
	r := ir.ChatRequest{Messages: []json.RawMessage{userMsg(t, "hi")}, Tools: json.RawMessage(`[{"type":"function","function":{"name":"f"}}]`)}
	res, err := e.r.Do(context.Background(), r)
	require.NoError(t, err)
	require.Equal(t, "c/full", res.Target)
	require.Equal(t, []string{"c/full"}, targets(res.Attempts))

	// Without tools nothing is filtered.
	res, err = e.r.Do(context.Background(), ir.ChatRequest{Messages: []json.RawMessage{userMsg(t, "hi")}})
	require.NoError(t, err)
	require.Equal(t, "a/notools", res.Target)
}

func TestFilterVision(t *testing.T) {
	e := filterEnv(t, "novision", "unknown-model", "full")
	r := ir.ChatRequest{Messages: []json.RawMessage{userMsg(t, []map[string]any{
		{"type": "text", "text": "what is this"},
		{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64,AAAA"}},
	})}}
	res, err := e.r.Do(context.Background(), r)
	require.NoError(t, err)
	require.Equal(t, "b/unknown-model", res.Target) // unknown models pass (optimistic)
}

func TestFilterContextWindow(t *testing.T) {
	e := filterEnv(t, "small", "full")
	r := ir.ChatRequest{Messages: []json.RawMessage{userMsg(t, strings.Repeat("x", 800))}} // ≈200 tokens
	res, err := e.r.Do(context.Background(), r)
	require.NoError(t, err)
	require.Equal(t, "b/full", res.Target)
}

func TestFilterFallsBackWhenEmpty(t *testing.T) {
	e := filterEnv(t, "notools", "partial")
	r := ir.ChatRequest{Messages: []json.RawMessage{userMsg(t, "hi")}, Tools: json.RawMessage(`[{"type":"function","function":{"name":"f"}}]`)}
	res, err := e.r.Do(context.Background(), r)
	require.NoError(t, err)
	require.Equal(t, "a/notools", res.Target) // unfiltered order
}
