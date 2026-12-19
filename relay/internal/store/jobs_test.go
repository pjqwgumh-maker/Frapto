// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/require"
	_ "modernc.org/sqlite"
)

func job(id, state string, created time.Time) JobRecord {
	return JobRecord{
		ID: id, Kind: "video", State: state, Route: "video", Target: "luma/ray-2",
		ProviderID: "luma", KeyName: "k1", UpstreamID: "up_" + id, Progress: 0.5,
		EstCostUSD: 1.25, CreatedAt: created, UpdatedAt: created,
	}
}

func TestMigrateAddsJobsTable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.db")
	// Build a 1b database: only the first two migrations.
	db, err := sql.Open("sqlite", path)
	require.NoError(t, err)
	_, err = db.Exec(`CREATE TABLE schema_version (version INTEGER NOT NULL)`)
	require.NoError(t, err)
	for i := 0; i < 2; i++ {
		_, err = db.Exec(migrations[i])
		require.NoError(t, err)
		_, err = db.Exec(`INSERT INTO schema_version (version) VALUES (?)`, i+1)
		require.NoError(t, err)
	}
	_, err = db.Exec(`INSERT INTO usage_daily (day, provider, model, prompt_tokens, completion_tokens, cost_usd)
		VALUES ('2026-12-01','p','m',1,2,0.5)`)
	require.NoError(t, err)
	require.NoError(t, db.Close())

	s, err := Open(path)
	require.NoError(t, err)
	require.NoError(t, s.PutJob(context.Background(), job("job_1", "queued", time.Now())))
	rows, err := s.UsageDaily(context.Background(), time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC))
	require.NoError(t, err)
	require.Len(t, rows, 1)
	var tool int
	require.NoError(t, s.db.QueryRow(`SELECT tool FROM usage_daily WHERE provider='p'`).Scan(&tool))
	require.Equal(t, 0, tool)
	require.NoError(t, s.Close())

	s, err = Open(path) // second open: migrations are idempotent
	require.NoError(t, err)
	defer func() { _ = s.Close() }()
	var n int
	require.NoError(t, s.db.QueryRow(`SELECT COUNT(*) FROM schema_version`).Scan(&n))
	require.Equal(t, len(migrations), n)
	_, ok, err := s.GetJob(context.Background(), "job_1")
	require.NoError(t, err)
	require.True(t, ok)
}

func TestPutGetJobRoundTrip(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	j := job("job_1", "running", now)
	require.NoError(t, s.PutJob(ctx, j))
	got, ok, err := s.GetJob(ctx, "job_1")
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, j, got)

	fin := now.Add(time.Minute)
	j.State, j.FileID, j.FinishedAt, j.UpdatedAt, j.Progress = "succeeded", "file_X", &fin, fin, 1
	require.NoError(t, s.PutJob(ctx, j)) // upsert
	got, _, err = s.GetJob(ctx, "job_1")
	require.NoError(t, err)
	require.Equal(t, j, got)
	require.NotNil(t, got.FinishedAt)

	_, ok, err = s.GetJob(ctx, "job_nope")
	require.NoError(t, err)
	require.False(t, ok)
}

func TestListJobsByState(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	now := time.Now().UTC()
	require.NoError(t, s.PutJob(ctx, job("job_a", "running", now.Add(-2*time.Minute))))
	require.NoError(t, s.PutJob(ctx, job("job_b", "queued", now.Add(-time.Minute))))
	require.NoError(t, s.PutJob(ctx, job("job_c", "succeeded", now)))

	got, err := s.ListJobs(ctx, []string{"queued", "running"}, 10)
	require.NoError(t, err)
	require.Len(t, got, 2)
	require.Equal(t, "job_b", got[0].ID) // newest first

	all, err := s.ListJobs(ctx, nil, 2)
	require.NoError(t, err)
	require.Len(t, all, 2)
}

func TestPruneJobsReturnsFileIDs(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	now := time.Now().UTC()
	old := job("job_old", "succeeded", now.Add(-8*24*time.Hour))
	old.FileID = "file_OLD"
	fresh := job("job_new", "succeeded", now.Add(-6*24*time.Hour))
	fresh.FileID = "file_NEW"
	require.NoError(t, s.PutJob(ctx, old))
	require.NoError(t, s.PutJob(ctx, fresh))

	ids, err := s.PruneJobs(ctx, 7*24*time.Hour)
	require.NoError(t, err)
	require.Equal(t, []string{"file_OLD"}, ids)
	_, ok, _ := s.GetJob(ctx, "job_old")
	require.False(t, ok)
	_, ok, _ = s.GetJob(ctx, "job_new")
	require.True(t, ok)
}

func TestSpentTodayUTC(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	d1 := time.Date(2026, 12, 19, 23, 59, 0, 0, time.UTC)
	d2 := time.Date(2026, 12, 20, 0, 1, 0, 0, time.UTC)
	require.NoError(t, s.AddToolUsage(ctx, d1, "luma", "ray-2", 1.5))
	require.NoError(t, s.AddToolUsage(ctx, d1, "luma", "ray-2", 0.5))
	require.NoError(t, s.AddToolUsage(ctx, d1, "tavily", "tavily", 0.25))
	require.NoError(t, s.AddToolUsage(ctx, d2, "luma", "ray-2", 4))
	// chat usage on the same day must not count towards tool totals
	require.NoError(t, s.insert(rec("req_1", d1, "chatp/m", 200)))

	// a non-UTC time on the same UTC day lands in the same bucket
	jst := time.FixedZone("JST", 9*3600)
	got, err := s.SpentToday(ctx, d1.In(jst), "luma", "ray-2")
	require.NoError(t, err)
	require.InDelta(t, 2.0, got, 1e-9)

	all, err := s.SpentToday(ctx, d1, "", "")
	require.NoError(t, err)
	require.InDelta(t, 2.25, all, 1e-9)

	next, err := s.SpentToday(ctx, d2, "", "")
	require.NoError(t, err)
	require.InDelta(t, 4.0, next, 1e-9)

	prov, err := s.SpentToday(ctx, d1, "luma", "")
	require.NoError(t, err)
	require.InDelta(t, 2.0, prov, 1e-9)
}

func TestPutJobConcurrentWithRecorder(t *testing.T) {
	s := openTemp(t)
	r := NewRecorder(s, nil)
	ctx := context.Background()
	now := time.Now()
	done := make(chan error, 4)
	for w := 0; w < 4; w++ {
		go func(w int) {
			var err error
			for i := 0; i < 50 && err == nil; i++ {
				err = s.PutJob(ctx, job(fmt.Sprintf("job_%d", w), "running", now))
			}
			done <- err
		}(w)
	}
	for i := 0; i < 50; i++ {
		r.Record(rec(fmt.Sprintf("req_%03d", i), now, "b/m", 200))
	}
	for w := 0; w < 4; w++ {
		require.NoError(t, <-done)
	}
	require.NoError(t, r.Close())
	reqs, err := s.ListRequests(ctx, RequestFilter{Limit: 100})
	require.NoError(t, err)
	require.Len(t, reqs, 50)
	jobs, err := s.ListJobs(ctx, nil, 100)
	require.NoError(t, err)
	require.Len(t, jobs, 4)
}

func TestPutJobCancelledContext(t *testing.T) {
	s := openTemp(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	require.Error(t, s.PutJob(ctx, job("job_x", "queued", time.Now())))
	_, ok, err := s.GetJob(context.Background(), "job_x")
	require.NoError(t, err)
	require.False(t, ok)
}

func TestToolCostCountedOnceWithRecorder(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	day := time.Date(2026, 12, 19, 10, 0, 0, 0, time.UTC)
	r := NewRecorder(s, nil)
	tr := rec("req_tool", day, "luma/ray-2", 200)
	tr.Tool, tr.CostUSD = true, 1.5
	r.Record(tr)
	// a chat request on the same provider id, other model
	cr := rec("req_chat", day, "luma/chatmodel", 200)
	cr.CostUSD = 9
	r.Record(cr)
	require.NoError(t, r.Close())
	require.NoError(t, s.AddToolUsage(ctx, day, "luma", "ray-2", 1.5))

	got, err := s.SpentToday(ctx, day, "luma", "")
	require.NoError(t, err)
	require.InDelta(t, 1.5, got, 1e-9)
	got, err = s.SpentToday(ctx, day, "", "")
	require.NoError(t, err)
	require.InDelta(t, 1.5, got, 1e-9)
	got, err = s.SpentToday(ctx, day, "luma", "chatmodel")
	require.NoError(t, err)
	require.Zero(t, got)
}

func TestPutJobTruncatesErrMessage(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	j := job("job_1", "failed", time.Now())
	j.ErrMessage = strings.Repeat("é", 300) // 2 bytes each
	require.NoError(t, s.PutJob(ctx, j))
	got, _, err := s.GetJob(ctx, "job_1")
	require.NoError(t, err)
	require.LessOrEqual(t, len(got.ErrMessage), 200)
	require.True(t, utf8.ValidString(got.ErrMessage))
	require.NotEmpty(t, got.ErrMessage)
}

func TestPutJobTerminalStateSticks(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	for _, term := range []string{"succeeded", "failed", "canceled"} {
		id := "job_" + term
		j := job(id, term, now)
		require.NoError(t, s.PutJob(ctx, j))
		late := j
		late.State, late.Progress = "running", 0.1
		require.NoError(t, s.PutJob(ctx, late))
		got, _, err := s.GetJob(ctx, id)
		require.NoError(t, err)
		require.Equal(t, term, got.State)
		require.Equal(t, 0.5, got.Progress)
	}
	// terminal -> other terminal is allowed (e.g. canceled -> failed is a caller decision)
	j := job("job_t2", "failed", now)
	require.NoError(t, s.PutJob(ctx, j))
	j.State = "canceled"
	require.NoError(t, s.PutJob(ctx, j))
	got, _, _ := s.GetJob(ctx, "job_t2")
	require.Equal(t, "canceled", got.State)
}

func TestPutJobKeepsCreatedAt(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	j := job("job_1", "queued", now)
	require.NoError(t, s.PutJob(ctx, j))
	j.State, j.CreatedAt, j.UpdatedAt = "running", now.Add(time.Hour), now.Add(time.Minute)
	require.NoError(t, s.PutJob(ctx, j))
	got, _, err := s.GetJob(ctx, "job_1")
	require.NoError(t, err)
	require.Equal(t, "running", got.State)
	require.Equal(t, now, got.CreatedAt)
	require.Equal(t, now.Add(time.Minute), got.UpdatedAt)
}

func TestUsageDailyMarksToolRows(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	day := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	require.NoError(t, s.AddToolUsage(ctx, day, "tavily", "tavily", 0.25))
	_, err := s.db.Exec(`INSERT INTO usage_daily (day, provider, model, prompt_tokens, completion_tokens, cost_usd)
		VALUES ('2026-12-19','a','m',10,5,0.5)`)
	require.NoError(t, err)

	rows, err := s.UsageDaily(ctx, day.Add(-time.Hour))
	require.NoError(t, err)
	require.Len(t, rows, 2)
	byProvider := map[string]UsageRow{}
	for _, r := range rows {
		byProvider[r.Provider] = r
	}
	require.False(t, byProvider["a"].Tool)
	require.True(t, byProvider["tavily"].Tool)
	require.InDelta(t, 0.25, byProvider["tavily"].CostUSD, 1e-9)
}
