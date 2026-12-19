// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

type usageRowJSON struct {
	Day              string  `json:"day"`
	Provider         string  `json:"provider"`
	Model            string  `json:"model"`
	PromptTokens     int     `json:"prompt_tokens"`
	CompletionTokens int     `json:"completion_tokens"`
	CostUSD          float64 `json:"cost_usd"`
	// Tool is true for search, image and video spend (no tokens).
	Tool bool `json:"tool"`
}

// parseSince accepts "<N>d" or a Go duration (both meaning that long ago),
// matching the admin API's since parameter.
func parseSince(v string, now time.Time) (time.Time, error) {
	if n, ok := strings.CutSuffix(v, "d"); ok {
		if days, err := strconv.Atoi(n); err == nil && days >= 0 && days <= 36500 {
			return now.Add(-time.Duration(days) * 24 * time.Hour), nil
		}
	}
	if d, err := time.ParseDuration(v); err == nil && d >= 0 {
		return now.Add(-d), nil
	}
	return time.Time{}, errors.New("--since must be like 7d or 12h")
}

func newUsageCmd() *cobra.Command {
	var since string
	cmd := &cobra.Command{
		Use:   "usage",
		Short: "Show daily token usage and estimated cost, with search/image/video spend listed separately",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			from, err := parseSince(since, time.Now().UTC())
			if err != nil {
				return err
			}
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			rows := []usageRowJSON{}
			info, ok, err := runningRelay(cmd.Context(), d)
			if err != nil {
				return err
			}
			if ok {
				var out struct {
					Usage []usageRowJSON `json:"usage"`
				}
				if _, err := adminDo(cmd.Context(), info, http.MethodGet, "/admin/v1/usage?since="+url.QueryEscape(since), &out); err != nil {
					return err
				}
				rows = append(rows, out.Usage...)
			} else {
				db, err := openDB(d)
				if err != nil {
					return err
				}
				defer func() { _ = db.Close() }()
				us, err := db.UsageDaily(cmd.Context(), from)
				if err != nil {
					return err
				}
				for _, u := range us {
					rows = append(rows, usageRowJSON{Day: u.Day, Provider: u.Provider, Model: u.Model,
						PromptTokens: u.PromptTokens, CompletionTokens: u.CompletionTokens, CostUSD: u.CostUSD, Tool: u.Tool})
				}
			}
			if jsonOut(cmd) {
				return printJSON(cmd, rows)
			}
			out := cmd.OutOrStdout()
			var in, outTok int
			var cost, toolCost float64
			var tools []usageRowJSON
			for _, u := range rows {
				if u.Tool {
					tools = append(tools, u)
					toolCost += u.CostUSD
					continue
				}
				_, _ = fmt.Fprintf(out, "%s  %s/%s  in %d  out %d  $%.4f\n",
					u.Day, u.Provider, u.Model, u.PromptTokens, u.CompletionTokens, u.CostUSD)
				in, outTok, cost = in+u.PromptTokens, outTok+u.CompletionTokens, cost+u.CostUSD
			}
			_, _ = fmt.Fprintf(out, "total  in %d  out %d  $%.4f\n", in, outTok, cost)
			if len(tools) == 0 {
				return nil
			}
			_, _ = fmt.Fprintln(out, "\ntools")
			for _, u := range tools {
				name := u.Provider
				if u.Model != "" && u.Model != u.Provider {
					name += "/" + u.Model
				}
				_, _ = fmt.Fprintf(out, "%s  %s  $%.4f\n", u.Day, name, u.CostUSD)
			}
			_, err = fmt.Fprintf(out, "tool total  $%.4f\n", toolCost)
			return err
		},
	}
	cmd.Flags().StringVar(&since, "since", "7d", "how far back: Nd or a Go duration (e.g. 7d, 12h); a running relay also accepts an RFC 3339 time")
	return cmd
}
