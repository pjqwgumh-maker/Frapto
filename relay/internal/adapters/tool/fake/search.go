// SPDX-License-Identifier: Apache-2.0

package fake

import (
	"context"
	"fmt"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// SearchAdapter is the scripted fake search adapter.
type SearchAdapter struct{ c *counter }

// NewSearch returns a fake search adapter.
func NewSearch() *SearchAdapter { return &SearchAdapter{c: newCounter()} }

// Calls returns how many searches the provider with the given ID received.
func (a *SearchAdapter) Calls(providerID string) int { return a.c.count(providerID) }

// Search returns three fixed results that never echo the query.
func (a *SearchAdapter) Search(ctx context.Context, t chat.Target, _ secrets.Secret, req tool.SearchRequest) ([]tool.SearchResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := run(ctx, a.c.next(t.Provider.ID, script(t.Provider), "ok")); err != nil {
		return nil, err
	}
	n := 3
	if req.MaxResults > 0 && req.MaxResults < n {
		n = req.MaxResults
	}
	out := make([]tool.SearchResult, 0, n)
	for i := 1; i <= n; i++ {
		r := tool.SearchResult{
			Title:   fmt.Sprintf("fake result %d", i),
			URL:     fmt.Sprintf("https://example.invalid/%d", i),
			Snippet: fmt.Sprintf("fake snippet %d", i),
		}
		if req.IncludeContent {
			c := fmt.Sprintf("fake content %d", i)
			r.Content = &c
		}
		out = append(out, r)
	}
	return out, nil
}
