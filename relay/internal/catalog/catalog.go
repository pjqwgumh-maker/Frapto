// SPDX-License-Identifier: Apache-2.0

// Package catalog holds the embedded model catalog (context windows, prices
// and capabilities), model sync from providers, token estimates and cost.
package catalog

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

//go:embed catalog.json
var embeddedJSON []byte

// ModelInfo is what the catalog knows about one model.
type ModelInfo struct {
	ID               string  `json:"-"`
	ContextWindow    int     `json:"context_window"`
	InputUSDPerMTok  float64 `json:"input_usd_per_mtok"`
	OutputUSDPerMTok float64 `json:"output_usd_per_mtok"`
	Tools            string  `json:"tools"` // "yes" | "partial" | "no" | "" (unknown)
	Vision           bool    `json:"vision"`
	JSONSchema       bool    `json:"json_schema"`
}

// Catalog maps provider type → model ID (or ID prefix) → ModelInfo.
type Catalog struct {
	models map[string]map[string]ModelInfo
	tools  map[string]map[string]ToolPrice
	// toolsAsOf says when the tool prices were compiled.
	toolsAsOf string
}

// ToolPrice is the price of a search, image or video model in USD. Unused
// fields are zero.
//
// The table is ROUGH: it has one number per model and no size, resolution or
// duration dimension, and variants (a "-ultra" or high-quality model, larger
// images, audio) can cost more than the base entry. Callers that enforce cost
// caps must apply a safety margin. The only dimension modelled is image
// quality, via QualityMultiplier.
type ToolPrice struct {
	PerRequest     float64 `json:"per_request"`
	PerImage       float64 `json:"per_image"`
	PerVideoSecond float64 `json:"per_video_second"`
	// QualityMultiplier scales PerImage by quality (e.g. low, medium, high).
	QualityMultiplier map[string]float64 `json:"quality_multiplier,omitempty"`
}

// FromJSON parses a catalog document. Top-level keys starting with "_" are
// comments.
func FromJSON(b []byte) (*Catalog, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(b, &raw); err != nil {
		return nil, fmt.Errorf("parse catalog: %w", err)
	}
	c := &Catalog{models: map[string]map[string]ModelInfo{}, tools: map[string]map[string]ToolPrice{}}
	for pt, v := range raw {
		if strings.HasPrefix(pt, "_") {
			continue
		}
		if pt == "tools" {
			var ts map[string]json.RawMessage
			if err := json.Unmarshal(v, &ts); err != nil {
				return nil, fmt.Errorf("parse catalog tools: %w", err)
			}
			for tp, tv := range ts {
				if tp == "as_of" {
					if err := json.Unmarshal(tv, &c.toolsAsOf); err != nil {
						return nil, fmt.Errorf("parse catalog tools as_of: %w", err)
					}
					continue
				}
				var ps map[string]ToolPrice
				if err := json.Unmarshal(tv, &ps); err != nil {
					return nil, fmt.Errorf("parse catalog tools %q: %w", tp, err)
				}
				c.tools[tp] = ps
			}
			continue
		}
		var ms map[string]ModelInfo
		if err := json.Unmarshal(v, &ms); err != nil {
			return nil, fmt.Errorf("parse catalog %q: %w", pt, err)
		}
		for id, m := range ms {
			switch m.Tools {
			case "yes", "partial", "no", "":
			default:
				return nil, fmt.Errorf("catalog %s/%s: invalid tools %q", pt, id, m.Tools)
			}
			m.ID = id
			ms[id] = m
		}
		c.models[pt] = ms
	}
	return c, nil
}

// Embedded returns the catalog compiled into the binary.
func Embedded() *Catalog {
	c, err := FromJSON(embeddedJSON)
	if err != nil {
		panic(err) // covered by TestEmbeddedCatalogParses
	}
	return c
}

// Lookup finds model for providerType: an exact ID, else the longest catalog
// ID that is a prefix of model (dated snapshots such as
// "claude-sonnet-4-5-20250929"). A nil Catalog knows nothing.
func (c *Catalog) Lookup(providerType, model string) (ModelInfo, bool) {
	if c == nil {
		return ModelInfo{}, false
	}
	ms := c.models[providerType]
	model = strings.TrimPrefix(model, "models/")
	if m, ok := ms[model]; ok {
		return m, true
	}
	var best ModelInfo
	found := false
	for id, m := range ms {
		if prefixMatch(model, id) && len(id) > len(best.ID) {
			best, found = m, true
		}
	}
	return best, found
}

// ToolsAsOf describes when and how the tool prices were compiled (for the CLI
// and docs to show next to any estimate). It is empty for a nil Catalog.
func (c *Catalog) ToolsAsOf() string {
	if c == nil {
		return ""
	}
	return c.toolsAsOf
}

// ToolPrice finds the price of model for a provider type: an exact model, else
// the longest model ID that is a version prefix of it, else the type's "*"
// entry. category ("search", "image" or "video") selects the price field that
// must be positive; otherwise ok is false, so a search entry looked up as an
// image is unknown. For image prices an optional quality scales PerImage by
// the entry's QualityMultiplier: an unknown quality gets the highest
// multiplier (cost-safe); omitting quality leaves the base price. A nil
// Catalog knows nothing. See ToolPrice for the limits of this table.
func (c *Catalog) ToolPrice(providerType, model, category string, quality ...string) (ToolPrice, bool) {
	if c == nil {
		return ToolPrice{}, false
	}
	ps := c.tools[providerType]
	p, ok := ps[model]
	if !ok {
		bestLen := -1
		for id, cand := range ps {
			if id != "*" && prefixMatch(model, id) && len(id) > bestLen {
				p, bestLen, ok = cand, len(id), true
			}
		}
	}
	if !ok {
		p, ok = ps["*"]
	}
	if !ok {
		return ToolPrice{}, false
	}
	var field float64
	switch category {
	case "search":
		field = p.PerRequest
	case "image":
		field = p.PerImage
	case "video":
		field = p.PerVideoSecond
	}
	if field <= 0 {
		return ToolPrice{}, false
	}
	if category == "image" && len(quality) > 0 && len(p.QualityMultiplier) > 0 {
		m, known := p.QualityMultiplier[quality[0]]
		if !known {
			for _, v := range p.QualityMultiplier {
				m = max(m, v)
			}
		}
		p.PerImage *= m
	}
	return p, true
}

// CostUSD is the price of in prompt and out completion tokens.
func CostUSD(info ModelInfo, in, out int) float64 {
	return (float64(in)*info.InputUSDPerMTok + float64(out)*info.OutputUSDPerMTok) / 1e6
}

// EstimateTokens is a conservative, character-based estimate of the tokens a
// request needs: its prompt text (each non-ASCII character ≈ 1 token, four
// ASCII characters ≈ 1 token), tool definitions, and the requested
// max_tokens (or max_completion_tokens).
func EstimateTokens(req ir.ChatRequest) int {
	var ascii, other int
	count := func(s string) {
		for _, r := range s {
			if r < utf8.RuneSelf {
				ascii++
			} else {
				other++
			}
		}
	}
	for _, raw := range req.Messages {
		var m struct {
			Content   json.RawMessage `json:"content"`
			ToolCalls []struct {
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		}
		if json.Unmarshal(raw, &m) != nil {
			count(string(raw))
			continue
		}
		var s string
		var parts []struct {
			Text string `json:"text"`
		}
		switch {
		case json.Unmarshal(m.Content, &s) == nil:
			count(s)
		case json.Unmarshal(m.Content, &parts) == nil:
			for _, p := range parts {
				count(p.Text)
			}
		}
		for _, tc := range m.ToolCalls {
			count(tc.Function.Name)
			count(tc.Function.Arguments)
		}
	}
	ascii += len(req.Tools)
	n := other + (ascii+3)/4
	for _, k := range []string{"max_tokens", "max_completion_tokens"} {
		var mt int
		if v, ok := req.Extra[k]; ok && json.Unmarshal(v, &mt) == nil && mt > 0 {
			return n + mt
		}
	}
	return n
}

// HasImages reports whether any message has an image content part.
func HasImages(req ir.ChatRequest) bool {
	for _, raw := range req.Messages {
		var m struct {
			Content []struct {
				Type string `json:"type"`
			} `json:"content"`
		}
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		for _, p := range m.Content {
			if p.Type == "image_url" {
				return true
			}
		}
	}
	return false
}

// prefixMatch reports whether id is a prefix of model that ends at a version
// separator: "gpt-4-turbo-2024" matches "gpt-4-turbo", "gpt-4o" not "gpt-4".
func prefixMatch(model, id string) bool {
	if !strings.HasPrefix(model, id) {
		return false
	}
	rest := model[len(id):]
	return rest == "" || rest[0] == '-' || rest[0] == '@'
}
