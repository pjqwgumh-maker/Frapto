// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const imgBody = `{"prompt":"a red cat","n":1,"size":"1024x1024"}`

func TestImagesURLThenFetchFile(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	resp := postJSON(t, e.env, "/v1/images/generations", `{"prompt":"a red cat","n":2,"size":"1024x1024"}`)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "img", resp.Header.Get("X-Frapto-Route"))
	require.Equal(t, "i1/m", resp.Header.Get("X-Frapto-Target"))
	m := decode(t, resp)
	require.NotZero(t, m["created"])
	data := m["data"].([]any)
	require.Len(t, data, 2)
	url := data[0].(map[string]any)["url"].(string)
	require.Regexp(t, `^/frapto/v1/files/file_[0-9A-HJKMNP-TV-Z]{26}$`, url)
	require.NotContains(t, data[0], "b64_json")

	f := e.do(t, "GET", url, nil, nil)
	require.Equal(t, 200, f.StatusCode)
	require.Equal(t, "image/png", f.Header.Get("Content-Type"))
	body, err := io.ReadAll(f.Body)
	require.NoError(t, err)
	require.Equal(t, []byte("\x89PNG"), body[:4])

	fr := m["frapto"].(map[string]any)
	require.Equal(t, "i1/m", fr["target"])
	require.EqualValues(t, 1, fr["attempts"])
	require.Contains(t, fr, "cost_usd")
}

func TestImagesB64JSON(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	resp := postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","response_format":"b64_json"}`)
	require.Equal(t, 200, resp.StatusCode)
	d := decode(t, resp)["data"].([]any)
	require.Len(t, d, 1)
	raw, err := base64.StdEncoding.DecodeString(d[0].(map[string]any)["b64_json"].(string))
	require.NoError(t, err)
	require.Equal(t, []byte("\x89PNG"), raw[:4])
	require.NotContains(t, d[0], "url")
	// saved as well
	ents, err := filepath.Glob(filepath.Join(e.dir, "media", "file_*"))
	require.NoError(t, err)
	require.Len(t, ents, 1)
}

func TestImagesValidation(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	for _, body := range []string{
		`{}`, `{"prompt":""}`, `{"prompt":"p","n":0}`, `{"prompt":"p","n":11}`, `{"prompt":"p","n":-1}`,
		`{"prompt":"p","response_format":"gif"}`, `{"prompt":"p","max_cost_usd":-1}`, `bad`,
	} {
		resp := postJSON(t, e.env, "/v1/images/generations", body)
		require.Equal(t, 400, resp.StatusCode, body)
		require.Equal(t, "invalid_request", errType(t, resp), body)
	}
	require.Equal(t, 0, e.mediaFiles())
}

func (te *toolsEnv) mediaFiles() int {
	ents, _ := filepath.Glob(filepath.Join(te.dir, "media", "file_*"))
	return len(ents)
}

func TestImagesCategoryMismatchAndUnknown(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	resp := postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","model":"srch"}`)
	require.Equal(t, 400, resp.StatusCode)
	resp = postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","model":"nope"}`)
	require.Equal(t, 404, resp.StatusCode)
	resp = postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","model":"i2/m"}`)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "i2/m", resp.Header.Get("X-Frapto-Target"))
}

// roundingImage is a fake image adapter that supports only 1024x1024.
type roundingImage struct{ *toolfake.ImageAdapter }

func (r roundingImage) Generate(ctx context.Context, t chat.Target, k secrets.Secret, req tool.ImageRequest) (*tool.ImageResponse, error) {
	resp, err := r.ImageAdapter.Generate(ctx, t, k, req)
	if err != nil {
		return nil, err
	}
	if req.Size != "1024x1024" {
		resp.Adjusted = map[string]string{"size": "1024x1024"}
	}
	return resp, nil
}

func newRoundingEnv(t *testing.T, mut func(*config.Config)) *toolsEnv {
	t.Helper()
	e := newToolsEnv(t, nil, mut)
	reg := tool.NewRegistry()
	reg.RegisterSearch("fake", toolfake.NewSearch())
	reg.RegisterImage("fake", roundingImage{toolfake.NewImage()})
	reg.RegisterVideo("fake", toolfake.NewVideo())
	// the env's router shares the ledger over the store
	e.rt.SetTools(reg, cost.NewLedger(e.st, nil))
	return e
}

func TestSizeRoundingDisclosed(t *testing.T) {
	e := newRoundingEnv(t, nil)
	resp := postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","size":"1000x1000"}`)
	require.Equal(t, 200, resp.StatusCode)
	fr := decode(t, resp)["frapto"].(map[string]any)
	adj := fr["adjusted"].(map[string]any)
	require.Equal(t, "1024x1024", adj["size"])

	resp = postJSON(t, e.env, "/v1/images/generations", imgBody)
	fr = decode(t, resp)["frapto"].(map[string]any)
	require.NotContains(t, fr, "adjusted")
}

func TestCostScalesWithN(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	cost1 := costOf(t, postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","n":1,"size":"1024x1024"}`))
	cost3 := costOf(t, postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","n":3,"size":"1024x1024"}`))
	require.Positive(t, cost1)
	require.InDelta(t, 3*cost1, cost3, 1e-12)
}

func costOf(t *testing.T, resp *http.Response) float64 {
	t.Helper()
	require.Equal(t, 200, resp.StatusCode)
	return decode(t, resp)["frapto"].(map[string]any)["cost_usd"].(float64)
}

func TestImagesCostCap402(t *testing.T) {
	e := newToolsEnv(t, nil, func(c *config.Config) { c.Policy.MaxCostUSDPerJob = 0.0000001 })
	resp := postJSON(t, e.env, "/v1/images/generations", imgBody)
	require.Equal(t, 402, resp.StatusCode)
	require.Equal(t, "cost_cap_exceeded", errType(t, resp))

	e = newToolsEnv(t, nil, nil)
	resp = postJSON(t, e.env, "/v1/images/generations", `{"prompt":"p","max_cost_usd":0.0000001}`)
	require.Equal(t, 402, resp.StatusCode)
	require.Equal(t, "cost_cap_exceeded", errType(t, resp))
}

func TestImagesTimeoutUsesImageWait(t *testing.T) {
	e := newToolsEnv(t, map[string][]string{"i1": {"ttft:5s"}, "i2": {"ttft:5s"}}, func(c *config.Config) {
		c.Policy.ImageWait = config.Duration{Duration: 100 * time.Millisecond}
	})
	start := time.Now()
	resp := postJSON(t, e.env, "/v1/images/generations", imgBody)
	require.Equal(t, 503, resp.StatusCode)
	require.Less(t, time.Since(start), 3*time.Second)
	require.Equal(t, "all_targets_failed", errType(t, resp))
}

func TestImagesRecordIsTool(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	const prompt = "unique prompt text for the record check"
	resp := postJSON(t, e.env, "/v1/images/generations", `{"prompt":"`+prompt+`"}`)
	require.Equal(t, 200, resp.StatusCode)
	_, _ = io.Copy(io.Discard, resp.Body)
	recs := e.records(t)
	require.Len(t, recs, 1)
	require.Equal(t, "img", recs[0].Route)
	require.Equal(t, "i1/m", recs[0].Target)
	require.Positive(t, recs[0].CostUSD)
	// the cost is counted once (Tool=true keeps insert from adding it again)
	spent, err := e.st.SpentToday(context.Background(), time.Now().UTC(), "i1", "m")
	require.NoError(t, err)
	require.InDelta(t, recs[0].CostUSD, spent, 1e-12)
	rows, err := e.st.UsageDaily(context.Background(), time.Now().Add(-48*time.Hour))
	require.NoError(t, err)
	total := 0.0
	for _, u := range rows {
		total += u.CostUSD
	}
	require.InDelta(t, recs[0].CostUSD, total, 1e-12, "the cost must not be added a second time by the request insert")
	require.NotContains(t, e.logs.String(), prompt)
}

func TestImagesLimits(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	for _, body := range []string{
		`{"prompt":"` + strings.Repeat("a", 32<<10+1) + `"}`,
		`{"prompt":"p","size":"big"}`, `{"prompt":"p","size":"0x10"}`, `{"prompt":"p","size":"8193x10"}`,
		`{"prompt":"p","size":"10x-1"}`, `{"prompt":"p","size":"1024x1024x1"}`,
		`{"prompt":"p","quality":"` + strings.Repeat("q", 33) + `"}`, `{"prompt":"p","quality":"a b"}`,
	} {
		resp := postJSON(t, e.env, "/v1/images/generations", body)
		require.Equal(t, 400, resp.StatusCode, body[:min(40, len(body))])
	}
	for _, body := range []string{`{"prompt":"p","size":"8192x1","quality":"hd"}`, `{"prompt":"` + strings.Repeat("a", 32<<10) + `"}`} {
		require.Equal(t, 200, postJSON(t, e.env, "/v1/images/generations", body).StatusCode)
	}
}

type emptyImage struct{}

func (emptyImage) Generate(context.Context, chat.Target, secrets.Secret, tool.ImageRequest) (*tool.ImageResponse, error) {
	return &tool.ImageResponse{}, nil
}

func TestImagesZeroImagesIsUpstreamError(t *testing.T) {
	e := newToolsEnv(t, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 1 })
	reg := tool.NewRegistry()
	reg.RegisterImage("fake", emptyImage{})
	e.rt.SetTools(reg, cost.NewLedger(e.st, nil))
	resp := postJSON(t, e.env, "/v1/images/generations", imgBody)
	require.Equal(t, 503, resp.StatusCode)
	require.Equal(t, "upstream_error", errType(t, resp))
	spent, err := e.st.SpentToday(context.Background(), time.Now().UTC(), "", "")
	require.NoError(t, err)
	require.Zero(t, spent)
	require.Zero(t, e.mediaFiles())
}

func TestImageDirectSpecRespectsRouteDailyCap402(t *testing.T) {
	e := newToolsEnv(t, nil, func(c *config.Config) {
		for i := range c.Routes {
			if c.Routes[i].Name == "img" {
				c.Routes[i].Targets[0].MaxDailyUSD = 0.0000001
			}
		}
	})
	resp := postJSON(t, e.env, "/v1/images/generations", `{"model":"i1/m","prompt":"p"}`)
	require.Equal(t, 402, resp.StatusCode)
	require.Equal(t, "daily_budget_exceeded", errType(t, resp))
}
