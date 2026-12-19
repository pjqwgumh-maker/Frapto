// SPDX-License-Identifier: Apache-2.0

// Package store is the Relay's SQLite database: request log, attempts and
// daily usage. It never holds prompt text, key values or upstream URLs.
package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
	"time"

	_ "modernc.org/sqlite" // pure Go driver, registers "sqlite"
)

// Store wraps the SQLite database.
type Store struct{ db *sql.DB }

// RequestRecord is one finished client request.
type RequestRecord struct {
	ID               string
	ReceivedAt       time.Time
	Client           string
	Route, Target    string
	Status           int
	Class            string
	Latency, TTFT    time.Duration
	PromptTokens     int
	CompletionTokens int
	UsageEstimated   bool
	CostUSD          float64
	// Tool marks a search/image/video request. Its cost is written to
	// usage_daily only by AddToolUsage, never by insert.
	Tool     bool
	Attempts []AttemptRecord
}

// AttemptRecord is one upstream call made for a request.
type AttemptRecord struct {
	Seq                    int
	Target, KeyName, Class string
	Duration               time.Duration
}

// RequestFilter selects requests for ListRequests.
type RequestFilter struct {
	ID         string // exact request id; empty matches all
	Since      time.Time
	Route      string
	ErrorsOnly bool
	Limit      int
}

// Open opens (creating if needed) the database at path in WAL mode and
// applies pending migrations.
func Open(path string) (*Store, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create database: %w", err)
	}
	_ = f.Close()
	dsn := path + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// One connection: SQLite has a single writer anyway, and sharing it keeps
	// reads from contending with the Recorder's writes (busy errors).
	// Callers must not hold a result set open while issuing another query.
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("open database: %w", err)
	}
	if err := migrate(db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate database: %w", err)
	}
	return &Store{db: db}, nil
}

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

// insert writes the request, its attempts and (for successful requests) the
// daily usage in one transaction.
func (s *Store) insert(r RequestRecord) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(`INSERT INTO requests
		(id, received_at, client, route, target, status, class, latency_ms, ttft_ms,
		 prompt_tokens, completion_tokens, usage_estimated, cost_usd)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		r.ID, r.ReceivedAt.UnixMilli(), r.Client, r.Route, r.Target, r.Status, r.Class,
		r.Latency.Milliseconds(), r.TTFT.Milliseconds(),
		r.PromptTokens, r.CompletionTokens, b2i(r.UsageEstimated), r.CostUSD); err != nil {
		return err
	}
	for _, a := range r.Attempts {
		if _, err := tx.Exec(`INSERT INTO attempts (request_id, seq, target, key_name, class, duration_ms)
			VALUES (?,?,?,?,?,?)`, r.ID, a.Seq, a.Target, a.KeyName, a.Class, a.Duration.Milliseconds()); err != nil {
			return err
		}
	}
	if provider, model, ok := strings.Cut(r.Target, "/"); ok && !r.Tool && r.Status >= 200 && r.Status < 300 {
		if _, err := tx.Exec(`INSERT INTO usage_daily (day, provider, model, prompt_tokens, completion_tokens, cost_usd)
			VALUES (?,?,?,?,?,?)
			ON CONFLICT (day, provider, model) DO UPDATE SET
				prompt_tokens = prompt_tokens + excluded.prompt_tokens,
				completion_tokens = completion_tokens + excluded.completion_tokens,
				cost_usd = cost_usd + excluded.cost_usd`,
			r.ReceivedAt.UTC().Format("2006-01-02"), provider, model,
			r.PromptTokens, r.CompletionTokens, r.CostUSD); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ListRequests returns requests, newest first, with their attempts.
func (s *Store) ListRequests(ctx context.Context, f RequestFilter) ([]RequestRecord, error) {
	q := `SELECT id, received_at, client, route, target, status, class, latency_ms, ttft_ms,
		prompt_tokens, completion_tokens, usage_estimated, cost_usd FROM requests WHERE 1=1`
	var args []any
	if !f.Since.IsZero() {
		q += ` AND received_at >= ?`
		args = append(args, f.Since.UnixMilli())
	}
	if f.ID != "" {
		q += ` AND id = ?`
		args = append(args, f.ID)
	}
	if f.Route != "" {
		q += ` AND route = ?`
		args = append(args, f.Route)
	}
	if f.ErrorsOnly {
		q += ` AND (status >= 400 OR class <> '')`
	}
	limit := f.Limit
	if limit <= 0 {
		limit = 100
	}
	q += ` ORDER BY received_at DESC, id DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	var out []RequestRecord
	for rows.Next() {
		var r RequestRecord
		var at, lat, ttft int64
		var est int
		if err := rows.Scan(&r.ID, &at, &r.Client, &r.Route, &r.Target, &r.Status, &r.Class, &lat, &ttft,
			&r.PromptTokens, &r.CompletionTokens, &est, &r.CostUSD); err != nil {
			_ = rows.Close()
			return nil, err
		}
		r.ReceivedAt = time.UnixMilli(at).UTC()
		r.Latency = time.Duration(lat) * time.Millisecond
		r.TTFT = time.Duration(ttft) * time.Millisecond
		r.UsageEstimated = est != 0
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()
	for i := range out {
		ar, err := s.db.QueryContext(ctx, `SELECT seq, target, key_name, class, duration_ms
			FROM attempts WHERE request_id = ? ORDER BY seq`, out[i].ID)
		if err != nil {
			return nil, err
		}
		for ar.Next() {
			var a AttemptRecord
			var d int64
			if err := ar.Scan(&a.Seq, &a.Target, &a.KeyName, &a.Class, &d); err != nil {
				_ = ar.Close()
				return nil, err
			}
			a.Duration = time.Duration(d) * time.Millisecond
			out[i].Attempts = append(out[i].Attempts, a)
		}
		err = ar.Err()
		_ = ar.Close()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// Prune deletes requests and attempts older than keep. usage_daily is kept.
func (s *Store) Prune(ctx context.Context, keep time.Duration) error {
	cutoff := time.Now().Add(-keep).UnixMilli()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `DELETE FROM attempts WHERE request_id IN
		(SELECT id FROM requests WHERE received_at < ?)`, cutoff); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM requests WHERE received_at < ?`, cutoff); err != nil {
		return err
	}
	return tx.Commit()
}

// GetRequest returns the request with the given id; found is false if there
// is none.
func (s *Store) GetRequest(ctx context.Context, id string) (rec RequestRecord, found bool, err error) {
	if id == "" {
		return RequestRecord{}, false, nil
	}
	rs, err := s.ListRequests(ctx, RequestFilter{ID: id, Limit: 1})
	if err != nil || len(rs) == 0 {
		return RequestRecord{}, false, err
	}
	return rs[0], true, nil
}
