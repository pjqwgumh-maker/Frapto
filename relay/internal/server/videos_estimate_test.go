// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// seedJob stores a finished-or-not job row directly (no poller runs for it).
func (ve *videoEnv) seedJob(t *testing.T, n int, state string) string {
	t.Helper()
	at := time.Date(2026, 12, 19, 0, 0, n, 0, time.UTC)
	id := "job_" + strings.Repeat("0", 26-len(fmt.Sprint(n))) + fmt.Sprint(n)
	require.NoError(t, ve.st.PutJob(context.Background(), store.JobRecord{
		ID: id, Kind: "video", State: state, Target: "v1/m", ProviderID: "v1", UpstreamID: "up-secret",
		EstCostUSD: 0.5, CreatedAt: at, UpdatedAt: at,
	}))
	return id
}

func (ve *videoEnv) listJobs(t *testing.T, query string) (int, []map[string]any, string) {
	t.Helper()
	resp := ve.do(t, "GET", "/frapto/v1/jobs"+query, nil, nil)
	raw, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	var out struct {
		Jobs []map[string]any `json:"jobs"`
	}
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out.Jobs, string(raw)
}

func (ve *videoEnv) estimate(t *testing.T, body string) (int, map[string]any) {
	t.Helper()
	resp := ve.do(t, "POST", "/frapto/v1/videos:estimate", strings.NewReader(body), nil)
	var out map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&out))
	return resp.StatusCode, out
}

func TestJobsListNewestFirstAndStateFilter(t *testing.T) {
	ve := newVideoEnv(t, nil, map[string][]string{"v1": {"running:0.5"}}, nil)
	a := ve.seedJob(t, 1, "running")
	b := ve.seedJob(t, 2, "failed")
	c := ve.seedJob(t, 3, "canceled")
	code, jobs, raw := ve.listJobs(t, "")
	require.Equal(t, 200, code)
	require.Len(t, jobs, 3)
	require.Equal(t, []any{c, b, a}, []any{jobs[0]["id"], jobs[1]["id"], jobs[2]["id"]}, "newest first")
	require.NotContains(t, raw, "up-secret", "the upstream job id never leaves the relay")
	require.Contains(t, jobs[0], "state")
	require.Contains(t, jobs[0], "est_cost_usd")

	_, jobs, _ = ve.listJobs(t, "?state=canceled")
	require.Len(t, jobs, 1)
	require.Equal(t, c, jobs[0]["id"])
	_, jobs, _ = ve.listJobs(t, "?state=canceled,running")
	require.Len(t, jobs, 2)
	_, jobs, _ = ve.listJobs(t, "?state=succeeded")
	require.Empty(t, jobs)
}

func TestJobsListHasNoUpstreamDetail(t *testing.T) {
	ve := newVideoEnv(t, nil, map[string][]string{"v1": {"running:0.5", "succeeded"}}, nil)
	_, out := ve.post(t, `{"prompt":"a secret prompt"}`)
	ve.waitJob(t, out["job_id"].(string), "succeeded")
	_, jobs, raw := ve.listJobs(t, "")
	require.Len(t, jobs, 1)
	require.NotNil(t, jobs[0]["result"])
	for _, bad := range []string{"upstream", "example.invalid", "a secret prompt", "fake-v1"} {
		require.NotContains(t, raw, bad)
	}
}

func TestJobsListDedupesStates(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	ve.seedJob(t, 1, "running")
	ve.seedJob(t, 2, "failed")
	// A long, repetitive state list is reduced to its distinct states.
	code, jobs, _ := ve.listJobs(t, "?state="+strings.Repeat("running,", 500)+"failed")
	require.Equal(t, 200, code)
	require.Len(t, jobs, 2)
	// More than the five known states can never be distinct: 400.
	code, _, _ = ve.listJobs(t, "?state=queued,running,succeeded,failed,canceled,extra")
	require.Equal(t, 400, code)
}

func TestJobsListRejectsBadQuery(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	for _, q := range []string{"?state=bogus", "?state=running,bogus", "?limit=0", "?limit=51", "?limit=x"} {
		code, _, _ := ve.listJobs(t, q)
		require.Equal(t, 400, code, q)
	}
	code, jobs, raw := ve.listJobs(t, "")
	require.Equal(t, 200, code)
	require.Empty(t, jobs)
	require.Contains(t, raw, `"jobs":[]`, "an empty list is [] not null")
}

func TestJobsListIsBounded(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	for i := 1; i <= 55; i++ {
		ve.seedJob(t, i, "succeeded")
	}
	_, jobs, _ := ve.listJobs(t, "")
	require.Len(t, jobs, 50, "default page is the latest 50")
	require.Equal(t, "job_00000000000000000000000055", jobs[0]["id"])
	_, jobs, _ = ve.listJobs(t, "?limit=7")
	require.Len(t, jobs, 7)
}

func TestVideoEstimateDoesNotBill(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	code, out := ve.estimate(t, `{"prompt":"a secret prompt","duration_sec":5}`)
	require.Equal(t, 200, code, "%v", out)
	// fake video: 0.10 USD per second x 5 s x 1.25 safety margin.
	require.InDelta(t, 0.625, out["est_cost_usd"], 1e-9)
	require.Equal(t, true, out["known"])
	ts := out["targets"].([]any)
	require.Len(t, ts, 2)
	t0 := ts[0].(map[string]any)
	require.Equal(t, "v1/m", t0["target"])
	require.InDelta(t, 0.625, t0["est_cost_usd"], 1e-9)
	require.EqualValues(t, 5, t0["duration_sec"])

	// Nothing was submitted, recorded, reserved or spent.
	js, err := ve.st.ListJobs(context.Background(), nil, 10)
	require.NoError(t, err)
	require.Empty(t, js)
	require.NoError(t, ve.rec.Close())
	spent, err := ve.st.SpentToday(context.Background(), time.Now().UTC(), "", "")
	require.NoError(t, err)
	require.Zero(t, spent)
}

func TestVideoEstimateMatchesSubmitEstimate(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	_, est := ve.estimate(t, `{"prompt":"p","duration_sec":7}`)
	code, sub := ve.post(t, `{"prompt":"p","duration_sec":7}`)
	require.Equal(t, 202, code)
	require.InDelta(t, sub["frapto"].(map[string]any)["est_cost_usd"], est["est_cost_usd"], 1e-9)
}

func TestVideoEstimateHonoursCostPolicy(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, func(c *config.Config) { c.Policy.DailyBudgetUSD = 0.2 })
	code, out := ve.estimate(t, `{"prompt":"p","duration_sec":5}`)
	require.Equal(t, 402, code)
	require.Equal(t, "daily_budget_exceeded", out["error"].(map[string]any)["type"])

	ve2 := newVideoEnv(t, nil, nil, nil)
	code, out = ve2.estimate(t, `{"prompt":"p","duration_sec":5,"max_cost_usd":0.01}`)
	require.Equal(t, 402, code)
	require.Equal(t, "cost_cap_exceeded", out["error"].(map[string]any)["type"])
}

func TestVideoEstimateValidatesLikeSubmit(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	for _, body := range []string{`{}`, `{`, `{"prompt":"p","duration_sec":0}`, `{"prompt":"p","aspect_ratio":"wide"}`, `{"prompt":"p","max_cost_usd":-1}`} {
		code, _ := ve.estimate(t, body)
		require.Equal(t, 400, code, body)
	}
	code, _ := ve.estimate(t, `{"prompt":"p","model":"nope/x"}`)
	require.Equal(t, 404, code)
}

func TestVideoEstimateRequiresToken(t *testing.T) {
	ve := newVideoEnv(t, nil, nil, nil)
	resp := ve.do(t, "POST", "/frapto/v1/videos:estimate", strings.NewReader(`{"prompt":"p"}`), map[string]string{"Authorization": "Bearer wrong"})
	require.Equal(t, 401, resp.StatusCode)
}
