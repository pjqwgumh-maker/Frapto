// SPDX-License-Identifier: Apache-2.0
package catalog

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

func TestEmbeddedCatalogParses(t *testing.T) {
	c := Embedded()
	for _, pt := range []string{"openai-compat", "anthropic", "gemini"} {
		require.NotEmpty(t, c.models[pt], pt)
		for id, m := range c.models[pt] {
			require.Positive(t, m.ContextWindow, id)
			require.Positive(t, m.InputUSDPerMTok, id)
			require.Positive(t, m.OutputUSDPerMTok, id)
			require.Contains(t, []string{"yes", "partial", "no", ""}, m.Tools, id)
		}
	}
	info, ok := c.Lookup("openai-compat", "llama-3.3-70b-versatile") // Groq
	require.True(t, ok)
	require.Equal(t, "yes", info.Tools)
}

func TestLookupPrefix(t *testing.T) {
	c, err := FromJSON([]byte(`{"_source":"test","anthropic":{
		"claude-sonnet-4":   {"context_window":200000,"input_usd_per_mtok":3,"output_usd_per_mtok":15},
		"claude-sonnet-4-5": {"context_window":200000,"input_usd_per_mtok":4,"output_usd_per_mtok":16}}}`))
	require.NoError(t, err)
	m, ok := c.Lookup("anthropic", "claude-sonnet-4-5-20250929")
	require.True(t, ok)
	require.Equal(t, "claude-sonnet-4-5", m.ID) // longest prefix wins
	require.InDelta(t, 4.0, m.InputUSDPerMTok, 1e-9)
	m, ok = c.Lookup("anthropic", "claude-sonnet-4")
	require.True(t, ok)
	require.Equal(t, "claude-sonnet-4", m.ID)
	_, ok = c.Lookup("anthropic", "claude-opus")
	require.False(t, ok)
	_, ok = c.Lookup("gemini", "claude-sonnet-4")
	require.False(t, ok)
	var nilCat *Catalog
	_, ok = nilCat.Lookup("anthropic", "claude-sonnet-4")
	require.False(t, ok)
}

func msg(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return b
}

func TestEstimateTokens(t *testing.T) {
	ja := ir.ChatRequest{
		Messages: []json.RawMessage{msg(t, map[string]any{"role": "user", "content": "日本語の文章を書いて"})},
		Extra:    map[string]json.RawMessage{"max_tokens": json.RawMessage("100")},
	}
	require.Equal(t, 110, EstimateTokens(ja))

	en := ir.ChatRequest{Messages: []json.RawMessage{
		msg(t, map[string]any{"role": "user", "content": []map[string]any{{"type": "text", "text": strings.Repeat("a", 40)}}}),
	}}
	require.Equal(t, 10, EstimateTokens(en))
}

func TestCostUSD(t *testing.T) {
	info := ModelInfo{InputUSDPerMTok: 3, OutputUSDPerMTok: 15}
	require.InDelta(t, 0.003+0.0075, CostUSD(info, 1000, 500), 1e-12)
	require.InDelta(t, 0.0, CostUSD(ModelInfo{}, 1000, 500), 1e-12)
}

func TestLookupPrefixNeedsSeparator(t *testing.T) {
	c, err := FromJSON([]byte(`{"_source":"test","openai-compat":{
		"gpt-4":       {"context_window":8192,"input_usd_per_mtok":30,"output_usd_per_mtok":60},
		"gpt-4-turbo": {"context_window":128000,"input_usd_per_mtok":10,"output_usd_per_mtok":30}}}`))
	require.NoError(t, err)
	_, ok := c.Lookup("openai-compat", "gpt-4o")
	require.False(t, ok, "gpt-4o must not match gpt-4")
	m, ok := c.Lookup("openai-compat", "gpt-4-turbo-2024")
	require.True(t, ok)
	require.Equal(t, "gpt-4-turbo", m.ID)
	m, ok = c.Lookup("openai-compat", "gpt-4@latest")
	require.True(t, ok)
	require.Equal(t, "gpt-4", m.ID)
}
