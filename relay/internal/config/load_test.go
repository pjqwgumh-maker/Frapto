// SPDX-License-Identifier: Apache-2.0

package config

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestParseSpecExample(t *testing.T) {
	c, err := Load("testdata/example.toml")
	require.NoError(t, err)
	r, ok := c.Route("fast")
	require.True(t, ok)
	require.Len(t, r.Targets, 3)
	p, ok := c.Provider("groq")
	require.True(t, ok)
	require.Equal(t, "chat", p.Category)
	require.Len(t, p.Keys, 2)
	_, ok = c.Provider("nope")
	require.False(t, ok)
	sr, _ := c.Route("search")
	require.Equal(t, "tavily", sr.Targets[0].Provider)
}

func TestApplyDefaults(t *testing.T) {
	c, err := Parse([]byte(""))
	require.NoError(t, err)
	require.Equal(t, 1, c.Version)
	require.Equal(t, "127.0.0.1:4141", c.Server.Listen)
	require.Equal(t, 30*time.Second, c.Policy.Cooldown429Base.Duration)
	require.Equal(t, 10*time.Minute, c.Policy.CooldownMax.Duration)
	require.Equal(t, 30*time.Second, c.Policy.TTFTTimeout.Duration)
	require.Equal(t, 60*time.Second, c.Policy.StreamIdleTimeout.Duration)
	require.Equal(t, 10*time.Second, c.Policy.ConnectTimeout.Duration)
	require.Equal(t, 10*time.Minute, c.Policy.RequestDeadline.Duration)
}

const okProvider = "[[providers]]\nid = \"a\"\ntype = \"openai-compat\"\nbase_url = \"http://x/v1\"\n"

func TestValidateRejects(t *testing.T) {
	cases := []struct{ name, toml, want string }{
		{"plaintext key", "[[providers]]\nid=\"a\"\ntype=\"openai-compat\"\nbase_url=\"http://x\"\nkeys=[\"gsk_abc\"]\n", "providers[0].keys[0]: must be keychain:, env: or file:"},
		{"dup provider", okProvider + okProvider, "duplicate provider id"},
		{"unknown provider", okProvider + "[[routes]]\nname=\"r\"\ntargets=[{model=\"nope/x\"}]\n", "unknown provider \"nope\""},
		{"no slash", okProvider + "[[routes]]\nname=\"r\"\ntargets=[{model=\"x\"}]\n", "must be provider/model"},
		{"version", "version = 2\n", "unsupported config version 2"},
		{"defaults route", "[defaults]\nchat=\"zzz\"\n", "defaults.chat: unknown route"},
		{"unknown type", "[[providers]]\nid=\"c\"\ntype=\"bogus\"\n", "not supported yet"},
		{"strategy", okProvider + "[[routes]]\nname=\"r\"\nstrategy=\"round-robin\"\ntargets=[{model=\"a/x\"}]\n", "1b"},
		{"unknown key", "[server]\nlisten=\"127.0.0.1:1\"\nbogus=1\n", "unknown config key server.bogus"},
		{"unknown target key", okProvider + "[[routes]]\nname=\"r\"\ntargets=[{model=\"a/x\", only_if=\"offline\"}]\n", "unknown config key"},
		{"target both", okProvider + "[[routes]]\nname=\"r\"\ntargets=[{model=\"a/x\", provider=\"a\"}]\n", "exactly one of model or provider"},
		{"target none", okProvider + "[[routes]]\nname=\"r\"\ntargets=[{}]\n", "exactly one of model or provider"},
		{"chat provider-only", okProvider + "[[routes]]\nname=\"r\"\ntargets=[{provider=\"a\"}]\n", "chat route requires model"},
		{"dup route", okProvider + "[[routes]]\nname=\"r\"\ntargets=[{model=\"a/x\"}]\n[[routes]]\nname=\"r\"\ntargets=[{model=\"a/x\"}]\n", "duplicate route name"},
		{"bad duration", "[policy]\nttft_timeout=\"abc\"\n", "ttft_timeout"},
		{"negative duration", "[policy]\nttft_timeout=\"-5s\"\n", "must be positive"},
		{"negative breaker_failures", "[policy]\nbreaker_failures=-1\n", "policy.breaker_failures: must be positive"},
		{"negative breaker_window", "[policy]\nbreaker_window=\"-1s\"\n", "policy.breaker_window: must be positive"},
		{"openai no base_url", "[[providers]]\nid=\"a\"\ntype=\"openai-compat\"\n", "base_url is required"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := Parse([]byte(tc.toml))
			require.Error(t, err)
			require.Contains(t, err.Error(), tc.want)
		})
	}
}

func TestValidateJoinsAllErrors(t *testing.T) {
	_, err := Parse([]byte("version = 2\n[defaults]\nchat=\"zzz\"\n"))
	require.ErrorContains(t, err, "unsupported config version 2")
	require.ErrorContains(t, err, "defaults.chat: unknown route")
}

func TestSchemaUpToDate(t *testing.T) {
	got, err := Schema()
	require.NoError(t, err)
	want, err := os.ReadFile("../../../spec/config.schema.json")
	require.NoError(t, err)
	require.Equal(t, string(want), string(got))
}

func TestPolicyBreakerDefaults(t *testing.T) {
	c, err := Parse([]byte(""))
	require.NoError(t, err)
	require.Equal(t, 5, c.Policy.BreakerFailures)
	require.Equal(t, 60*time.Second, c.Policy.BreakerWindow.Duration)
	require.Equal(t, 60*time.Second, c.Policy.BreakerOpen.Duration)
	require.Equal(t, "fail", c.Policy.OnContentFilter)
}

func TestValidateOnContentFilter(t *testing.T) {
	c, err := Parse([]byte("[policy]\non_content_filter = \"fallback\"\n"))
	require.NoError(t, err)
	require.Equal(t, "fallback", c.Policy.OnContentFilter)
	_, err = Parse([]byte("[policy]\non_content_filter = \"retry\"\n"))
	require.ErrorContains(t, err, "policy.on_content_filter")
}

func TestAcceptsAnthropicAndGemini(t *testing.T) {
	c, err := Parse([]byte("[[providers]]\nid = \"a\"\ntype = \"anthropic\"\n[[providers]]\nid = \"g\"\ntype = \"gemini\"\n"))
	require.NoError(t, err)
	require.Len(t, c.Providers, 2)
	_, err = Parse([]byte("[[providers]]\nid = \"x\"\ntype = \"bogus\"\n"))
	require.ErrorContains(t, err, "not supported yet")
}

func TestValidateErrorOrderDeterministic(t *testing.T) {
	src := "[defaults]\nchat=\"z1\"\nsearch=\"z2\"\nimage=\"z3\"\nvideo=\"z4\"\n" +
		"[policy]\ncooldown_429_base=\"-1s\"\ncooldown_max=\"-1s\"\nttft_timeout=\"-1s\"\nstream_idle_timeout=\"-1s\"\nconnect_timeout=\"-1s\"\nrequest_deadline=\"-1s\"\nbreaker_window=\"-1s\"\nbreaker_open=\"-1s\"\n"
	_, first := Parse([]byte(src))
	require.Error(t, first)
	for i := 0; i < 20; i++ {
		_, err := Parse([]byte(src))
		require.Equal(t, first.Error(), err.Error())
	}
	msg := first.Error()
	require.Less(t, strings.Index(msg, "defaults.chat"), strings.Index(msg, "defaults.video"))
	require.Less(t, strings.Index(msg, "policy.cooldown_429_base"), strings.Index(msg, "policy.breaker_open"))
}

func TestSchemaKeysDescriptionComplete(t *testing.T) {
	got, err := Schema()
	require.NoError(t, err)
	require.Contains(t, string(got), `keychain:\u003cname\u003e or env:\u003cVAR\u003e or file:\u003cpath\u003e`)
}

func TestValidateHeaders(t *testing.T) {
	base := "[[providers]]\nid=\"p\"\ntype=\"fake\"\n[providers.headers]\n"
	for _, h := range []string{"Authorization", "x-api-key", "X-Goog-Api-Key"} {
		_, err := Parse([]byte(base + h + "=\"plain-secret\"\n"))
		require.ErrorContains(t, err, "must be a keychain:, env: or file: reference", h)
		require.NotContains(t, err.Error(), "plain-secret")
		_, err = Parse([]byte(base + h + "=\"env:TOKEN\"\n"))
		require.NoError(t, err, h)
	}
	_, err := Parse([]byte(base + "X-Org=\"acme\"\n"))
	require.NoError(t, err)
}

func TestCategoryOfTable(t *testing.T) {
	want := map[string]string{
		"openai-compat": "chat", "anthropic": "chat", "gemini": "chat",
		"tavily": "search", "brave": "search", "serper": "search",
		"openai-image": "image", "bfl": "image", "stability": "image", "imagen": "image",
		"luma": "video", "veo": "video",
	}
	for typ, cat := range want {
		got, ok := CategoryOf(typ)
		require.True(t, ok, typ)
		require.Equal(t, cat, got, typ)
	}
	got, ok := CategoryOf("fake")
	require.True(t, ok)
	require.Equal(t, "", got)
	_, ok = CategoryOf("bogus")
	require.False(t, ok)

	c, err := Parse([]byte("[[providers]]\nid=\"t\"\ntype=\"tavily\"\n[[providers]]\nid=\"f\"\ntype=\"fake\"\n"))
	require.NoError(t, err)
	require.Equal(t, "search", c.Providers[0].Category)
	require.Equal(t, "chat", c.Providers[1].Category)
}

func TestCategoryMismatchRejected(t *testing.T) {
	_, err := Parse([]byte("[[providers]]\nid=\"t\"\ntype=\"tavily\"\ncategory=\"image\"\n"))
	require.ErrorContains(t, err, "providers[0].category \"image\": type \"tavily\" is a search provider")
	_, err = Parse([]byte("[[providers]]\nid=\"t\"\ntype=\"tavily\"\ncategory=\"search\"\n"))
	require.NoError(t, err)
	_, err = Parse([]byte("[[providers]]\nid=\"f\"\ntype=\"fake\"\ncategory=\"video\"\n"))
	require.NoError(t, err)
}

func TestRouteCategoryMustMatchProviders(t *testing.T) {
	prov := "[[providers]]\nid=\"t\"\ntype=\"tavily\"\n[[providers]]\nid=\"i\"\ntype=\"bfl\"\n"
	_, err := Parse([]byte(prov + "[[routes]]\nname=\"r\"\ncategory=\"search\"\ntargets=[{provider=\"t\"},{provider=\"i\"}]\n"))
	require.ErrorContains(t, err, "routes[0].targets[1]: provider \"i\" is image, route is search")
	_, err = Parse([]byte(prov + "[[routes]]\nname=\"r\"\ncategory=\"image\"\ntargets=[{model=\"i/flux-pro\"}]\n"))
	require.NoError(t, err)
	_, err = Parse([]byte(prov + "[[routes]]\nname=\"r\"\ntargets=[{model=\"t/x\"}]\n"))
	require.ErrorContains(t, err, "provider \"t\" is search, route is chat")
}

func TestToolTypesDefaultBaseURL(t *testing.T) {
	want := map[string]string{
		"tavily": "https://api.tavily.com", "brave": "https://api.search.brave.com", "serper": "https://google.serper.dev",
		"openai-image": "https://api.openai.com", "bfl": "https://api.bfl.ai", "stability": "https://api.stability.ai",
		"imagen": "https://generativelanguage.googleapis.com",
		"luma":   "https://api.lumalabs.ai", "veo": "https://generativelanguage.googleapis.com",
	}
	var src strings.Builder
	for typ := range want {
		src.WriteString("[[providers]]\nid=\"" + typ + "\"\ntype=\"" + typ + "\"\n")
	}
	src.WriteString("[[providers]]\nid=\"own\"\ntype=\"tavily\"\nbase_url=\"http://127.0.0.1:9\"\n")
	c, err := Parse([]byte(src.String()))
	require.NoError(t, err)
	for typ, u := range want {
		p, _ := c.Provider(typ)
		require.Equal(t, u, p.BaseURL, typ)
	}
	p, _ := c.Provider("own")
	require.Equal(t, "http://127.0.0.1:9", p.BaseURL)
}

func TestPolicyToolDefaults(t *testing.T) {
	c, err := Parse([]byte(""))
	require.NoError(t, err)
	require.Equal(t, 120*time.Second, c.Policy.ImageWait.Duration)
	require.Equal(t, 30*time.Minute, c.Policy.VideoPollMax.Duration)
	require.Equal(t, 0.0, c.Policy.MaxCostUSDPerJob)
	require.Equal(t, 0.0, c.Policy.DailyBudgetUSD)
}

func TestNegativeCostRejected(t *testing.T) {
	_, err := Parse([]byte("[policy]\nmax_cost_usd_per_job=-1\n"))
	require.ErrorContains(t, err, "policy.max_cost_usd_per_job: must not be negative")
	_, err = Parse([]byte("[policy]\ndaily_budget_usd=-0.5\n"))
	require.ErrorContains(t, err, "policy.daily_budget_usd: must not be negative")
	_, err = Parse([]byte("[[providers]]\nid=\"t\"\ntype=\"tavily\"\n[[routes]]\nname=\"r\"\ncategory=\"search\"\ntargets=[{provider=\"t\", max_daily_usd=-2}]\n"))
	require.ErrorContains(t, err, "routes[0].targets[0].max_daily_usd: must not be negative")
	c, err := Parse([]byte("[policy]\nmax_cost_usd_per_job=0.5\ndaily_budget_usd=3\n[[providers]]\nid=\"t\"\ntype=\"tavily\"\n[[routes]]\nname=\"r\"\ncategory=\"search\"\ntargets=[{provider=\"t\", max_daily_usd=1.5}]\n"))
	require.NoError(t, err)
	require.Equal(t, 1.5, c.Routes[0].Targets[0].MaxDailyUSD)
}

func TestNonFiniteCostRejected(t *testing.T) {
	for _, v := range []string{"nan", "inf", "-inf"} {
		_, err := Parse([]byte("[policy]\nmax_cost_usd_per_job=" + v + "\ndaily_budget_usd=" + v + "\n"))
		require.ErrorContains(t, err, "policy.max_cost_usd_per_job", v)
		require.ErrorContains(t, err, "policy.daily_budget_usd", v)
		_, err = Parse([]byte("[[providers]]\nid=\"t\"\ntype=\"tavily\"\n[[routes]]\nname=\"r\"\ncategory=\"search\"\ntargets=[{provider=\"t\", max_daily_usd=" + v + "}]\n"))
		require.ErrorContains(t, err, "max_daily_usd", v)
	}
}

func TestFakeScriptEntriesValidated(t *testing.T) {
	prov := func(extra string) string {
		return "[[providers]]\nid=\"f\"\ntype=\"fake\"\ncategory=\"video\"\n[providers.fake]\n" + extra
	}
	for _, ok := range []string{
		`script=["ok","429:3","401","500","400","400:context_length","quota","content_filter","ttft:50ms","drop:2"]`,
		`poll_script=["queued","running","running:0","running:0.5","running:1","succeeded","failed","500"]`,
	} {
		_, err := Parse([]byte(prov(ok)))
		require.NoError(t, err, ok)
	}
	for _, tc := range []struct{ toml, want string }{
		{`script=["ok","bogus"]`, "providers[0].fake.script[1]"},
		{`script=["ttft:abc"]`, "ttft needs"},
		{`script=["drop:-1"]`, "drop needs"},
		{`poll_script=["running:NaN"]`, "providers[0].fake.poll_script[0]"},
		{`poll_script=["running:Inf"]`, "progress must be"},
		{`poll_script=["running:1.5"]`, "progress must be"},
		{`poll_script=["running:-0.1"]`, "progress must be"},
		{`poll_script=["done"]`, "unknown entry"},
	} {
		_, err := Parse([]byte(prov(tc.toml)))
		require.ErrorContains(t, err, tc.want, tc.toml)
	}
}
