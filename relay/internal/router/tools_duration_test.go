// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// rounderVideo is a fake video adapter that bills a different duration than
// asked for: the request clamped to 4..8 seconds.
type rounderVideo struct {
	*toolfake.VideoAdapter
	mu        sync.Mutex
	submitted map[string]int // duration the adapter really used, by provider
}

func (r *rounderVideo) EffectiveDuration(sec int) int { return min(max(sec, 4), 8) }

func (r *rounderVideo) Submit(ctx context.Context, t chat.Target, k secrets.Secret, req tool.VideoRequest) (string, error) {
	r.mu.Lock()
	r.submitted[t.Provider.ID] = r.EffectiveDuration(req.DurationSec)
	r.mu.Unlock()
	return r.VideoAdapter.Submit(ctx, t, k, req)
}

func newRounderEnv(t *testing.T, scripts map[string][]string, mut func(*config.Config)) (*toolEnv, *rounderVideo) {
	e := newToolEnv(t, scripts, mut)
	rv := &rounderVideo{VideoAdapter: e.video, submitted: map[string]int{}}
	reg := tool.NewRegistry()
	reg.RegisterVideo("fake", rv)
	e.r.SetTools(reg, e.led)
	return e, rv
}

func videoPrice(t *testing.T, sec int) float64 {
	p, ok := catalog.Embedded().ToolPrice("fake", "m", "video")
	require.True(t, ok)
	return cost.EstimateVideo(p, sec).USD
}

func TestVideoReservationPricedWithEffectiveDuration(t *testing.T) {
	e, rv := newRounderEnv(t, nil, nil)
	res, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 1}, 0)
	require.NoError(t, err)
	defer res.Reservation.Release()
	// 1 s is billed as 4 s: the hold and the job's est_cost_usd are the 4 s price.
	require.InDelta(t, videoPrice(t, 4), res.Reservation.Held(), 1e-12)
	require.Greater(t, res.Reservation.Held(), videoPrice(t, 1))
	require.Equal(t, 4, rv.submitted["v1"])
}

func TestVideoCapRefusesWhenEffectivePriceExceedsIt(t *testing.T) {
	// The cap admits the requested 1 s but not the 4 s the adapter will bill.
	limit := (videoPrice(t, 1) + videoPrice(t, 4)) / 2
	e, _ := newRounderEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = limit })
	_, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 1}, 0)
	var cr *CostRefusedError
	require.ErrorAs(t, err, &cr)
	require.Equal(t, cost.CostCapExceeded, cr.Reason)
	require.Equal(t, 0, e.video.Submits("v1")+e.video.Submits("v2"))

	// The request's own cap behaves the same way.
	e, _ = newRounderEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 1000 })
	_, err = e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 1}, limit)
	require.ErrorAs(t, err, &cr)
	require.Equal(t, cost.CostCapExceeded, cr.Reason)
}

func TestVideoOverEstimateWhenAdapterClampsDown(t *testing.T) {
	// 300 s is billed as the adapter's maximum (8 s), not 300 s.
	e, rv := newRounderEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = videoPrice(t, 8) * 1.01 })
	res, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 300}, 0)
	require.NoError(t, err, "priced at the 8 s the adapter bills, so the cap admits it")
	defer res.Reservation.Release()
	require.InDelta(t, videoPrice(t, 8), res.Reservation.Held(), 1e-12)
	require.Equal(t, 8, rv.submitted["v1"])
}

func TestVideoWithoutRounderIsPricedAsRequested(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	res, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	require.NoError(t, err)
	defer res.Reservation.Release()
	require.InDelta(t, videoPrice(t, 5), res.Reservation.Held(), 1e-12)
}

func TestEstimateVideoMatchesSubmitPricePerTarget(t *testing.T) {
	e, rv := newRounderEnv(t, nil, nil)
	est, err := e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 1}, 0)
	require.NoError(t, err)
	require.NotEmpty(t, est.Targets)
	for _, tg := range est.Targets {
		require.True(t, tg.Known)
		require.Equal(t, 4, tg.DurationSec, "the clamp the adapter applies is visible in the estimate")
		require.InDelta(t, videoPrice(t, 4), tg.USD, 1e-12)
		require.Equal(t, cost.ReasonNone, tg.Excluded)
	}
	// The same request submitted reserves exactly the estimated amount.
	res, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 1}, 0)
	require.NoError(t, err)
	defer res.Reservation.Release()
	require.InDelta(t, est.Targets[0].USD, res.Reservation.Held(), 1e-12)
	// The estimate itself billed nothing: one submit (the real one), none for the estimate.
	require.Equal(t, 1, e.video.Submits("v1")+e.video.Submits("v2"))
	require.Len(t, rv.submitted, 1)
}

func TestEstimateVideoHasNoSideEffects(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 1 })
	for i := 0; i < 10; i++ { // reservations would exhaust the 1 USD budget quickly
		_, err := e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
		require.NoError(t, err)
	}
	require.Equal(t, 0, e.video.Submits("v1")+e.video.Submits("v2"))
	res, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	require.NoError(t, err, "no hold was left behind by the estimates")
	res.Reservation.Release()
}

func TestEstimateVideoCostRefusal(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 0.2 })
	_, err := e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	var cr *CostRefusedError
	require.ErrorAs(t, err, &cr)
	require.Equal(t, cost.DailyBudgetExceeded, cr.Reason)

	// A partial exclusion still returns the estimate, marking the excluded target.
	e = newToolEnv(t, nil, func(c *config.Config) {
		for i := range c.Routes {
			if c.Routes[i].Category == "video" && len(c.Routes[i].Targets) > 0 {
				c.Routes[i].Targets[0].MaxDailyUSD = 0.01
			}
		}
	})
	est, err := e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	require.NoError(t, err)
	var excluded, admitted int
	for _, tg := range est.Targets {
		if tg.Excluded != cost.ReasonNone {
			excluded++
		} else {
			admitted++
		}
	}
	require.Equal(t, 1, excluded)
	require.GreaterOrEqual(t, admitted, 1)
}

func TestEstimateVideoUnknownRouteAndNotConfigured(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	_, err := e.r.EstimateVideo(context.Background(), "nope/x", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	require.ErrorIs(t, err, ErrUnknownModel)
	e.r.SetTools(nil, nil)
	_, err = e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	require.ErrorIs(t, err, ErrToolsNotConfigured)
}

func TestEstimateVideoAllExcludedWithNoAdapterTargetIsRefused(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) {
		c.Policy.DailyBudgetUSD = 0.2
		c.Providers = append(c.Providers, config.Provider{ID: "lu", Type: "luma", Keys: []string{"env:K1"}})
		for i := range c.Routes {
			if c.Routes[i].Name == "vid" {
				c.Routes[i].Targets = append(c.Routes[i].Targets, config.Target{Model: "lu/ray-2"})
			}
		}
	})
	_, err := e.r.EstimateVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	var cr *CostRefusedError
	require.ErrorAs(t, err, &cr, "the fake targets are cost-excluded; the luma target has no adapter in this registry")
	require.Equal(t, cost.DailyBudgetExceeded, cr.Reason)
}
