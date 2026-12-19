// SPDX-License-Identifier: Apache-2.0

package cost

import (
	"context"
	"errors"
	"math"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

type fakeSpend struct {
	mu   sync.Mutex
	rows map[string]float64 // day|provider|model
	err  error
}

func newSpend() *fakeSpend { return &fakeSpend{rows: map[string]float64{}} }

func key(day time.Time, p, m string) string {
	return day.UTC().Format("2006-01-02") + "|" + p + "|" + m
}

func (f *fakeSpend) SpentToday(_ context.Context, day time.Time, provider, model string) (float64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return 0, f.err
	}
	var sum float64
	for k, v := range f.rows {
		var d, p, m string
		parts := splitKey(k)
		d, p, m = parts[0], parts[1], parts[2]
		if d != day.UTC().Format("2006-01-02") || (provider != "" && p != provider) || (model != "" && m != model) {
			continue
		}
		sum += v
	}
	return sum, nil
}

func (f *fakeSpend) AddToolUsage(_ context.Context, day time.Time, provider, model string, usd float64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows[key(day, provider, model)] += usd
	return nil
}

func splitKey(k string) [3]string {
	var out [3]string
	i := 0
	cur := ""
	for _, r := range k {
		if r == '|' && i < 2 {
			out[i] = cur
			cur = ""
			i++
			continue
		}
		cur += string(r)
	}
	out[2] = cur
	return out
}

var fixedNow = time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)

func clock(t *time.Time) func() time.Time { return func() time.Time { return *t } }

func fakePrice(t *testing.T, category string, quality ...string) catalog.ToolPrice {
	t.Helper()
	c := catalog.Embedded()
	p, ok := c.ToolPrice("fake", "any", category, quality...)
	require.True(t, ok)
	return p
}

func TestEstimates(t *testing.T) {
	m := SafetyMargin
	require.InDelta(t, 0.001*m, EstimateSearch(fakePrice(t, "search")).USD, 1e-12)
	require.InDelta(t, 0.04*m, EstimateImage(fakePrice(t, "image"), 4).USD, 1e-12)
	require.InDelta(t, 0.50*m, EstimateVideo(fakePrice(t, "video"), 5).USD, 1e-12)
	require.True(t, EstimateSearch(fakePrice(t, "search")).Known)
}

func TestEstimateUnknownPrice(t *testing.T) {
	require.False(t, EstimateSearch(catalog.ToolPrice{}).Known)
	require.False(t, EstimateImage(catalog.ToolPrice{}, 1).Known)
	require.False(t, EstimateVideo(catalog.ToolPrice{}, 5).Known)
	// an unusable duration cannot be priced either
	require.False(t, EstimateVideo(fakePrice(t, "video"), 0).Known)
}

func TestImageEstimateAccountsForSizeAndCount(t *testing.T) {
	p := fakePrice(t, "image")
	base := EstimateImage(p, 1).USD
	require.InDelta(t, 4*base, EstimateImage(p, 4).USD, 1e-12)
	require.InDelta(t, base, EstimateImageSized(p, 1, 1024, 1024).USD, 1e-12)
	// larger than the 1024x1024 baseline costs proportionally more
	require.InDelta(t, 4*base, EstimateImageSized(p, 1, 2048, 2048).USD, 1e-12)
	// smaller never lowers the estimate (cost-safe)
	require.InDelta(t, base, EstimateImageSized(p, 1, 512, 512).USD, 1e-12)
	// unknown or absurd size is treated at the cap, not ignored
	require.GreaterOrEqual(t, EstimateImageSized(p, 1, 0, 0).USD, base)
}

func TestVideoEstimateRoundsSecondsUp(t *testing.T) {
	p := fakePrice(t, "video")
	require.InDelta(t, EstimateVideo(p, 5).USD, EstimateVideoSeconds(p, 4.2).USD, 1e-12)
	require.InDelta(t, EstimateVideo(p, 5).USD, EstimateVideoSeconds(p, 5).USD, 1e-12)
	require.False(t, EstimateVideoSeconds(p, 0).Known)
	require.False(t, EstimateVideoSeconds(p, -1).Known)
}

func TestQualityMultiplierCarriesIntoEstimate(t *testing.T) {
	c := catalog.Embedded()
	low, ok := c.ToolPrice("openai-image", "gpt-image-1", "image", "low")
	require.True(t, ok)
	high, ok := c.ToolPrice("openai-image", "gpt-image-1", "image", "high")
	require.True(t, ok)
	require.Greater(t, EstimateImage(high, 1).USD, EstimateImage(low, 1).USD)
}

func ledger(s *fakeSpend, now *time.Time) *Ledger { return NewLedger(s, clock(now)) }

func est(usd float64) Estimate { return Estimate{USD: usd, Known: true} }

func TestCheckPerJobCap(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	pol := config.Policy{MaxCostUSDPerJob: 0.30}
	e := EstimateVideo(fakePrice(t, "video"), 5)
	require.Equal(t, Reason("cost_cap_exceeded"), l.Check(context.Background(), pol, config.Target{}, "p", "m", e, 0))
	require.Equal(t, Reason(""), l.Check(context.Background(), pol, config.Target{}, "p", "m", est(0.30), 0))
}

func TestRequestCapOnlyLowers(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	ctx := context.Background()
	pol := config.Policy{MaxCostUSDPerJob: 1.0}
	require.Equal(t, Reason("cost_cap_exceeded"), l.Check(ctx, pol, config.Target{}, "p", "m", est(1.5), 2.0), "request cannot raise policy cap")
	require.Equal(t, Reason("cost_cap_exceeded"), l.Check(ctx, pol, config.Target{}, "p", "m", est(0.6), 0.5), "request lowers cap")
	require.Equal(t, Reason(""), l.Check(ctx, pol, config.Target{}, "p", "m", est(0.9), 2.0))
	// no policy cap: request cap applies alone
	require.Equal(t, Reason("cost_cap_exceeded"), l.Check(ctx, config.Policy{}, config.Target{}, "p", "m", est(0.6), 0.5))
}

func TestPriceUnknownExcludedOnlyWhenCapped(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	ctx := context.Background()
	unk := Estimate{}
	require.Equal(t, Reason(""), l.Check(ctx, config.Policy{}, config.Target{}, "p", "m", unk, 0))
	require.Equal(t, Reason("price_unknown"), l.Check(ctx, config.Policy{MaxCostUSDPerJob: 1}, config.Target{}, "p", "m", unk, 0))
	require.Equal(t, Reason("price_unknown"), l.Check(ctx, config.Policy{}, config.Target{}, "p", "m", unk, 1))
	require.Equal(t, Reason("price_unknown"), l.Check(ctx, config.Policy{DailyBudgetUSD: 1}, config.Target{}, "p", "m", unk, 0))
	require.Equal(t, Reason("price_unknown"), l.Check(ctx, config.Policy{}, config.Target{MaxDailyUSD: 1}, "p", "m", unk, 0))
}

func TestDailyBudgetPerTargetAndGlobal(t *testing.T) {
	now := fixedNow
	s := newSpend()
	ctx := context.Background()
	require.NoError(t, s.AddToolUsage(ctx, now, "a", "m1", 0.8))
	require.NoError(t, s.AddToolUsage(ctx, now, "b", "m2", 0.8))
	l := ledger(s, &now)

	// per target: a/m1 has 0.8 spent, cap 1.0
	tgt := config.Target{MaxDailyUSD: 1.0}
	require.Equal(t, Reason("daily_budget_exceeded"), l.Check(ctx, config.Policy{}, tgt, "a", "m1", est(0.3), 0))
	require.Equal(t, Reason(""), l.Check(ctx, config.Policy{}, tgt, "a", "m1", est(0.2), 0))
	require.Equal(t, Reason(""), l.Check(ctx, config.Policy{}, tgt, "c", "m3", est(0.3), 0), "other target unaffected")

	// global: 1.6 spent across providers, budget 2.0
	pol := config.Policy{DailyBudgetUSD: 2.0}
	require.Equal(t, Reason("daily_budget_exceeded"), l.Check(ctx, pol, config.Target{}, "c", "m3", est(0.5), 0))
	require.Equal(t, Reason(""), l.Check(ctx, pol, config.Target{}, "c", "m3", est(0.4), 0))
}

func TestSpendErrorFailsClosed(t *testing.T) {
	now := fixedNow
	s := newSpend()
	s.err = errors.New("db down")
	l := ledger(s, &now)
	require.Equal(t, Reason("daily_budget_exceeded"), l.Check(context.Background(), config.Policy{DailyBudgetUSD: 5}, config.Target{}, "a", "m", est(0.1), 0))
	// no daily limit: the store is not consulted
	require.Equal(t, Reason(""), l.Check(context.Background(), config.Policy{}, config.Target{}, "a", "m", est(0.1), 0))
}

func TestConcurrentReservationsRespectBudget(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	pol := config.Policy{DailyBudgetUSD: 1.0}
	var ok atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			r, reason := l.Reserve(context.Background(), pol, config.Target{}, "a", "m", est(0.6), 0)
			if reason == "" {
				require.NotNil(t, r)
				ok.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	require.EqualValues(t, 1, ok.Load())
}

func TestConcurrentReservationsRespectTargetBudget(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	tgt := config.Target{MaxDailyUSD: 1.0}
	var ok atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, reason := l.Reserve(context.Background(), config.Policy{}, tgt, "a", "m", est(0.6), 0); reason == "" {
				ok.Add(1)
			}
		}()
	}
	wg.Wait()
	require.EqualValues(t, 1, ok.Load())
}

func TestConcurrentCommitAndReserveNeverOversell(t *testing.T) {
	// Budget fits exactly 5 of 0.2; 30 goroutines reserve and commit.
	now := fixedNow
	s := newSpend()
	l := ledger(s, &now)
	pol := config.Policy{DailyBudgetUSD: 1.0}
	var ok atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 30; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, reason := l.Reserve(context.Background(), pol, config.Target{}, "a", "m", est(0.2), 0)
			if reason != "" {
				return
			}
			ok.Add(1)
			require.NoError(t, r.Commit(0.2))
		}()
	}
	wg.Wait()
	require.LessOrEqual(t, ok.Load(), int32(5))
	spent, err := s.SpentToday(context.Background(), now, "", "")
	require.NoError(t, err)
	require.LessOrEqual(t, spent, 1.0+1e-9)
}

func TestReleaseFreesReservation(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	pol := config.Policy{DailyBudgetUSD: 1.0}
	ctx := context.Background()
	r, reason := l.Reserve(ctx, pol, config.Target{}, "a", "m", est(0.6), 0)
	require.Empty(t, reason)
	_, reason = l.Reserve(ctx, pol, config.Target{}, "a", "m", est(0.6), 0)
	require.Equal(t, Reason("daily_budget_exceeded"), reason)
	r.Release()
	r2, reason := l.Reserve(ctx, pol, config.Target{}, "a", "m", est(0.6), 0)
	require.Empty(t, reason)
	require.NotNil(t, r2)
}

func TestSettleExactlyOnce(t *testing.T) {
	now := fixedNow
	s := newSpend()
	l := ledger(s, &now)
	pol := config.Policy{DailyBudgetUSD: 10}
	ctx := context.Background()

	r, _ := l.Reserve(ctx, pol, config.Target{}, "a", "m", est(0.5), 0)
	require.NoError(t, r.Commit(0.5))
	require.NoError(t, r.Commit(0.5)) // second settle is a no-op
	r.Release()                       // so is a release after commit
	spent, _ := s.SpentToday(ctx, now, "a", "m")
	require.InDelta(t, 0.5, spent, 1e-12)

	r2, _ := l.Reserve(ctx, pol, config.Target{}, "a", "m", est(0.5), 0)
	r2.Release()
	require.NoError(t, r2.Commit(0.5)) // commit after release writes nothing
	spent, _ = s.SpentToday(ctx, now, "a", "m")
	require.InDelta(t, 0.5, spent, 1e-12)

	// reservations are fully released: nothing left held
	l.mu.Lock()
	require.Empty(t, l.byTarget)
	require.Zero(t, l.total)
	l.mu.Unlock()
}

func TestConcurrentSettleCountsOnce(t *testing.T) {
	now := fixedNow
	s := newSpend()
	l := ledger(s, &now)
	r, _ := l.Reserve(context.Background(), config.Policy{}, config.Target{}, "a", "m", est(0.5), 0)
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(2)
		go func() { defer wg.Done(); _ = r.Commit(0.5) }()
		go func() { defer wg.Done(); r.Release() }()
	}
	wg.Wait()
	spent, _ := s.SpentToday(context.Background(), now, "a", "m")
	require.True(t, spent == 0 || spent == 0.5, "spent %v", spent)
}

func TestCommitSurvivesCancelledContext(t *testing.T) {
	now := fixedNow
	s := newSpend()
	l := ledger(s, &now)
	ctx, cancel := context.WithCancel(context.Background())
	r, _ := l.Reserve(ctx, config.Policy{}, config.Target{}, "a", "m", est(0.5), 0)
	cancel()
	require.NoError(t, r.Commit(0.5))
	spent, _ := s.SpentToday(context.Background(), now, "a", "m")
	require.InDelta(t, 0.5, spent, 1e-12)
}

func TestCommitChargesReservationDay(t *testing.T) {
	now := time.Date(2026, 12, 19, 23, 59, 59, 0, time.UTC)
	s := newSpend()
	l := ledger(s, &now)
	r, _ := l.Reserve(context.Background(), config.Policy{}, config.Target{}, "a", "m", est(0.5), 0)
	now = now.Add(2 * time.Second)
	require.NoError(t, r.Commit(0.5))
	spent, _ := s.SpentToday(context.Background(), time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC), "a", "m")
	require.InDelta(t, 0.5, spent, 1e-12)
}

func TestBudgetResetsAtUTCMidnight(t *testing.T) {
	now := time.Date(2026, 12, 19, 23, 59, 0, 0, time.FixedZone("x", 9*3600)) // 14:59 UTC
	s := newSpend()
	l := ledger(s, &now)
	pol := config.Policy{DailyBudgetUSD: 1.0}
	ctx := context.Background()
	r, reason := l.Reserve(ctx, pol, config.Target{}, "a", "m", est(0.9), 0)
	require.Empty(t, reason)
	require.NoError(t, r.Commit(0.9))
	require.Equal(t, Reason("daily_budget_exceeded"), l.Check(ctx, pol, config.Target{}, "a", "m", est(0.2), 0))

	now = time.Date(2026, 12, 20, 0, 0, 1, 0, time.UTC)
	require.Equal(t, Reason(""), l.Check(ctx, pol, config.Target{}, "a", "m", est(0.2), 0))
}

func TestNilReservationIsSafe(t *testing.T) {
	var r *Reservation
	r.Release()
	require.NoError(t, r.Commit(1))
}

func TestRequestCapNaNInfNegative(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	ctx := context.Background()
	nan, inf := math.NaN(), math.Inf(1)
	big := est(5.0)

	// with a policy cap of 1.0: NaN is ignored, so the policy cap still bites
	pol := config.Policy{MaxCostUSDPerJob: 1.0}
	for _, c := range []float64{nan, inf, math.Inf(-1), 0, -1} {
		require.Equal(t, CostCapExceeded, l.Check(ctx, pol, config.Target{}, "p", "m", big, c), "cap %v", c)
		require.Equal(t, ReasonNone, l.Check(ctx, pol, config.Target{}, "p", "m", est(0.5), c), "cap %v", c)
	}
	// without a policy cap: NaN fails closed; Inf imposes nothing; <=0 means no request cap
	require.Equal(t, CostCapExceeded, l.Check(ctx, config.Policy{}, config.Target{}, "p", "m", est(0.01), nan))
	require.Equal(t, ReasonNone, l.Check(ctx, config.Policy{}, config.Target{}, "p", "m", big, inf))
	for _, c := range []float64{math.Inf(-1), 0, -1} {
		require.Equal(t, ReasonNone, l.Check(ctx, config.Policy{}, config.Target{}, "p", "m", big, c), "cap %v", c)
	}
	// a NaN policy cap fails closed too
	require.Equal(t, CostCapExceeded, l.Check(ctx, config.Policy{MaxCostUSDPerJob: nan}, config.Target{}, "p", "m", est(0.01), 0))
}

func TestNonFiniteEstimatesAreUnknown(t *testing.T) {
	p := fakePrice(t, "image")
	require.False(t, EstimateImage(catalog.ToolPrice{PerImage: math.MaxFloat64}, 4).Known)
	require.False(t, EstimateImageSized(catalog.ToolPrice{PerImage: math.MaxFloat64}, 1, math.MaxInt, math.MaxInt).Known)
	require.False(t, EstimateImage(p, math.MaxInt).Known && !isFinite(EstimateImage(p, math.MaxInt).USD))
	require.False(t, EstimateVideo(catalog.ToolPrice{PerVideoSecond: math.MaxFloat64}, math.MaxInt32).Known)
	require.False(t, EstimateSearch(catalog.ToolPrice{PerRequest: math.Inf(1)}).Known)
	require.False(t, EstimateSearch(catalog.ToolPrice{PerRequest: math.NaN()}).Known)
	// a huge size is finite but flagged unknown only if it overflows; it must never be Inf
	e := EstimateImageSized(p, math.MaxInt, math.MaxInt, math.MaxInt)
	require.True(t, !e.Known || isFinite(e.USD))
}

func isFinite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

func TestNonFiniteEstimateNeverReserved(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	for _, u := range []float64{math.Inf(1), math.NaN(), -1} {
		r, reason := l.Reserve(context.Background(), config.Policy{DailyBudgetUSD: 1}, config.Target{}, "a", "m", Estimate{USD: u, Known: true}, 0)
		require.Nil(t, r)
		require.Equal(t, PriceUnknown, reason, "usd %v", u)
	}
	// even with no limits a bad estimate must not poison the totals
	r, reason := l.Reserve(context.Background(), config.Policy{}, config.Target{}, "a", "m", Estimate{USD: math.Inf(1), Known: true}, 0)
	require.Equal(t, ReasonNone, reason)
	r.Release()
	l.mu.Lock()
	require.True(t, isFinite(l.total))
	require.Zero(t, l.total)
	l.mu.Unlock()
}

func TestCommitNonFiniteIgnored(t *testing.T) {
	now := fixedNow
	s := newSpend()
	l := ledger(s, &now)
	pol := config.Policy{DailyBudgetUSD: 1}
	for _, v := range []float64{math.Inf(1), math.NaN(), math.Inf(-1), -3} {
		r, reason := l.Reserve(context.Background(), pol, config.Target{}, "a", "m", est(0.5), 0)
		require.Equal(t, ReasonNone, reason)
		require.Error(t, r.Commit(v), "value %v", v)
		l.mu.Lock()
		require.Zero(t, l.total, "value %v", v)
		require.Empty(t, l.byTarget)
		l.mu.Unlock()
		spent, _ := s.SpentToday(context.Background(), now, "", "")
		require.Zero(t, spent)
	}
	// ledger still works afterwards
	_, reason := l.Reserve(context.Background(), pol, config.Target{}, "a", "m", est(0.9), 0)
	require.Equal(t, ReasonNone, reason)
}

func TestReserveRefusesOverflowingTotal(t *testing.T) {
	now := fixedNow
	l := ledger(newSpend(), &now)
	e := est(math.MaxFloat64)
	r, reason := l.Reserve(context.Background(), config.Policy{}, config.Target{}, "a", "m", e, 0)
	require.Equal(t, ReasonNone, reason)
	_, reason = l.Reserve(context.Background(), config.Policy{}, config.Target{}, "a", "m", e, 0)
	require.NotEqual(t, ReasonNone, reason)
	r.Release()
	l.mu.Lock()
	require.Zero(t, l.total)
	l.mu.Unlock()
}

func TestReservationHeld(t *testing.T) {
	l := NewLedger(newSpend(), nil)
	r, reason := l.Reserve(context.Background(), config.Policy{}, config.Target{}, "a", "m", est(0.6), 0)
	require.Equal(t, ReasonNone, reason)
	require.InDelta(t, 0.6, r.Held(), 1e-12)
	var nilRes *Reservation
	require.Zero(t, nilRes.Held())
	r.Release()
}
