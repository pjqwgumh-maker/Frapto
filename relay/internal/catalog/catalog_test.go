// SPDX-License-Identifier: Apache-2.0
package catalog

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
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

func TestToolPriceLookup(t *testing.T) {
	c := Embedded()
	p, ok := c.ToolPrice("fake", "anything", "search")
	require.True(t, ok)
	require.InDelta(t, 0.001, p.PerRequest, 1e-9)
	p, ok = c.ToolPrice("fake", "anything", "image")
	require.True(t, ok)
	require.InDelta(t, 0.01, p.PerImage, 1e-9)
	p, ok = c.ToolPrice("fake", "anything", "video")
	require.True(t, ok)
	require.InDelta(t, 0.10, p.PerVideoSecond, 1e-9)
	_, ok = c.ToolPrice("openai-image", "no-such-model", "image")
	require.False(t, ok)
	_, ok = c.ToolPrice("nope", "x", "image")
	require.False(t, ok)
	_, ok = c.ToolPrice("tavily", "x", "image") // a search price is not an image price
	require.False(t, ok)
	_, ok = c.ToolPrice("fake", "x", "chat")
	require.False(t, ok)
	var nilCat *Catalog
	_, ok = nilCat.ToolPrice("fake", "x", "search")
	require.False(t, ok)
	require.Empty(t, nilCat.ToolsAsOf())
	require.Contains(t, c.ToolsAsOf(), "ROUGH")
}

func TestToolPriceImageQuality(t *testing.T) {
	c := Embedded()
	base, ok := c.ToolPrice("openai-image", "gpt-image-1", "image")
	require.True(t, ok)
	for q, want := range map[string]float64{"low": 0.26, "medium": 1, "high": 4, "auto": 4, "": 4, "bogus": 4} {
		p, ok := c.ToolPrice("openai-image", "gpt-image-1", "image", q)
		require.True(t, ok, q)
		require.InDelta(t, base.PerImage*want, p.PerImage, 1e-9, q)
	}
	// no multiplier table: quality changes nothing
	p, _ := c.ToolPrice("bfl", "flux-pro-1.1", "image", "high")
	require.InDelta(t, 0.04, p.PerImage, 1e-9)
}

func TestToolPriceTable(t *testing.T) {
	c, err := FromJSON([]byte(`{"tools": {"as_of": "x",
	  "t": {"gpt-image-1": {"per_image": 1}, "gpt-image-1-mini": {"per_image": 2}, "m": {"per_image": 3}, "*": {"per_image": 9}, "z": {"per_request": 5}},
	  "s": {"a": {"per_request": 0.5}}}}`))
	require.NoError(t, err)
	require.Equal(t, "x", c.ToolsAsOf())
	cases := []struct {
		name, typ, model, cat string
		want                  float64
		ok                    bool
	}{
		{"exact", "t", "gpt-image-1", "image", 1, true},
		{"dash boundary matches", "t", "gpt-image-1-2025", "image", 1, true},
		{"digit is not a boundary", "t", "gpt-image-10", "image", 9, true}, // falls to *
		{"exact beats prefix", "t", "gpt-image-1-mini", "image", 2, true},
		{"longest prefix wins", "t", "gpt-image-1-mini-2025", "image", 2, true},
		{"at boundary", "t", "m@v2", "image", 3, true},
		{"prefix beats star", "t", "gpt-image-1-x", "image", 1, true},
		{"star fallback", "t", "other", "image", 9, true},
		{"zero field is unknown", "t", "z", "image", 0, false},
		{"missing type", "u", "x", "image", 0, false},
		{"no star no match", "s", "b", "search", 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p, ok := c.ToolPrice(tc.typ, tc.model, tc.cat)
			require.Equal(t, tc.ok, ok)
			if ok {
				require.InDelta(t, tc.want, p.PerImage, 1e-9)
			}
		})
	}
	p, ok := c.ToolPrice("t", "z", "search")
	require.True(t, ok)
	require.InDelta(t, 5, p.PerRequest, 1e-9)
}

func TestCatalogHasToolPricesForEveryToolType(t *testing.T) {
	c := Embedded()
	for _, typ := range []string{"tavily", "brave", "serper", "openai-image", "bfl", "stability", "imagen", "luma", "veo"} {
		cat, ok := config.CategoryOf(typ)
		require.True(t, ok, typ)
		require.NotEmpty(t, c.tools[typ], typ)
		for id := range c.tools[typ] {
			model := id
			if id == "*" {
				model = "any-model"
			}
			_, ok := c.ToolPrice(typ, model, cat)
			require.True(t, ok, typ+"/"+id)
		}
	}
}
