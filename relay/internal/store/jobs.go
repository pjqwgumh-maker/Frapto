// SPDX-License-Identifier: Apache-2.0
package store

import (
	"context"
	"database/sql"
	"time"
	"unicode/utf8"
)

// JobRecord is one async tool job (a video generation). It never holds the
// prompt or any upstream URL.
type JobRecord struct {
	ID, Kind, State, Route, Target, ProviderID, KeyName, UpstreamID string
	Progress, EstCostUSD                                            float64
	FileID, ErrClass, ErrMessage                                    string
	CreatedAt, UpdatedAt                                            time.Time
	FinishedAt                                                      *time.Time
}

const jobCols = `id, kind, state, route, target, provider_id, key_name, upstream_id,
	progress, est_cost_usd, file_id, err_class, err_message, created_at, updated_at, finished_at`

// maxErrMessage caps err_message as defence in depth.
const maxErrMessage = 200

func truncateBytes(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// PutJob inserts or updates the job row. Callers must pass ErrMessage through
// tool.Scrub (the store only truncates it to 200 bytes) and must never put a
// URL in UpstreamID. created_at is never rewritten, and a job already in a
// terminal state (succeeded, failed, canceled) is never moved back to a
// non-terminal state. Unlike request records it is
// written synchronously, because a lost job state change would lose track of
// money already spent upstream. This is safe with the single connection
// (SetMaxOpenConns(1)): the call just queues behind the Recorder's writer on
// that connection, so SQLite still sees one writer at a time.
func (s *Store) PutJob(ctx context.Context, j JobRecord) error {
	j.ErrMessage = truncateBytes(j.ErrMessage, maxErrMessage)
	var fin any
	if j.FinishedAt != nil {
		fin = j.FinishedAt.UnixMilli()
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO jobs (`+jobCols+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT (id) DO UPDATE SET
			kind=excluded.kind, state=excluded.state, route=excluded.route, target=excluded.target,
			provider_id=excluded.provider_id, key_name=excluded.key_name, upstream_id=excluded.upstream_id,
			progress=excluded.progress, est_cost_usd=excluded.est_cost_usd, file_id=excluded.file_id,
			err_class=excluded.err_class, err_message=excluded.err_message,
			updated_at=excluded.updated_at, finished_at=excluded.finished_at
		WHERE jobs.state NOT IN ('succeeded','failed','canceled')
		   OR excluded.state IN ('succeeded','failed','canceled')`,
		j.ID, j.Kind, j.State, j.Route, j.Target, j.ProviderID, j.KeyName, j.UpstreamID,
		j.Progress, j.EstCostUSD, j.FileID, j.ErrClass, j.ErrMessage,
		j.CreatedAt.UnixMilli(), j.UpdatedAt.UnixMilli(), fin)
	return err
}

type scanner interface{ Scan(dest ...any) error }

func scanJob(r scanner) (JobRecord, error) {
	var j JobRecord
	var created, updated int64
	var fin sql.NullInt64
	if err := r.Scan(&j.ID, &j.Kind, &j.State, &j.Route, &j.Target, &j.ProviderID, &j.KeyName, &j.UpstreamID,
		&j.Progress, &j.EstCostUSD, &j.FileID, &j.ErrClass, &j.ErrMessage, &created, &updated, &fin); err != nil {
		return JobRecord{}, err
	}
	j.CreatedAt = time.UnixMilli(created).UTC()
	j.UpdatedAt = time.UnixMilli(updated).UTC()
	if fin.Valid {
		t := time.UnixMilli(fin.Int64).UTC()
		j.FinishedAt = &t
	}
	return j, nil
}

// GetJob returns the job with the given id.
func (s *Store) GetJob(ctx context.Context, id string) (JobRecord, bool, error) {
	j, err := scanJob(s.db.QueryRowContext(ctx, `SELECT `+jobCols+` FROM jobs WHERE id = ?`, id))
	if err == sql.ErrNoRows {
		return JobRecord{}, false, nil
	}
	if err != nil {
		return JobRecord{}, false, err
	}
	return j, true, nil
}

// ListJobs returns jobs in any of states (all jobs if states is empty),
// newest first, at most limit (100 if limit <= 0).
func (s *Store) ListJobs(ctx context.Context, states []string, limit int) ([]JobRecord, error) {
	q := `SELECT ` + jobCols + ` FROM jobs`
	var args []any
	if len(states) > 0 {
		q += ` WHERE state IN (?` + repeatComma(len(states)-1) + `)`
		for _, st := range states {
			args = append(args, st)
		}
	}
	if limit <= 0 {
		limit = 100
	}
	q += ` ORDER BY created_at DESC, id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []JobRecord
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

func repeatComma(n int) string {
	s := ""
	for i := 0; i < n; i++ {
		s += ",?"
	}
	return s
}

// ListUnfinishedJobs returns queued and running jobs with an id greater than
// afterID, ordered by id, at most limit (100 if limit <= 0). Start with
// afterID "" and pass the last id of each page to read the next one.
func (s *Store) ListUnfinishedJobs(ctx context.Context, afterID string, limit int) ([]JobRecord, error) {
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.db.QueryContext(ctx, `SELECT `+jobCols+` FROM jobs
		WHERE state IN ('queued','running') AND id > ? ORDER BY id LIMIT ?`, afterID, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []JobRecord
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

// CountUnfinishedJobs returns how many jobs are queued or running.
func (s *Store) CountUnfinishedJobs(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE state IN ('queued','running')`).Scan(&n)
	return n, err
}

// PruneJobs deletes finished jobs (succeeded, failed, canceled) created more
// than keep ago and returns the file ids of their results so the caller can
// remove the files. A queued or running job is never deleted, however old: it
// may still be polled, and its upstream cost is already spent.
func (s *Store) PruneJobs(ctx context.Context, keep time.Duration) ([]string, error) {
	cutoff := time.Now().Add(-keep).UnixMilli()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	rows, err := tx.QueryContext(ctx, `SELECT file_id FROM jobs WHERE created_at < ? AND state IN ('succeeded','failed','canceled') AND file_id <> '' ORDER BY created_at, id`, cutoff)
	if err != nil {
		return nil, err
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close() // closed before the next statement on the single connection
	if _, err := tx.ExecContext(ctx, `DELETE FROM jobs WHERE created_at < ? AND state IN ('succeeded','failed','canceled')`, cutoff); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return ids, nil
}

// AddToolUsage adds costUSD to the tool usage of the UTC day. Tokens stay 0;
// model is the provider name for search.
func (s *Store) AddToolUsage(ctx context.Context, day time.Time, provider, model string, costUSD float64) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO usage_daily (day, provider, model, prompt_tokens, completion_tokens, cost_usd, tool)
		VALUES (?,?,?,0,0,?,1)
		ON CONFLICT (day, provider, model) DO UPDATE SET cost_usd = cost_usd + excluded.cost_usd, tool = 1`,
		day.UTC().Format("2006-01-02"), provider, model, costUSD)
	return err
}

// SpentToday returns the cost recorded for the UTC day of day. With a
// provider (and model) it sums that provider's tool rows; with both empty it
// sums every tool row. Chat usage is always excluded.
func (s *Store) SpentToday(ctx context.Context, day time.Time, provider, model string) (float64, error) {
	q := `SELECT COALESCE(SUM(cost_usd), 0) FROM usage_daily WHERE day = ? AND tool = 1`
	args := []any{day.UTC().Format("2006-01-02")}
	if provider != "" {
		q += ` AND provider = ?`
		args = append(args, provider)
	}
	if model != "" {
		q += ` AND model = ?`
		args = append(args, model)
	}
	var v float64
	err := s.db.QueryRowContext(ctx, q, args...).Scan(&v)
	return v, err
}
