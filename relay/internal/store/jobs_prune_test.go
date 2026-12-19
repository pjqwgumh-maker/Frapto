// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestPruneJobsKeepsUnfinishedJobs(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	old := time.Now().UTC().Add(-30 * 24 * time.Hour)
	for _, st := range []string{"queued", "running", "succeeded", "failed", "canceled"} {
		j := job("job_"+st, st, old)
		j.FileID = "file_" + st
		require.NoError(t, s.PutJob(ctx, j))
	}
	ids, err := s.PruneJobs(ctx, 7*24*time.Hour)
	require.NoError(t, err)
	require.ElementsMatch(t, []string{"file_succeeded", "file_failed", "file_canceled"}, ids)
	for _, st := range []string{"queued", "running"} {
		_, ok, _ := s.GetJob(ctx, "job_"+st)
		require.True(t, ok, st+" survives the sweep")
	}
	for _, st := range []string{"succeeded", "failed", "canceled"} {
		_, ok, _ := s.GetJob(ctx, "job_"+st)
		require.False(t, ok, st)
	}
}

func TestListUnfinishedJobsPages(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	now := time.Now().UTC()
	for i := 0; i < 7; i++ {
		st := "running"
		if i == 3 {
			st = "succeeded"
		}
		require.NoError(t, s.PutJob(ctx, job(fmt.Sprintf("job_%02d", i), st, now)))
	}
	var got []string
	after := ""
	for {
		page, err := s.ListUnfinishedJobs(ctx, after, 2)
		require.NoError(t, err)
		if len(page) == 0 {
			break
		}
		for _, j := range page {
			got = append(got, j.ID)
		}
		after = page[len(page)-1].ID
	}
	require.Equal(t, []string{"job_00", "job_01", "job_02", "job_04", "job_05", "job_06"}, got)
}

func TestCountUnfinishedJobs(t *testing.T) {
	s := openTemp(t)
	ctx := context.Background()
	now := time.Now().UTC()
	for i, st := range []string{"queued", "running", "succeeded", "failed", "canceled"} {
		require.NoError(t, s.PutJob(ctx, job(fmt.Sprintf("job_%d", i), st, now)))
	}
	n, err := s.CountUnfinishedJobs(ctx)
	require.NoError(t, err)
	require.Equal(t, 2, n)
}
