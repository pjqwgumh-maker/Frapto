// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

// jobPollInterval is how often `job wait` asks the relay for the job. Tests shorten it.
var jobPollInterval = 2 * time.Second

const (
	// waitMaxErrors is how many relay errors in a row end a wait.
	waitMaxErrors = 5
	// defaultWaitTimeout is longer than the relay's own 30 minute polling limit,
	// so a stuck job is reported by the relay as failed before the CLI gives up.
	defaultWaitTimeout = 40 * time.Minute
)

var jobStates = []string{"queued", "running", "succeeded", "failed", "canceled"}

// jobView is the part of a job the CLI acts on; the full object is passed
// through as-is for --json.
type jobView struct {
	ID         string  `json:"id"`
	Kind       string  `json:"kind"`
	State      string  `json:"state"`
	Progress   float64 `json:"progress"`
	Target     string  `json:"target"`
	EstCostUSD float64 `json:"est_cost_usd"`
	CreatedAt  string  `json:"created_at"`
	Result     *struct {
		URL  string `json:"url"`
		MIME string `json:"mime"`
	} `json:"result"`
	Error *struct {
		Class   string `json:"class"`
		Message string `json:"message"`
	} `json:"error"`
}

func (j jobView) done() bool {
	return j.State == "succeeded" || j.State == "failed" || j.State == "canceled"
}

func checkJobID(id string) error {
	if !relayJobIDRe.MatchString(id) {
		return fmt.Errorf("%q is not a job id (job_ followed by 26 characters)", cleanText(id, 40))
	}
	return nil
}

func (c *relayClient) getJob(ctx context.Context, id string) (jobView, []byte, error) {
	raw, err := c.doRaw(ctx, "GET", "/frapto/v1/jobs/"+id, nil)
	if err != nil {
		return jobView{}, nil, err
	}
	var j jobView
	if err := json.Unmarshal(raw, &j); err != nil {
		return jobView{}, nil, fmt.Errorf("decode relay response: %w", err)
	}
	return j, raw, nil
}

// waitJob polls the job until it is finished. progress, if not nil, is called
// whenever the state or progress changes. A few relay errors in a row are
// tolerated (the relay may be restarting; a job survives that).
func (c *relayClient) waitJob(ctx context.Context, id string, progress func(jobView)) (jobView, []byte, error) {
	var last jobView
	seen := false
	fails := 0
	for {
		j, raw, err := c.getJob(ctx, id)
		switch {
		case err == nil:
			fails = 0
			if progress != nil && (!seen || j.State != last.State || j.Progress != last.Progress) {
				progress(j)
			}
			last, seen = j, true
			if j.done() {
				return j, raw, nil
			}
		case ctx.Err() != nil:
			return jobView{}, nil, fmt.Errorf("stopped waiting; the job continues on the relay (check it with `job get %s`): %w", id, ctx.Err())
		default:
			fails++
			if fails >= waitMaxErrors {
				return jobView{}, nil, err
			}
		}
		select {
		case <-ctx.Done():
			return jobView{}, nil, fmt.Errorf("stopped waiting; the job continues on the relay (check it with `job get %s`): %w", id, ctx.Err())
		case <-time.After(jobPollInterval):
		}
	}
}

func printProgress(w io.Writer) func(jobView) {
	return func(j jobView) {
		_, _ = fmt.Fprintf(w, "%s %s %.0f%%\n", j.ID, cleanText(j.State, 16), j.Progress*100)
	}
}

// waitAndSave waits for job id and, when it succeeded, downloads the result
// into dir. It prints the outcome (JSON, merged over extra, or file paths) and
// returns an error when the job did not succeed.
func waitAndSave(cmd *cobra.Command, c *relayClient, id, dir string, extra map[string]any) error {
	ctx, cancel := context.WithTimeout(cmd.Context(), defaultWaitTimeout)
	defer cancel()
	var prog func(jobView)
	if !jsonOut(cmd) {
		prog = printProgress(cmd.ErrOrStderr())
	}
	j, raw, err := c.waitJob(ctx, id, prog)
	if err != nil {
		return err
	}
	var files []savedFile
	var saveErr error
	if j.State == "succeeded" {
		if j.Result == nil {
			saveErr = errors.New("the job succeeded but has no result")
		} else {
			var fid string
			if fid, saveErr = fileIDFromURL(j.Result.URL); saveErr == nil {
				var f savedFile
				if f, saveErr = c.download(ctx, fid, dir); saveErr == nil {
					files = append(files, f)
				}
			}
		}
	}
	if jsonOut(cmd) {
		var full any
		_ = json.Unmarshal(raw, &full)
		out := map[string]any{"job": full}
		for k, v := range extra {
			out[k] = v
		}
		if files != nil {
			out["files"] = files
		}
		if err := printJSON(cmd, out); err != nil {
			return err
		}
		if saveErr != nil {
			return saveErr
		}
		if j.State != "succeeded" {
			return errSilent // the JSON above says why
		}
		return nil
	}
	if saveErr != nil {
		return saveErr
	}
	switch j.State {
	case "succeeded":
		for _, f := range files {
			_, _ = fmt.Fprintln(cmd.OutOrStdout(), f.Path)
		}
		return nil
	case "failed":
		if j.Error != nil {
			return fmt.Errorf("job %s failed (%s): %s", j.ID, cleanText(j.Error.Class, 32), cleanText(j.Error.Message, 200))
		}
		return fmt.Errorf("job %s failed", j.ID)
	default:
		return fmt.Errorf("job %s was %s", j.ID, cleanText(j.State, 16))
	}
}

func newJobCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "job", Short: "Inspect, wait for and cancel video jobs"}
	cmd.AddCommand(newJobGetCmd(), newJobListCmd(), newJobCancelCmd(), newJobWaitCmd())
	return cmd
}

func printJob(cmd *cobra.Command, raw []byte, j jobView) error {
	if jsonOut(cmd) {
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			return err
		}
		return printJSON(cmd, v)
	}
	w := cmd.OutOrStdout()
	_, _ = fmt.Fprintf(w, "%s  %s  %.0f%%  %s  est $%.4f\n", j.ID, cleanText(j.State, 16), j.Progress*100, cleanText(j.Target, 64), j.EstCostUSD)
	if j.Result != nil {
		_, _ = fmt.Fprintf(w, "result: %s (%s)\n", cleanText(j.Result.URL, 100), cleanText(j.Result.MIME, 64))
	}
	if j.Error != nil {
		_, _ = fmt.Fprintf(w, "error: %s: %s\n", cleanText(j.Error.Class, 32), cleanText(j.Error.Message, 200))
	}
	return nil
}

func newJobGetCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "get <id>",
		Short: "Show one job",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := checkJobID(args[0]); err != nil {
				return err
			}
			c, err := connectRelay(cmd)
			if err != nil {
				return err
			}
			j, raw, err := c.getJob(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			return printJob(cmd, raw, j)
		},
	}
}

func newJobListCmd() *cobra.Command {
	var state string
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List the latest 50 jobs, newest first",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path := "/frapto/v1/jobs"
			if state != "" {
				for _, s := range strings.Split(state, ",") {
					if !contains(jobStates, s) {
						return fmt.Errorf("--state must be a comma-separated list of %s", strings.Join(jobStates, ", "))
					}
				}
				path += "?state=" + url.QueryEscape(state)
			}
			c, err := connectRelay(cmd)
			if err != nil {
				return err
			}
			raw, err := c.doRaw(cmd.Context(), "GET", path, nil)
			if err != nil {
				return err
			}
			var res struct {
				Jobs []json.RawMessage `json:"jobs"`
			}
			if err := json.Unmarshal(raw, &res); err != nil {
				return fmt.Errorf("decode relay response: %w", err)
			}
			if jsonOut(cmd) {
				all := make([]any, 0, len(res.Jobs))
				for _, r := range res.Jobs {
					var v any
					if err := json.Unmarshal(r, &v); err != nil {
						return err
					}
					all = append(all, v)
				}
				return printJSON(cmd, all)
			}
			tw := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(tw, "ID\tSTATE\tPROGRESS\tTARGET\tEST COST\tCREATED")
			for _, r := range res.Jobs {
				var j jobView
				if err := json.Unmarshal(r, &j); err != nil {
					return err
				}
				_, _ = fmt.Fprintf(tw, "%s\t%s\t%.0f%%\t%s\t$%.4f\t%s\n", j.ID, cleanText(j.State, 16), j.Progress*100,
					cleanText(j.Target, 64), j.EstCostUSD, cleanText(j.CreatedAt, 32))
			}
			return tw.Flush()
		},
	}
	cmd.Flags().StringVar(&state, "state", "", "only jobs in these states (comma-separated: "+strings.Join(jobStates, ", ")+")")
	return cmd
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func newJobCancelCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "cancel <id>",
		Short: "Stop the relay polling a job (the provider's job is not cancelled and may still be billed)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := checkJobID(args[0]); err != nil {
				return err
			}
			c, err := connectRelay(cmd)
			if err != nil {
				return err
			}
			raw, err := c.doRaw(cmd.Context(), "POST", "/frapto/v1/jobs/"+args[0]+":cancel", nil)
			if err != nil {
				return err
			}
			var j jobView
			if err := json.Unmarshal(raw, &j); err != nil {
				return fmt.Errorf("decode relay response: %w", err)
			}
			return printJob(cmd, raw, j)
		},
	}
}

func newJobWaitCmd() *cobra.Command {
	var outDir string
	cmd := &cobra.Command{
		Use:   "wait <id>",
		Short: "Wait for a job to finish and download its result",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := checkJobID(args[0]); err != nil {
				return err
			}
			dir, err := prepareOutDir(outDir)
			if err != nil {
				return err
			}
			c, err := connectRelay(cmd)
			if err != nil {
				return err
			}
			return waitAndSave(cmd, c, args[0], dir, nil)
		},
	}
	cmd.Flags().StringVarP(&outDir, "output", "o", "", "directory to save the result in (default: the current directory; created 0700 if missing)")
	return cmd
}
