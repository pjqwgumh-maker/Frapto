// SPDX-License-Identifier: Apache-2.0

// Package cost estimates the price of search, image and video requests and
// enforces the per-job cap and the daily budgets. Estimates are cost-safe:
// they err high, and prices that are unknown are excluded whenever a cap is
// configured.
package cost

import (
	"context"
	"errors"
	"math"
	"sync"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// SafetyMargin multiplies every estimate. The catalog's prices are rough and
// unverified (one number per model, see catalog.ToolPrice), so the estimate is
// inflated by 25% before it is compared with any cap or budget. It also makes
// the amount committed to usage_daily err high.
const SafetyMargin = 1.25

const (
	// baselineImagePixels is the size the per-image catalog price is taken to
	// cover (1024x1024). Larger images are scaled up linearly; smaller ones are
	// not discounted.
	baselineImagePixels = 1024 * 1024
	// unknownSizeFactor prices an image whose size is unknown or invalid as a
	// 2048x2048 one.
	unknownSizeFactor = 4
)

// Estimate is an estimated cost in USD (safety margin included). Known is false
// when the catalog has no usable price or an input needed to price the request
// (for example the duration) is unusable.
type Estimate struct {
	USD   float64
	Known bool
}

// EstimateSearch estimates one search request.
func EstimateSearch(p catalog.ToolPrice) Estimate {
	return priced(p.PerRequest, 1)
}

// EstimateImage estimates n images at the catalog price (quality already
// applied by catalog.ToolPrice). n below 1 counts as 1. Size is not priced; use
// EstimateImageSized when it is known.
func EstimateImage(p catalog.ToolPrice, n int) Estimate {
	return priced(p.PerImage, float64(max(n, 1)))
}

// EstimateImageSized is EstimateImage scaled by the image area against a
// 1024x1024 baseline. A smaller image never lowers the estimate; an unknown
// size (width or height not positive) is priced as 2048x2048.
func EstimateImageSized(p catalog.ToolPrice, n, width, height int) Estimate {
	f := float64(unknownSizeFactor)
	if width > 0 && height > 0 {
		f = math.Max(1, float64(width)*float64(height)/baselineImagePixels)
	}
	return priced(p.PerImage, float64(max(n, 1))*f)
}

// EstimateVideo estimates a video of durationSec whole seconds. A duration
// below 1 cannot be priced and gives Known=false.
func EstimateVideo(p catalog.ToolPrice, durationSec int) Estimate {
	if durationSec < 1 {
		return Estimate{}
	}
	return priced(p.PerVideoSecond, float64(durationSec))
}

// EstimateVideoSeconds is EstimateVideo for a fractional duration, rounded up
// to whole seconds.
func EstimateVideoSeconds(p catalog.ToolPrice, seconds float64) Estimate {
	if !(seconds > 0) || seconds > math.MaxInt32 {
		return Estimate{}
	}
	return EstimateVideo(p, int(math.Ceil(seconds)))
}

func priced(unit, units float64) Estimate {
	if !(unit > 0) {
		return Estimate{}
	}
	usd := unit * units * SafetyMargin
	if !finite(usd) {
		return Estimate{}
	}
	return Estimate{USD: usd, Known: true}
}

// Spend is the persistent side of the ledger; *store.Store implements it.
type Spend interface {
	SpentToday(ctx context.Context, day time.Time, provider, model string) (float64, error)
	AddToolUsage(ctx context.Context, day time.Time, provider, model string, costUSD float64) error
}

// Reason says why a target is excluded; "" means it is allowed.
type Reason string

const (
	ReasonNone          Reason = ""
	CostCapExceeded     Reason = "cost_cap_exceeded"
	DailyBudgetExceeded Reason = "daily_budget_exceeded"
	PriceUnknown        Reason = "price_unknown"
)

var errBadAmount = errors.New("cost: committed amount is not a finite non-negative number")

// commitTimeout bounds the detached write of a settled cost.
const commitTimeout = 10 * time.Second

// Ledger checks estimates against caps and budgets and tracks reservations of
// requests that are in flight, so that concurrent requests cannot together
// exceed a budget that each would fit under alone.
type Ledger struct {
	spend Spend
	now   func() time.Time

	mu       sync.Mutex
	byTarget map[string]float64 // reserved USD per provider/model
	total    float64            // reserved USD over all targets
}

// NewLedger returns a Ledger; now is the clock (time.Now when nil).
func NewLedger(s Spend, now func() time.Time) *Ledger {
	if now == nil {
		now = time.Now
	}
	return &Ledger{spend: s, now: now, byTarget: map[string]float64{}}
}

func targetKey(provider, model string) string { return provider + "\x00" + model }

func finite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

// limit returns the effective per-job cap (0 = none): the smaller positive of
// the policy cap and the request cap. A non-positive cap means "not set". A NaN
// cap is invalid: it is ignored, but when no valid cap remains the request
// fails closed (bad is true), so a garbage value can never switch the cap off.
// +Inf is a valid cap that imposes nothing.
func limit(pol config.Policy, reqCap float64) (capUSD float64, bad bool) {
	a, b := pol.MaxCostUSDPerJob, reqCap
	aNaN, bNaN := math.IsNaN(a), math.IsNaN(b)
	if aNaN {
		a = 0
	}
	if bNaN {
		b = 0
	}
	switch {
	case a <= 0 && b <= 0:
		capUSD = 0
	case a <= 0:
		capUSD = b
	case b <= 0:
		capUSD = a
	default:
		capUSD = math.Min(a, b)
	}
	return capUSD, aNaN || (bNaN && capUSD <= 0)
}

// Check reports whether a request of estimate e fits under the caps and
// budgets, without reserving anything.
func (l *Ledger) Check(ctx context.Context, pol config.Policy, t config.Target, provider, model string, e Estimate, reqCap float64) Reason {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.checkLocked(ctx, pol, t, provider, model, sane(e), reqCap, l.now())
}

// Reserve is Check that, when the request fits, also holds e.USD against the
// budgets until the Reservation is committed or released. The check and the
// hold happen under one lock. Callers must `defer res.Release()` right after a
// successful Reserve (it is a no-op once Commit has run), so no path leaks a
// hold. Never call the ledger while holding a store transaction or open rows:
// it takes its own lock and queries the store.
func (l *Ledger) Reserve(ctx context.Context, pol config.Policy, t config.Target, provider, model string, e Estimate, reqCap float64) (*Reservation, Reason) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	e = sane(e)
	if r := l.checkLocked(ctx, pol, t, provider, model, e, reqCap, now); r != ReasonNone {
		return nil, r
	}
	held := 0.0
	if e.Known {
		held = e.USD
	}
	if !finite(l.total+held) || !finite(l.byTarget[targetKey(provider, model)]+held) {
		return nil, CostCapExceeded // the sum would overflow: refuse rather than corrupt the totals
	}
	k := targetKey(provider, model)
	l.byTarget[k] += held
	l.total += held
	return &Reservation{l: l, key: k, provider: provider, model: model, held: held, day: now.UTC()}, ReasonNone
}

// sane turns a malformed estimate (NaN, infinite or negative USD) into an
// unknown one, so it can never enter the held totals.
func sane(e Estimate) Estimate {
	if e.Known && (!finite(e.USD) || e.USD < 0) {
		return Estimate{}
	}
	return e
}

// checkLocked applies the three rules in order. A failing spend lookup fails
// closed as a daily-budget exclusion.
func (l *Ledger) checkLocked(ctx context.Context, pol config.Policy, t config.Target, provider, model string, e Estimate, reqCap float64, now time.Time) Reason {
	capUSD, bad := limit(pol, reqCap)
	if bad {
		return CostCapExceeded
	}
	daily := t.MaxDailyUSD > 0 || pol.DailyBudgetUSD > 0
	if (capUSD > 0 || daily) && !e.Known {
		return PriceUnknown
	}
	if capUSD > 0 && e.USD > capUSD {
		return CostCapExceeded
	}
	if t.MaxDailyUSD > 0 {
		spent, err := l.spend.SpentToday(ctx, now, provider, model)
		if err != nil || spent+l.byTarget[targetKey(provider, model)]+e.USD > t.MaxDailyUSD {
			return DailyBudgetExceeded
		}
	}
	if pol.DailyBudgetUSD > 0 {
		spent, err := l.spend.SpentToday(ctx, now, "", "")
		if err != nil || spent+l.total+e.USD > pol.DailyBudgetUSD {
			return DailyBudgetExceeded
		}
	}
	return ReasonNone
}

// Reservation is an amount held against the budgets. Exactly one of Commit and
// Release takes effect; later calls do nothing. A nil Reservation is inert.
type Reservation struct {
	l        *Ledger
	key      string
	provider string
	model    string
	held     float64
	day      time.Time
	done     bool
}

// Held is the amount (safety margin included) this reservation holds; it is
// what a caller commits when the request's actual cost is only estimated.
// A nil Reservation holds nothing.
func (r *Reservation) Held() float64 {
	if r == nil {
		return 0
	}
	return r.held
}

// settle marks the reservation done; it reports whether this call did it.
func (r *Reservation) settle() bool {
	if r.done {
		return false
	}
	r.done = true
	return true
}

// unhold drops the held amount. The caller holds l.mu.
func (r *Reservation) unhold() {
	l := r.l
	l.byTarget[r.key] -= r.held
	if l.byTarget[r.key] <= 1e-12 {
		delete(l.byTarget, r.key)
	}
	l.total -= r.held
	if l.total <= 1e-12 {
		l.total = 0
	}
}

// Commit records actualUSD in usage_daily (on the day of the reservation) and
// drops the hold. The write uses a context detached from any request so a
// cancelled client cannot lose a charge. The hold is dropped only after the
// write, so the amount is never uncounted in between. If the write fails the
// hold is dropped anyway and the error returned: Commit can therefore fail
// after the hold is gone, and callers must log that error (never with secrets,
// prompts or URLs) so the lost charge is visible. A NaN, infinite or negative
// amount is rejected with an error and records nothing.
func (r *Reservation) Commit(actualUSD float64) error {
	if r == nil {
		return nil
	}
	l := r.l
	l.mu.Lock()
	defer l.mu.Unlock()
	if !r.settle() {
		return nil
	}
	defer r.unhold()
	if !finite(actualUSD) || actualUSD < 0 {
		return errBadAmount
	}
	if actualUSD == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), commitTimeout)
	defer cancel()
	return l.spend.AddToolUsage(ctx, r.day, r.provider, r.model, actualUSD)
}

// Release drops the hold without recording any cost (the request failed).
func (r *Reservation) Release() {
	if r == nil {
		return
	}
	l := r.l
	l.mu.Lock()
	defer l.mu.Unlock()
	if r.settle() {
		r.unhold()
	}
}

var _ Spend = (*store.Store)(nil)
