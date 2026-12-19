// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"encoding/json"
	"fmt"
	"strings"
	"text/tabwriter"

	"github.com/spf13/cobra"
)

const (
	searchTitleWidth   = 48
	searchSnippetWidth = 80
	searchContentWidth = 1000
)

func newSearchCmd() *cobra.Command {
	var route string
	var maxResults, recencyDays int
	var content bool
	cmd := &cobra.Command{
		Use:   "search <query>",
		Short: "Search the web through the running relay",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			query := strings.Join(args, " ")
			if strings.TrimSpace(query) == "" {
				return fmt.Errorf("query is empty")
			}
			body := map[string]any{"query": query, "max_results": maxResults}
			if recencyDays > 0 {
				body["recency_days"] = recencyDays
			}
			if content {
				body["include_content"] = true
			}
			if route != "" {
				body["route"] = route
			}
			c, err := connectRelay(cmd)
			if err != nil {
				return err
			}
			raw, err := c.doRaw(cmd.Context(), "POST", "/frapto/v1/search", body)
			if err != nil {
				return err
			}
			if jsonOut(cmd) {
				_, err = cmd.OutOrStdout().Write(raw)
				return err
			}
			var res struct {
				Results []struct {
					Title   string  `json:"title"`
					URL     string  `json:"url"`
					Snippet string  `json:"snippet"`
					Content *string `json:"content"`
				} `json:"results"`
				Frapto struct {
					Target   string `json:"target"`
					Attempts int    `json:"attempts"`
				} `json:"frapto"`
			}
			if err := json.Unmarshal(raw, &res); err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(tw, "#\tTITLE\tURL\tSNIPPET")
			for i, r := range res.Results {
				_, _ = fmt.Fprintf(tw, "%d\t%s\t%s\t%s\n", i+1, cleanText(r.Title, searchTitleWidth),
					cleanText(r.URL, 200), cleanText(r.Snippet, searchSnippetWidth))
			}
			if err := tw.Flush(); err != nil {
				return err
			}
			for i, r := range res.Results {
				if r.Content != nil && *r.Content != "" {
					_, _ = fmt.Fprintf(out, "\n[%d] %s\n%s\n", i+1, cleanText(r.Title, searchTitleWidth), cleanText(*r.Content, searchContentWidth))
				}
			}
			_, err = fmt.Fprintf(out, "\nvia %s (attempts: %d)\n", cleanText(res.Frapto.Target, 64), res.Frapto.Attempts)
			return err
		},
	}
	cmd.Flags().StringVar(&route, "route", "", "search route or provider (default: [defaults].search)")
	cmd.Flags().IntVarP(&maxResults, "max-results", "n", 5, "number of results (1-20)")
	cmd.Flags().IntVar(&recencyDays, "recency-days", 0, "only results from the last D days (0 = any)")
	cmd.Flags().BoolVar(&content, "content", false, "include page content where the provider offers it")
	return cmd
}
