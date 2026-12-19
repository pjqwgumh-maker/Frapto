// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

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
	defer func() { _ = s.Close() }()
	require.NoError(t, s.PutJob(context.Background(), job("job_1", "queued", time.Now())))
	rows, err := s.UsageDaily(context.Background(), time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC))
	require.NoError(t, err)
	require.Len(t, rows, 1)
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
	done := make(chan error, 1)
	go func() {
		var err error
		for i := 0; i < 50 && err == nil; i++ {
			err = s.PutJob(ctx, job("job_c", "running", now))
		}
		done <- err
	}()
	for i := 0; i < 50; i++ {
		r.Record(rec("req_"+string(rune('a'+i%26))+string(rune('A'+i/26)), now, "b/m", 200))
	}
	require.NoError(t, <-done)
	require.NoError(t, r.Close())
}
