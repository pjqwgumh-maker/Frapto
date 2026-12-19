// SPDX-License-Identifier: Apache-2.0
package jobs

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
)

// clamped bills 4..8 seconds whatever is asked for.
type clamped struct{ *toolfake.VideoAdapter }

func (clamped) EffectiveDuration(sec int) int { return min(max(sec, 4), 8) }

// The job's est_cost_usd (and what is committed to the ledger) is the price of
// the duration the adapter bills, not of the one requested.
func TestJobEstimateUsesEffectiveDuration(t *testing.T) {
	e := newEnv(t, envOpt{video: func(f *toolfake.VideoAdapter) tool.VideoAdapter { return clamped{f} }})
	p, ok := catalog.Embedded().ToolPrice("fake", "m", "video")
	require.True(t, ok)
	r, err := e.m.Submit(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 1}, 0)
	require.NoError(t, err)
	require.InDelta(t, cost.EstimateVideo(p, 4).USD, r.Job.EstCostUSD, 1e-12)
	spent, err := e.st.SpentToday(context.Background(), e.clk.Now(), "", "")
	require.NoError(t, err)
	require.InDelta(t, r.Job.EstCostUSD, spent, 1e-9)
}
