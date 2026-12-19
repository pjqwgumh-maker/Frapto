// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"time"
)

// UsageRow is the token total for one day, provider and model.
type UsageRow struct {
	Day                            string
	Provider, Model                string
	PromptTokens, CompletionTokens int
	CostUSD                        float64
	// Tool marks search, image and video spend (no tokens); false is chat usage.
	Tool bool
}

// UsageDaily returns usage_daily rows for days on or after since (UTC),
// ordered by day, provider and model.
func (s *Store) UsageDaily(ctx context.Context, since time.Time) ([]UsageRow, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT day, provider, model, prompt_tokens, completion_tokens, cost_usd, tool
		FROM usage_daily WHERE day >= ? ORDER BY day, provider, model`, since.UTC().Format("2006-01-02"))
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []UsageRow
	for rows.Next() {
		var u UsageRow
		if err := rows.Scan(&u.Day, &u.Provider, &u.Model, &u.PromptTokens, &u.CompletionTokens, &u.CostUSD, &u.Tool); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}
