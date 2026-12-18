// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const followInterval = 2 * time.Second

type logAttemptJSON struct {
	Seq        int    `json:"seq"`
	Target     string `json:"target"`
	KeyName    string `json:"key_name"`
	Class      string `json:"class,omitempty"`
	DurationMS int64  `json:"duration_ms"`
}

type logJSON struct {
	ID               string           `json:"id"`
	ReceivedAt       time.Time        `json:"received_at"`
	Client           string           `json:"client"`
	Route            string           `json:"route"`
	Target           string           `json:"target"`
	Status           int              `json:"status"`
	Class            string           `json:"class,omitempty"`
	LatencyMS        int64            `json:"latency_ms"`
	TTFTMS           int64            `json:"ttft_ms"`
	PromptTokens     int              `json:"prompt_tokens"`
	CompletionTokens int              `json:"completion_tokens"`
	UsageEstimated   bool             `json:"usage_estimated"`
	CostUSD          float64          `json:"cost_usd"`
	Attempts         []logAttemptJSON `json:"attempts"`
}

func fromRecord(r store.RequestRecord) logJSON {
	out := logJSON{ID: r.ID, ReceivedAt: r.ReceivedAt, Client: r.Client, Route: r.Route, Target: r.Target,
		Status: r.Status, Class: r.Class, LatencyMS: r.Latency.Milliseconds(), TTFTMS: r.TTFT.Milliseconds(),
		PromptTokens: r.PromptTokens, CompletionTokens: r.CompletionTokens, UsageEstimated: r.UsageEstimated,
		CostUSD: r.CostUSD, Attempts: []logAttemptJSON{}}
	for _, a := range r.Attempts {
		out.Attempts = append(out.Attempts, logAttemptJSON{Seq: a.Seq, Target: a.Target, KeyName: a.KeyName,
			Class: a.Class, DurationMS: a.Duration.Milliseconds()})
	}
	return out
}

func newLogsCmd() *cobra.Command {
	var follow bool
	var route, status string
	var limit int
	cmd := &cobra.Command{
		Use:   "logs",
		Short: "Show recent requests (newest first; -f follows)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if status != "" && status != "error" {
				return fmt.Errorf("--status must be error")
			}
			if limit < 1 {
				return fmt.Errorf("--limit must be positive")
			}
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			f := store.RequestFilter{Route: route, ErrorsOnly: status == "error", Limit: limit}
			rows, err := fetchLogs(cmd.Context(), d, f)
			if err != nil {
				return err
			}
			if !follow {
				if jsonOut(cmd) {
					return printJSON(cmd, rows)
				}
				for _, r := range rows {
					printLog(cmd, r)
				}
				return nil
			}
			seen := map[string]bool{}
			emit := func(rows []logJSON) error {
				for i := len(rows) - 1; i >= 0; i-- { // oldest first when following
					if seen[rows[i].ID] {
						continue
					}
					seen[rows[i].ID] = true
					if jsonOut(cmd) {
						if err := printJSON(cmd, rows[i]); err != nil {
							return err
						}
					} else {
						printLog(cmd, rows[i])
					}
				}
				return nil
			}
			if err := emit(rows); err != nil {
				return err
			}
			t := time.NewTicker(followInterval)
			defer t.Stop()
			for {
				select {
				case <-cmd.Context().Done():
					return nil
				case <-t.C:
				}
				rows, err := fetchLogs(cmd.Context(), d, f)
				if err != nil {
					return err
				}
				if err := emit(rows); err != nil {
					return err
				}
			}
		},
	}
	cmd.Flags().BoolVarP(&follow, "follow", "f", false, "poll for new requests every 2 seconds")
	cmd.Flags().StringVar(&route, "route", "", "only this route")
	cmd.Flags().StringVar(&status, "status", "", "error: only failed requests")
	cmd.Flags().IntVar(&limit, "limit", 50, "maximum requests to show")
	return cmd
}

func printLog(cmd *cobra.Command, r logJSON) {
	line := fmt.Sprintf("%s  %s  %d  %s → %s  %dms", r.ReceivedAt.Local().Format(time.DateTime), r.ID, r.Status,
		r.Route, r.Target, r.LatencyMS)
	if r.Class != "" {
		line += "  " + r.Class
	}
	if len(r.Attempts) > 1 {
		line += fmt.Sprintf("  (%d attempts)", len(r.Attempts))
	}
	_, _ = fmt.Fprintln(cmd.OutOrStdout(), line)
}

func fetchLogs(ctx context.Context, d paths.Dirs, f store.RequestFilter) ([]logJSON, error) {
	info, ok, err := runningRelay(ctx, d)
	if err != nil {
		return nil, err
	}
	if ok {
		q := url.Values{}
		if f.Route != "" {
			q.Set("route", f.Route)
		}
		if f.ErrorsOnly {
			q.Set("errors", "true")
		}
		q.Set("limit", strconv.Itoa(f.Limit))
		var out struct {
			Requests []logJSON `json:"requests"`
		}
		_, err := adminDo(ctx, info, http.MethodGet, "/admin/v1/logs?"+q.Encode(), &out)
		return out.Requests, err
	}
	db, err := openDB(d)
	if err != nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	recs, err := db.ListRequests(ctx, f)
	if err != nil {
		return nil, err
	}
	out := make([]logJSON, 0, len(recs))
	for _, r := range recs {
		out = append(out, fromRecord(r))
	}
	return out, nil
}
