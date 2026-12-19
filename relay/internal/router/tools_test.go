// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

type memSpend struct {
	mu    sync.Mutex
	total float64
}

func (m *memSpend) SpentToday(context.Context, time.Time, string, string) (float64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.total, nil
}

func (m *memSpend) AddToolUsage(_ context.Context, _ time.Time, _, _ string, usd float64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.total += usd
	return nil
}

type toolEnv struct {
	r      *Router
	search *toolfake.SearchAdapter
	image  *toolfake.ImageAdapter
	video  *toolfake.VideoAdapter
	br     *health.Breaker
	led    *cost.Ledger
}

// newToolEnv has providers s1,s2 (search), i1,i2 (image), v1,v2 (video) and
// routes "srch", "img", "vid" over them, plus chat route "main" on a fake chat
// provider. Scripts are keyed by provider ID.
func newToolEnv(t *testing.T, scripts map[string][]string, mut func(*config.Config)) *toolEnv {
	t.Helper()
	c := &config.Config{Defaults: config.Defaults{Chat: "main", Search: "srch", Image: "img", Video: "vid"}}
	c.Providers = append(c.Providers, config.Provider{ID: "chat1", Type: "fake", Fake: &config.FakeSpec{}})
	for id, cat := range map[string]string{"s1": "search", "s2": "search", "i1": "image", "i2": "image", "v1": "video", "v2": "video"} {
		c.Providers = append(c.Providers, config.Provider{ID: id, Type: "fake", Category: cat, Keys: []string{"env:K1", "env:K2"}, Fake: &config.FakeSpec{Script: scripts[id]}})
	}
	c.Routes = []config.Route{
		{Name: "main", Targets: []config.Target{{Model: "chat1/m"}}},
		{Name: "srch", Category: "search", Targets: []config.Target{{Provider: "s1"}, {Provider: "s2"}}},
		{Name: "img", Category: "image", Targets: []config.Target{{Model: "i1/m"}, {Model: "i2/m"}}},
		{Name: "vid", Category: "video", Targets: []config.Target{{Model: "v1/m"}, {Model: "v2/m"}}},
	}
	if mut != nil {
		mut(c)
	}
	c.ApplyDefaults()
	require.NoError(t, c.Validate())
	reg := builtin.NewRegistry(c.Policy)
	tr := health.NewTracker(c.Policy, nil)
	br := health.NewBreaker(c.Policy, nil)
	res := &secrets.Resolver{Env: func(name string) string { return "value-of-" + name }}
	r := New(config.NewStore(c), reg, res, tr, slog.New(slog.DiscardHandler), br)
	treg := tool.NewRegistry()
	e := &toolEnv{r: r, search: toolfake.NewSearch(), image: toolfake.NewImage(), video: toolfake.NewVideo(), br: br}
	treg.RegisterSearch("fake", e.search)
	treg.RegisterImage("fake", e.image)
	treg.RegisterVideo("fake", e.video)
	e.led = cost.NewLedger(&memSpend{}, nil)
	r.SetTools(treg, e.led)
	return e
}

func TestResolveToolDefaultsAndCategoryMismatch(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	c := e.r.store.Current()
	for _, spec := range []string{"", AutoModel, "srch", "route:srch"} {
		res, err := ResolveTool(c, "search", spec)
		require.NoError(t, err, spec)
		require.Equal(t, "srch", res.Route.Name)
		require.True(t, res.AllowFallback)
	}
	res, err := ResolveTool(c, "search", "s2")
	require.NoError(t, err)
	require.Nil(t, res.Route)
	require.False(t, res.AllowFallback)
	require.Equal(t, []config.Target{{Provider: "s2"}}, res.Targets)
	res, err = ResolveTool(c, "image", "i2/m")
	require.NoError(t, err)
	require.Equal(t, []config.Target{{Model: "i2/m"}}, res.Targets)
	require.False(t, res.AllowFallback)

	_, err = ResolveTool(c, "image", "srch")
	require.ErrorIs(t, err, ErrCategoryMismatch)
	_, err = ResolveTool(c, "image", "route:vid")
	require.ErrorIs(t, err, ErrCategoryMismatch)
	_, err = ResolveTool(c, "image", "s1/m")
	require.ErrorIs(t, err, ErrCategoryMismatch)
	_, err = ResolveTool(c, "search", "main")
	require.ErrorIs(t, err, ErrCategoryMismatch)
	_, err = ResolveTool(c, "search", "nope")
	require.ErrorIs(t, err, ErrUnknownModel)
	_, err = ResolveTool(c, "search", "zz/m")
	require.ErrorIs(t, err, ErrUnknownModel)
}

func TestSearchFallsBackOn429(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"429", "429"}}, nil)
	res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Equal(t, "s2", res.Target)
	require.Equal(t, "srch", res.Route)
	require.Len(t, res.Value, 3)
	// both keys of s1 are tried (429 -> next key), then s2
	require.Len(t, res.Attempts, 3)
	require.Equal(t, []chat.ErrClass{chat.ClassRateLimited, chat.ClassRateLimited, ""}, classes(res.Attempts))
	require.Equal(t, "s2", res.Key.ProviderID)
	require.NotEmpty(t, res.Key.KeyName)
	require.NotEmpty(t, res.Key.Secret.Value)
	require.NotNil(t, res.Reservation)
	res.Reservation.Release()
}

func TestSearchBadRequestDoesNotFallBack(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"400"}}, nil)
	_, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Len(t, af.Attempts, 1)
	require.Equal(t, 0, e.search.Calls("s2"))
}

func TestImageServerErrorNextTarget(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"i1": {"500"}}, nil)
	res, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	require.NoError(t, err)
	require.Equal(t, "i2/m", res.Target)
	require.Equal(t, []chat.ErrClass{chat.ClassServer, ""}, classes(res.Attempts))
	require.NotEmpty(t, res.Value.Images)
	res.Reservation.Release()
}

func TestContextLengthIsBadRequestForTools(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	// no fake script entry for context_length: emulate with a counting adapter
	treg := tool.NewRegistry()
	treg.RegisterSearch("fake", searchFunc(func(context.Context, chat.Target, secrets.Secret, tool.SearchRequest) ([]tool.SearchResult, error) {
		return nil, &chat.UpstreamError{Class: chat.ClassContextLength, Status: 400, Message: "x"}
	}))
	e.r.SetTools(treg, e.led)
	_, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Len(t, af.Attempts, 1)
}

type searchFunc func(context.Context, chat.Target, secrets.Secret, tool.SearchRequest) ([]tool.SearchResult, error)

func (f searchFunc) Search(ctx context.Context, t chat.Target, k secrets.Secret, r tool.SearchRequest) ([]tool.SearchResult, error) {
	return f(ctx, t, k, r)
}

func TestContentFilterFollowsPolicy(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"i1": {"content_filter"}}, nil)
	_, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1}, 0)
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	e = newToolEnv(t, map[string][]string{"i1": {"content_filter"}}, func(c *config.Config) { c.Policy.OnContentFilter = "fallback" })
	res, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1}, 0)
	require.NoError(t, err)
	require.Equal(t, "i2/m", res.Target)
	res.Reservation.Release()
}

func TestDirectToolTargetNoFallback(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"500"}}, nil)
	_, err := e.r.Search(context.Background(), "s1", tool.SearchRequest{Query: "q"})
	var af *AllFailedError
	require.ErrorAs(t, err, &af)
	require.Equal(t, 0, e.search.Calls("s2"))

	e = newToolEnv(t, map[string][]string{"i1": {"500"}}, nil)
	_, err = e.r.Image(context.Background(), "i1/m", tool.ImageRequest{Prompt: "p", N: 1}, 0)
	require.ErrorAs(t, err, &af)
	require.Equal(t, 0, e.image.Calls("i2"))
}

func TestCategoryMismatchIsReturned(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	_, err := e.r.Image(context.Background(), "srch", tool.ImageRequest{Prompt: "p", N: 1}, 0)
	require.ErrorIs(t, err, ErrCategoryMismatch)
}

// The fake catalog price is the same for every target, so exclusion is driven
// by a per-target daily cap: i1 can never afford an image and i2 is used.
func TestCostExcludedTargetSkipped(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) {
		c.Routes[2].Targets[0].MaxDailyUSD = 0.0000001 // i1 can never afford an image
	})
	res, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	require.NoError(t, err)
	require.Equal(t, "i2/m", res.Target)
	require.Equal(t, []chat.ErrClass{ClassDailyBudgetExceeded, ""}, classes(res.Attempts))
	require.Equal(t, 0, e.image.Calls("i1"))
	require.Equal(t, health.BreakerClosed, e.br.State("i1/m"))
	res.Reservation.Release()
}

func TestAllCostExcludedReturnsCostRefused(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 0.0000001 })
	_, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1}, 0)
	var cr *CostRefusedError
	require.ErrorAs(t, err, &cr)
	require.Equal(t, cost.CostCapExceeded, cr.Reason)
	require.Len(t, cr.Attempts, 2)
	require.Equal(t, 0, e.image.Calls("i1")+e.image.Calls("i2"))

	// the request cap can lower but never raise the policy cap
	e = newToolEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 1000 })
	_, err = e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1}, 0.0000001)
	require.ErrorAs(t, err, &cr)
	require.Equal(t, cost.CostCapExceeded, cr.Reason)
}

func TestReservationHeldOnSuccessAndReleasedOnFailure(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"i1": {"500"}, "i2": {"500"}}, func(c *config.Config) { c.Policy.DailyBudgetUSD = 0.05 })
	// 0.01*1.25 = 0.0125 per image: 3 fit in 0.05 if holds are released
	for i := 0; i < 5; i++ {
		_, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
		var af *AllFailedError
		require.ErrorAs(t, err, &af, "failed requests must not leak holds (iteration %d)", i)
	}
	e = newToolEnv(t, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 0.03 })
	var held []*cost.Reservation
	for i := 0; i < 2; i++ {
		res, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
		require.NoError(t, err)
		held = append(held, res.Reservation)
	}
	_, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	var cr *CostRefusedError
	require.ErrorAs(t, err, &cr)
	require.Equal(t, cost.DailyBudgetExceeded, cr.Reason)
	held[0].Release()
	res, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	require.NoError(t, err)
	res.Reservation.Release()
	held[1].Release()
}

func TestSubmitVideoFallsBackOnlyOnSubmit(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"v1": {"500"}}, nil)
	res, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
	require.NoError(t, err)
	require.Equal(t, "v2/m", res.Target)
	require.NotEmpty(t, res.Value)
	require.Equal(t, "v2", res.Key.ProviderID)
	require.Equal(t, 1, e.video.Submits("v2"))
	require.Equal(t, 0, e.video.Polls("v1")+e.video.Polls("v2"), "SubmitVideo never polls")
	res.Reservation.Release()

	e = newToolEnv(t, nil, nil)
	_, err = e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p"}, 0)
	require.NoError(t, err) // no cap configured: unknown duration is not an exclusion
}

func TestToolBreakerSharedWithChatSemantics(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"500"}}, nil)
	for i := 0; i < 5; i++ {
		res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
		require.NoError(t, err)
		res.Reservation.Release()
	}
	require.Equal(t, health.BreakerOpen, e.br.State("s1"))
	// open target is tried last, not dropped
	res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Equal(t, "s2", res.Target)
	res.Reservation.Release()
}

func TestClientCancelIsNotAFailure(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"ttft:5s"}}, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := e.r.Search(ctx, "", tool.SearchRequest{Query: "q"})
	require.True(t, errors.Is(err, context.DeadlineExceeded))
	require.Equal(t, health.BreakerClosed, e.br.State("s1"))
	require.Equal(t, 0, e.search.Calls("s2"))
}

func TestToolsNotConfigured(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	e.r.SetTools(nil, nil)
	_, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	require.Error(t, err)
}

func TestToolAuthMarksKeyInvalidAndRotates(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"401", "ok"}}, nil)
	res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Equal(t, "s1", res.Target, "the second key of the same target serves it")
	require.Equal(t, []chat.ErrClass{chat.ClassAuth, ""}, classes(res.Attempts))
	res.Reservation.Release()
	invalid := 0
	for _, ref := range []string{"env:K1", "env:K2"} {
		if st, _ := e.r.tr.State(keyID("s1", ref)); st == health.StateInvalid {
			invalid++
		}
	}
	require.Equal(t, 1, invalid)
	require.Equal(t, health.BreakerClosed, e.br.State("s1"))
}

func TestToolQuotaCoolsKeyUntilReset(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"quota", "ok"}}, nil)
	res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Equal(t, "s1", res.Target)
	require.Equal(t, []chat.ErrClass{chat.ClassQuotaExhausted, ""}, classes(res.Attempts))
	res.Reservation.Release()
	cooling := 0
	for _, ref := range []string{"env:K1", "env:K2"} {
		if st, until := e.r.tr.State(keyID("s1", ref)); st == health.StateCooling {
			cooling++
			require.True(t, until.After(time.Now()))
		}
	}
	require.Equal(t, 1, cooling)
	require.Equal(t, health.BreakerClosed, e.br.State("s1"))
}

func TestToolReservationReleasedOnClientCancel(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"i1": {"ttft:5s"}}, func(c *config.Config) { c.Policy.DailyBudgetUSD = 0.02 })
	// one image holds 0.0125 of the 0.02 budget: a leaked hold would refuse the next
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := e.r.Image(ctx, "i1/m", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	require.True(t, errors.Is(err, context.DeadlineExceeded))
	res, err := e.r.Image(context.Background(), "i2/m", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	require.NoError(t, err, "a client cancel must not leak its reservation")
	res.Reservation.Release()
}

func TestToolCancelledContextIsNotCostRefusal(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 1000 })
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := e.r.Image(ctx, "", tool.ImageRequest{Prompt: "p", N: 1}, 0)
	require.ErrorIs(t, err, context.Canceled)
	var cr *CostRefusedError
	require.False(t, errors.As(err, &cr))
	require.Equal(t, 0, e.image.Calls("i1")+e.image.Calls("i2"))
}

func TestToolHalfOpenProbeOnToolPath(t *testing.T) {
	e := newToolEnv(t, map[string][]string{"s1": {"500", "500", "500", "500", "500", "ok"}}, nil)
	now := time.Now()
	clock := func() time.Time { return now }
	pol := e.r.store.Current().Policy
	e.br = health.NewBreaker(pol, clock)
	e.r.br = e.br
	for i := 0; i < pol.BreakerFailures; i++ {
		res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
		require.NoError(t, err)
		res.Reservation.Release()
	}
	require.Equal(t, health.BreakerOpen, e.br.State("s1"))
	now = now.Add(pol.BreakerOpen.Duration + time.Second)
	require.Equal(t, health.BreakerHalfOpen, e.br.State("s1"))
	// the probe on s1 succeeds ("ok") and closes the circuit
	res, err := e.r.Search(context.Background(), "", tool.SearchRequest{Query: "q"})
	require.NoError(t, err)
	require.Equal(t, "s1", res.Target)
	res.Reservation.Release()
	require.Equal(t, health.BreakerClosed, e.br.State("s1"))
}

func TestToolPanicReleasesReservationAndProbe(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 0.02 })
	treg := tool.NewRegistry()
	panicking := true
	treg.RegisterImage("fake", imageFunc(func(context.Context, chat.Target, secrets.Secret, tool.ImageRequest) (*tool.ImageResponse, error) {
		if panicking {
			panic("adapter bug")
		}
		return &tool.ImageResponse{}, nil
	}))
	e.r.SetTools(treg, e.led)
	require.Panics(t, func() {
		_, _ = e.r.Image(context.Background(), "i1/m", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	})
	panicking = false
	res, err := e.r.Image(context.Background(), "i1/m", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	require.NoError(t, err, "the panic must not leak the 0.0125 hold of the 0.02 budget")
	res.Reservation.Release()
}

type imageFunc func(context.Context, chat.Target, secrets.Secret, tool.ImageRequest) (*tool.ImageResponse, error)

func (f imageFunc) Generate(ctx context.Context, t chat.Target, k secrets.Secret, r tool.ImageRequest) (*tool.ImageResponse, error) {
	return f(ctx, t, k, r)
}

// A direct provider/model spec binds the smallest positive max_daily_usd of
// any route target for the same provider and model (same category).
func TestResolveToolDirectSpecInheritsRouteDailyCap(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) {
		c.Routes[2].Targets[0].MaxDailyUSD = 5 // img: i1/m
		c.Routes = append(c.Routes,
			config.Route{Name: "img2", Category: "image", Targets: []config.Target{{Model: "i1/m", MaxDailyUSD: 2}, {Model: "i2/m"}}},
			config.Route{Name: "img3", Category: "image", Targets: []config.Target{{Model: "i1/m"}}}, // no cap: ignored
		)
	})
	c := e.r.store.Current()
	res, err := ResolveTool(c, "image", "i1/m")
	require.NoError(t, err)
	require.Equal(t, []config.Target{{Model: "i1/m", MaxDailyUSD: 2}}, res.Targets)
	res, err = ResolveTool(c, "image", "i2/m")
	require.NoError(t, err)
	require.Equal(t, []config.Target{{Model: "i2/m"}}, res.Targets, "no capped route target for i2/m")
	// a bare provider spec binds the cap of provider-only route targets
	c2 := &config.Config{Routes: []config.Route{{Name: "r", Category: "search", Targets: []config.Target{{Provider: "s1", MaxDailyUSD: 3}, {Provider: "s1", MaxDailyUSD: 1}}}},
		Providers: []config.Provider{{ID: "s1", Type: "fake", Category: "search"}}}
	res, err = ResolveTool(c2, "search", "s1")
	require.NoError(t, err)
	require.Equal(t, []config.Target{{Provider: "s1", MaxDailyUSD: 1}}, res.Targets)
}

func TestDirectSpecRespectsRouteDailyCap(t *testing.T) {
	e := newToolEnv(t, nil, func(c *config.Config) {
		c.Routes[2].Targets[0].MaxDailyUSD = 0.0000001 // img route: i1/m can never afford an image
	})
	_, err := e.r.Image(context.Background(), "i1/m", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	var cr *CostRefusedError
	require.ErrorAs(t, err, &cr)
	require.Equal(t, cost.DailyBudgetExceeded, cr.Reason)
	require.Equal(t, 0, e.image.Calls("i1"))
	// a direct spec with no capped route target is not capped
	res, err := e.r.Image(context.Background(), "i2/m", tool.ImageRequest{Prompt: "p", N: 1, Size: "1024x1024"}, 0)
	require.NoError(t, err)
	require.Equal(t, "i2/m", res.Target)
	res.Reservation.Release()
}
