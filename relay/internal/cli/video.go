// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"strings"

	"github.com/spf13/cobra"
)

var aspectFlagRe = regexp.MustCompile(`^[0-9]{1,3}:[0-9]{1,3}$`)

// videoEstimate is the relay's answer to POST /frapto/v1/videos:estimate.
type videoEstimate struct {
	EstCostUSD   float64 `json:"est_cost_usd"`
	Known        bool    `json:"known"`
	SafetyMargin float64 `json:"safety_margin"`
	Targets      []struct {
		Target      string  `json:"target"`
		EstCostUSD  float64 `json:"est_cost_usd"`
		Known       bool    `json:"known"`
		DurationSec int     `json:"duration_sec"`
		Excluded    string  `json:"excluded"`
	} `json:"targets"`
}

func printEstimate(w io.Writer, e videoEstimate, requestedSec int) {
	if e.Known {
		_, _ = fmt.Fprintf(w, "estimated cost: up to $%.4f (rough: includes a %.2fx safety margin; catalog prices are unverified)\n", e.EstCostUSD, e.SafetyMargin)
	} else {
		_, _ = fmt.Fprintln(w, "estimated cost: unknown (no catalog price for at least one target)")
	}
	for _, t := range e.Targets {
		line := "  " + cleanText(t.Target, 64)
		switch {
		case t.Excluded != "":
			line += "  skipped (" + cleanText(t.Excluded, 32) + ")"
		case t.Known:
			line += fmt.Sprintf("  $%.4f", t.EstCostUSD)
		default:
			line += "  price unknown"
		}
		if t.DurationSec != requestedSec && t.DurationSec > 0 {
			line += fmt.Sprintf("  (billed as %ds, not %ds)", t.DurationSec, requestedSec)
		}
		_, _ = fmt.Fprintln(w, line)
	}
}

// refusedEstimate turns an estimate in which no target is admitted (or there
// is none) into an error, so a total of $0.0000 is never shown for a job the
// relay would refuse.
func refusedEstimate(e videoEstimate) error {
	var reason string
	for _, t := range e.Targets {
		if t.Excluded == "" {
			return nil
		}
		if reason == "" {
			reason = t.Excluded
		}
	}
	if reason == "" {
		return errors.New("the relay has no video target that can run this job")
	}
	return fmt.Errorf("every video target is excluded by the cost policy (%s); nothing was submitted", cleanText(reason, 32))
}

func newVideoCmd() *cobra.Command {
	var model, aspect, outDir string
	var duration int
	var maxCost float64
	var wait, yes, dryRun bool
	cmd := &cobra.Command{
		Use:   "video <prompt>",
		Short: "Submit a video generation job (billed by the provider)",
		Long: `Submit a video generation job through the running relay.

Video generation costs money. The command first asks the relay for an estimate
(which bills nothing) and shows it; it then asks for confirmation on a terminal,
or needs --yes when there is none. --dry-run only shows the estimate.
Providers may clamp the duration (for example Luma to at most 9 s, Veo to at
most 8 s); the estimate shows the duration each target will bill.`,
		Args: cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			prompt := strings.Join(args, " ")
			switch {
			case strings.TrimSpace(prompt) == "":
				return errors.New("prompt is empty")
			case duration < 1:
				return errors.New("--duration must be at least 1")
			case !aspectFlagRe.MatchString(aspect):
				return errors.New("--aspect must look like 16:9")
			case math.IsNaN(maxCost) || maxCost < 0:
				return errors.New("--max-cost must be a non-negative number")
			case outDir != "" && !wait:
				return errors.New("-o needs --wait (without it nothing is downloaded)")
			}
			in := cmd.InOrStdin()
			interactive := stdinIsTerminal(in)
			if !dryRun && !yes && !interactive {
				return errors.New("video generation is billed and there is no terminal to confirm on: pass --yes to submit (--dry-run shows the estimate only)")
			}
			dir := ""
			if wait {
				var err error
				if dir, err = prepareOutDir(outDir); err != nil {
					return err
				}
			}
			body := map[string]any{"prompt": prompt, "duration_sec": duration, "aspect_ratio": aspect}
			if model != "" {
				body["model"] = model
			}
			if maxCost > 0 {
				body["max_cost_usd"] = maxCost
			}
			c, err := connectRelay(cmd)
			if err != nil {
				return err
			}
			// The estimate bills nothing: it is a separate endpoint that reserves
			// and submits nothing, so a failure here cannot have cost money.
			estRaw, err := c.doRaw(cmd.Context(), "POST", "/frapto/v1/videos:estimate", body)
			if err != nil {
				return err
			}
			var est videoEstimate
			if err := json.Unmarshal(estRaw, &est); err != nil {
				return fmt.Errorf("decode relay response: %w", err)
			}
			var estAny any
			_ = json.Unmarshal(estRaw, &estAny)
			if err := refusedEstimate(est); err != nil {
				return err
			}
			if dryRun {
				if jsonOut(cmd) {
					return printJSON(cmd, map[string]any{"estimate": estAny})
				}
				printEstimate(cmd.OutOrStdout(), est, duration)
				return nil
			}
			if !yes || !jsonOut(cmd) { // with --json --yes the estimate is in the JSON output
				printEstimate(cmd.ErrOrStderr(), est, duration)
			}
			if !yes {
				_, _ = fmt.Fprint(cmd.ErrOrStderr(), "Submit this video job? [y/N] ")
				line, _ := bufio.NewReader(in).ReadString('\n')
				if a := strings.ToLower(strings.TrimSpace(line)); a != "y" && a != "yes" {
					return errors.New("canceled: nothing was submitted")
				}
			}
			subRaw, err := c.doRaw(cmd.Context(), "POST", "/frapto/v1/videos", body)
			if err != nil {
				return err
			}
			var sub struct {
				JobID  string `json:"job_id"`
				State  string `json:"state"`
				Frapto struct {
					Target     string  `json:"target"`
					EstCostUSD float64 `json:"est_cost_usd"`
				} `json:"frapto"`
			}
			if err := json.Unmarshal(subRaw, &sub); err != nil {
				return fmt.Errorf("decode relay response: %w", err)
			}
			if err := checkJobID(sub.JobID); err != nil {
				return errors.New("the relay returned an invalid job id")
			}
			if wait {
				extra := map[string]any{"job_id": sub.JobID, "estimate": estAny}
				// On stderr in both modes, before waiting: Ctrl-C must not lose the id.
				_, _ = fmt.Fprintf(cmd.ErrOrStderr(), "submitted %s to %s\n", sub.JobID, cleanText(sub.Frapto.Target, 64))
				return waitAndSave(cmd, c, sub.JobID, dir, extra)
			}
			if jsonOut(cmd) {
				var out map[string]any
				if err := json.Unmarshal(subRaw, &out); err != nil {
					return err
				}
				out["estimate"] = estAny
				return printJSON(cmd, out)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "%s %s on %s (about $%.4f)\nfollow it with: frapto-relay job wait %s\n",
				sub.JobID, cleanText(sub.State, 16), cleanText(sub.Frapto.Target, 64), sub.Frapto.EstCostUSD, sub.JobID)
			return err
		},
	}
	cmd.Flags().StringVar(&model, "model", "", "video route or provider/model (default: [defaults].video)")
	cmd.Flags().IntVar(&duration, "duration", 5, "clip length in seconds (providers may clamp it)")
	cmd.Flags().StringVar(&aspect, "aspect", "16:9", "aspect ratio")
	cmd.Flags().Float64Var(&maxCost, "max-cost", 0, "refuse targets estimated above this many USD (0 = the relay's policy only)")
	cmd.Flags().BoolVar(&wait, "wait", false, "wait for the job and download the video")
	cmd.Flags().StringVarP(&outDir, "output", "o", "", "with --wait: directory to save the video in (default: the current directory; created 0700 if missing)")
	cmd.Flags().BoolVar(&yes, "yes", false, "submit without asking (required when there is no terminal)")
	cmd.Flags().BoolVar(&dryRun, "dry-run", false, "show the estimate and exit without submitting")
	return cmd
}
