// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ErrCategoryMismatch is returned when a route or provider named for a tool
// request belongs to another category.
var ErrCategoryMismatch = errors.New("route or provider is not in the requested category")

// ErrToolsNotConfigured is returned when SetTools has not been called.
var ErrToolsNotConfigured = errors.New("tool routing is not configured")

// Attempt classes for targets excluded by the cost policy. Like
// ClassKeyUnavailable they are never reported to the tracker or the breaker.
const (
	ClassCostCapExceeded     chat.ErrClass = chat.ErrClass(cost.CostCapExceeded)
	ClassDailyBudgetExceeded chat.ErrClass = chat.ErrClass(cost.DailyBudgetExceeded)
	ClassPriceUnknown        chat.ErrClass = chat.ErrClass(cost.PriceUnknown)
)

// imageDeadline is the longest a synchronous image request may take (spec §5.1).
const imageDeadline = 120 * time.Second

// CostRefusedError is returned when the cost policy excluded every target.
// Reason is that of the first excluded target; the server maps it to HTTP 402
// (cost.PriceUnknown reports as a cost cap: a price is needed only when a cap
// is set).
type CostRefusedError struct {
	Reason   cost.Reason
	Attempts []Attempt
}

func (e *CostRefusedError) Error() string {
	return fmt.Sprintf("all %d targets excluded by cost policy (%s)", len(e.Attempts), e.Reason)
}

// KeyUse is the key a tool call succeeded with. Secret is for the caller's
// follow-up calls (video polling) and must never be logged or stored; records
// keep only KeyName.
type KeyUse struct {
	ProviderID, KeyName string
	Secret              secrets.Secret
}

// ToolResult is a successful tool routing outcome. The caller owns
// Reservation: it must Commit the actual cost or Release it (Release is a
// no-op after Commit, so `defer res.Reservation.Release()` is always safe).
type ToolResult[T any] struct {
	Value       T
	Route       string // route name; "" for a direct target
	Target      string // "provider/model", or "provider" for a provider-only target
	Attempts    []Attempt
	Reservation *cost.Reservation
	Key         KeyUse
}

// ResolveTool maps a request's model/route field to targets for category
// (spec §5.2). An empty spec or "frapto/auto" selects [defaults].<category>;
// otherwise a route name, "route:name", "provider/model" or, for tools that
// take no model, a bare provider ID. A route or provider of another category
// gives ErrCategoryMismatch.
func ResolveTool(c *config.Config, category, spec string) (Resolution, error) {
	routeRes := func(name string) (Resolution, error) {
		rt, ok := c.Route(name)
		if !ok {
			return Resolution{}, ErrUnknownModel
		}
		if rt.Category != category {
			return Resolution{}, ErrCategoryMismatch
		}
		return Resolution{Route: rt, Targets: rt.Targets, AllowFallback: true}, nil
	}
	switch {
	case spec == "" || spec == AutoModel:
		var def string
		switch category {
		case "search":
			def = c.Defaults.Search
		case "image":
			def = c.Defaults.Image
		case "video":
			def = c.Defaults.Video
		}
		if def == "" {
			return Resolution{}, ErrUnknownModel
		}
		return routeRes(def)
	case strings.HasPrefix(spec, "route:"):
		return routeRes(strings.TrimPrefix(spec, "route:"))
	}
	pid, m, ok := strings.Cut(spec, "/")
	if !ok {
		if _, isRoute := c.Route(spec); isRoute {
			return routeRes(spec)
		}
		p, found := c.Provider(spec)
		if !found {
			return Resolution{}, ErrUnknownModel
		}
		if p.Category != category {
			return Resolution{}, ErrCategoryMismatch
		}
		return Resolution{Targets: []config.Target{withRouteDailyCap(c, category, config.Target{Provider: spec})}}, nil
	}
	if pid == "" || m == "" {
		return Resolution{}, ErrUnknownModel
	}
	p, found := c.Provider(pid)
	if !found {
		return Resolution{}, ErrUnknownModel
	}
	if p.Category != category {
		return Resolution{}, ErrCategoryMismatch
	}
	return Resolution{Targets: []config.Target{withRouteDailyCap(c, category, config.Target{Model: spec})}}, nil
}

// withRouteDailyCap gives a direct (route-less) target the smallest positive
// max_daily_usd of any route target of the same category with the same
// provider and model, so a direct request cannot bypass a route's daily cap.
func withRouteDailyCap(c *config.Config, category string, t config.Target) config.Target {
	for _, rt := range c.Routes {
		if rt.Category != category {
			continue
		}
		for _, rtt := range rt.Targets {
			if rtt.Provider == t.Provider && rtt.Model == t.Model && rtt.MaxDailyUSD > 0 &&
				(t.MaxDailyUSD == 0 || rtt.MaxDailyUSD < t.MaxDailyUSD) {
				t.MaxDailyUSD = rtt.MaxDailyUSD
			}
		}
	}
	return t
}

type toolDeps struct {
	reg *tool.Registry
	led *cost.Ledger
}

// SetTools enables Search, Image and SubmitVideo with the tool adapters in reg
// and the cost ledger l. Passing nils disables them.
func (r *Router) SetTools(reg *tool.Registry, l *cost.Ledger) {
	if reg == nil || l == nil {
		r.tools.Store(nil)
		return
	}
	r.tools.Store(&toolDeps{reg: reg, led: l})
}

// toolCall describes one tool request for runTool.
type toolCall struct {
	category string
	spec     string
	reqCap   float64
	// stopIfUncertain: see loopSpec.stopIfUncertain.
	stopIfUncertain bool
	maxWait         time.Duration // upper bound for the whole request; 0 = policy request deadline
	hasAdapter      func(reg *tool.Registry, typ string) bool
	call            func(reg *tool.Registry) func(ctx context.Context, ct chat.Target, key secrets.Secret) error
	// price returns the cost estimate for a target given its catalog price lookup.
	price func(reg *tool.Registry, cat *catalog.Catalog, pt plannedTarget) cost.Estimate
}

type toolOutcome struct {
	route, target string
	attempts      []Attempt
	res           *cost.Reservation
	key           KeyUse
}

func (r *Router) runTool(ctx context.Context, tc toolCall) (*toolOutcome, error) {
	deps := r.tools.Load()
	if deps == nil {
		return nil, ErrToolsNotConfigured
	}
	c := r.store.Current()
	resn, err := ResolveTool(c, tc.category, tc.spec)
	if err != nil {
		return nil, err
	}
	targets := resn.Targets
	if !resn.AllowFallback && len(targets) > 1 {
		targets = targets[:1]
	}
	plan := buildPlan(c, targets, r.tr, r.br, r.rr.Add(1)-1)
	route := ""
	if resn.Route != nil {
		route = resn.Route.Name
	}
	wait := c.Policy.RequestDeadline.Duration
	if tc.maxWait > 0 && (wait <= 0 || tc.maxWait < wait) {
		wait = tc.maxWait
	}
	dctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()

	cat := r.cat.Load()
	if cat == nil {
		cat = catalog.Embedded()
	}
	out, err := r.tryLoop(ctx, dctx, loopSpec{
		c:          c,
		plan:       plan,
		hasAdapter: func(typ string) bool { return tc.hasAdapter(deps.reg, typ) },
		admit: func(actx context.Context, pt plannedTarget) (chat.ErrClass, *cost.Reservation) {
			res, why := deps.led.Reserve(actx, c.Policy, pt.target, pt.provider.ID, pt.model, tc.price(deps.reg, cat, pt), tc.reqCap)
			if why != cost.ReasonNone {
				return chat.ErrClass(why), nil
			}
			return "", res
		},
		call:                      tc.call(deps.reg),
		contextLengthIsBadRequest: true,
		stopIfUncertain:           tc.stopIfUncertain,
	})
	if err != nil {
		var af *AllFailedError
		if errors.As(err, &af) {
			if why, ok := costRefusal(af.Attempts); ok {
				return nil, &CostRefusedError{Reason: why, Attempts: af.Attempts}
			}
		}
		return nil, err
	}
	return &toolOutcome{
		route: route, target: out.pt.name, attempts: out.attempts, res: out.hold,
		key: KeyUse{ProviderID: out.pt.provider.ID, KeyName: out.keyName, Secret: out.key},
	}, nil
}

// costRefusal reports whether the cost policy alone kept every target from
// running, and why (the reason of the first excluded target). Targets that
// were passed over for another reason that says nothing about cost (no
// adapter, every key disabled) do not count against it; any other attempt
// means a target was really tried or failed, so it is not a cost refusal.
func costRefusal(as []Attempt) (cost.Reason, bool) {
	var why cost.Reason
	for _, a := range as {
		switch a.Class {
		case ClassCostCapExceeded, ClassDailyBudgetExceeded, ClassPriceUnknown:
			if why == "" {
				why = cost.Reason(a.Class)
			}
		case ClassNoAdapter, ClassKeyDisabled:
		default:
			return "", false
		}
	}
	return why, why != ""
}

func wrap[T any](o *toolOutcome, v T) *ToolResult[T] {
	return &ToolResult[T]{Value: v, Route: o.route, Target: o.target, Attempts: o.attempts, Reservation: o.res, Key: o.key}
}

// Search runs a web search on the targets of spec.
func (r *Router) Search(ctx context.Context, spec string, req tool.SearchRequest) (*ToolResult[[]tool.SearchResult], error) {
	var v []tool.SearchResult
	o, err := r.runTool(ctx, toolCall{
		category:   "search",
		spec:       spec,
		hasAdapter: func(reg *tool.Registry, typ string) bool { _, ok := reg.Search(typ); return ok },
		call: func(reg *tool.Registry) func(context.Context, chat.Target, secrets.Secret) error {
			return func(ctx context.Context, ct chat.Target, key secrets.Secret) error {
				ad, _ := reg.Search(ct.Provider.Type)
				var err error
				v, err = ad.Search(ctx, ct, key, req)
				return err
			}
		},
		price: func(_ *tool.Registry, cat *catalog.Catalog, pt plannedTarget) cost.Estimate {
			p, ok := cat.ToolPrice(pt.provider.Type, pt.model, "search")
			if !ok {
				return cost.Estimate{}
			}
			return cost.EstimateSearch(p)
		},
	})
	if err != nil {
		return nil, err
	}
	return wrap(o, v), nil
}

// Image generates images on the targets of spec. reqCap is the request's own
// max_cost_usd (0 = none); it can only lower the policy cap.
func (r *Router) Image(ctx context.Context, spec string, req tool.ImageRequest, reqCap float64) (*ToolResult[*tool.ImageResponse], error) {
	var v *tool.ImageResponse
	w, h := parseSize(req.Size)
	o, err := r.runTool(ctx, toolCall{
		category:   "image",
		spec:       spec,
		reqCap:     reqCap,
		maxWait:    r.imageWait(),
		hasAdapter: func(reg *tool.Registry, typ string) bool { _, ok := reg.Image(typ); return ok },
		call: func(reg *tool.Registry) func(context.Context, chat.Target, secrets.Secret) error {
			return func(ctx context.Context, ct chat.Target, key secrets.Secret) error {
				ad, _ := reg.Image(ct.Provider.Type)
				var err error
				v, err = ad.Generate(ctx, ct, key, req)
				return err
			}
		},
		price: func(_ *tool.Registry, cat *catalog.Catalog, pt plannedTarget) cost.Estimate {
			var p catalog.ToolPrice
			var ok bool
			if req.Quality != "" {
				p, ok = cat.ToolPrice(pt.provider.Type, pt.model, "image", req.Quality)
			} else {
				p, ok = cat.ToolPrice(pt.provider.Type, pt.model, "image")
			}
			if !ok {
				return cost.Estimate{}
			}
			return cost.EstimateImageSized(p, req.N, w, h)
		},
	})
	if err != nil {
		return nil, err
	}
	return wrap(o, v), nil
}

// imageWait is [policy] image_wait, falling back to the 120 s of spec §5.1.
func (r *Router) imageWait() time.Duration {
	if d := r.store.Current().Policy.ImageWait.Duration; d > 0 {
		return d
	}
	return imageDeadline
}

// SubmitVideo submits a video job to the targets of spec and returns the
// upstream job ID. Fallback covers Submit failures only; the caller polls the
// returned target with Key and never resubmits (spec §5.9). A submit that
// fails in a way that leaves acceptance uncertain (read timeout, transport
// error after sending) does not fall back either: the job may be running
// upstream already and a second submit would pay twice.
func (r *Router) SubmitVideo(ctx context.Context, spec string, req tool.VideoRequest, reqCap float64) (*ToolResult[string], error) {
	var id string
	o, err := r.runTool(ctx, toolCall{
		category:        "video",
		spec:            spec,
		reqCap:          reqCap,
		stopIfUncertain: true, // fall back only where non-acceptance is certain
		hasAdapter:      func(reg *tool.Registry, typ string) bool { _, ok := reg.Video(typ); return ok },
		call: func(reg *tool.Registry) func(context.Context, chat.Target, secrets.Secret) error {
			return func(ctx context.Context, ct chat.Target, key secrets.Secret) error {
				ad, _ := reg.Video(ct.Provider.Type)
				var err error
				id, err = ad.Submit(ctx, ct, key, req)
				return err
			}
		},
		price: videoPriceFn(req),
	})
	if err != nil {
		return nil, err
	}
	return wrap(o, id), nil
}

// videoPriceFn prices a video request per target. It prices what the target's
// adapter will really bill: a provider that only makes 5 s or 9 s clips rounds
// the request. SubmitVideo and EstimateVideo share it, so an estimate is
// exactly the amount a submit would reserve.
func videoPriceFn(req tool.VideoRequest) func(*tool.Registry, *catalog.Catalog, plannedTarget) cost.Estimate {
	return func(reg *tool.Registry, cat *catalog.Catalog, pt plannedTarget) cost.Estimate {
		p, ok := cat.ToolPrice(pt.provider.Type, pt.model, "video")
		if !ok {
			return cost.Estimate{}
		}
		return cost.EstimateVideo(p, effectiveVideoSeconds(reg, pt, req.DurationSec))
	}
}

func effectiveVideoSeconds(reg *tool.Registry, pt plannedTarget, sec int) int {
	if ad, ok := reg.Video(pt.provider.Type); ok {
		if dr, ok := ad.(tool.DurationRounder); ok {
			return dr.EffectiveDuration(sec)
		}
	}
	return sec
}

// VideoEstimateTarget is the estimate for one target of a video request.
type VideoEstimateTarget struct {
	Target string
	// USD is the estimate including cost.SafetyMargin; meaningful when Known.
	USD   float64
	Known bool
	// DurationSec is the duration the target's adapter will really bill.
	DurationSec int
	// Excluded is why the cost policy would skip this target ("" = admitted).
	Excluded cost.Reason
}

// VideoEstimate is the result of EstimateVideo.
type VideoEstimate struct {
	Route   string
	Targets []VideoEstimateTarget
}

// EstimateVideo prices a video request on the targets of spec exactly as
// SubmitVideo would, and applies the cost policy with Check. It reserves,
// records and submits nothing, so it has no billing side effect. When the
// policy excludes every target it returns a *CostRefusedError, like SubmitVideo.
func (r *Router) EstimateVideo(ctx context.Context, spec string, req tool.VideoRequest, reqCap float64) (*VideoEstimate, error) {
	deps := r.tools.Load()
	if deps == nil {
		return nil, ErrToolsNotConfigured
	}
	c := r.store.Current()
	resn, err := ResolveTool(c, "video", spec)
	if err != nil {
		return nil, err
	}
	cat := r.cat.Load()
	if cat == nil {
		cat = catalog.Embedded()
	}
	price := videoPriceFn(req)
	out := &VideoEstimate{}
	if resn.Route != nil {
		out.Route = resn.Route.Name
	}
	var attempts []Attempt
	excluded := 0
	for _, pt := range buildPlan(c, resn.Targets, r.tr, r.br, 0) {
		if _, ok := deps.reg.Video(pt.provider.Type); !ok {
			attempts = append(attempts, Attempt{Target: pt.name, Class: ClassNoAdapter})
			continue
		}
		if pt.reason == ReasonKeysDisabled { // SubmitVideo would skip it too
			attempts = append(attempts, Attempt{Target: pt.name, Class: ClassKeyDisabled})
			continue
		}
		est := price(deps.reg, cat, pt)
		why := deps.led.Check(ctx, c.Policy, pt.target, pt.provider.ID, pt.model, est, reqCap)
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		et := VideoEstimateTarget{Target: pt.name, USD: est.USD, Known: est.Known,
			DurationSec: effectiveVideoSeconds(deps.reg, pt, req.DurationSec), Excluded: why}
		out.Targets = append(out.Targets, et)
		if why != cost.ReasonNone {
			excluded++
			attempts = append(attempts, Attempt{Target: pt.name, Class: chat.ErrClass(why)})
		}
	}
	if len(out.Targets) == 0 {
		return nil, &AllFailedError{Attempts: attempts}
	}
	if excluded == len(out.Targets) {
		// Every target that could run the job is excluded by the cost policy:
		// refuse, whether or not other targets had no adapter. The reason is
		// that of the first excluded target, as for a submit.
		if why, ok := costRefusal(attempts); ok {
			return nil, &CostRefusedError{Reason: why, Attempts: attempts}
		}
	}
	return out, nil
}

// parseSize reads "WxH"; anything else gives 0, 0 (unknown size).
func parseSize(s string) (int, int) {
	a, b, ok := strings.Cut(strings.ToLower(s), "x")
	if !ok {
		return 0, 0
	}
	w, err1 := strconv.Atoi(a)
	h, err2 := strconv.Atoi(b)
	if err1 != nil || err2 != nil {
		return 0, 0
	}
	if w <= 0 || h <= 0 {
		return 0, 0
	}
	return w, h
}
