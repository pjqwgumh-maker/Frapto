// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/spf13/cobra"
)

func newImageCmd() *cobra.Command {
	var model, size, outDir string
	var n int
	cmd := &cobra.Command{
		Use:   "image <prompt>",
		Short: "Generate images through the running relay and save them to a directory",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			prompt := strings.Join(args, " ")
			if strings.TrimSpace(prompt) == "" {
				return fmt.Errorf("prompt is empty")
			}
			// Check the directory before the request: a generation that cannot
			// be saved would still be billed.
			dir, err := prepareOutDir(outDir)
			if err != nil {
				return err
			}
			body := map[string]any{"prompt": prompt, "n": n, "response_format": "url"}
			if model != "" {
				body["model"] = model
			}
			if size != "" {
				body["size"] = size
			}
			c, err := connectRelay(cmd)
			if err != nil {
				return err
			}
			var res struct {
				Data []struct {
					URL string `json:"url"`
				} `json:"data"`
				Frapto struct {
					Target   string            `json:"target"`
					CostUSD  float64           `json:"cost_usd"`
					Adjusted map[string]string `json:"adjusted"`
				} `json:"frapto"`
			}
			raw, err := c.doRaw(cmd.Context(), "POST", "/v1/images/generations", body)
			if err != nil {
				return err
			}
			if err := json.Unmarshal(raw, &res); err != nil {
				return err
			}
			if len(res.Data) == 0 {
				return fmt.Errorf("the relay returned no image")
			}
			files := make([]savedFile, 0, len(res.Data))
			for _, d := range res.Data {
				id, err := fileIDFromURL(d.URL)
				if err != nil {
					return err
				}
				f, err := c.download(cmd.Context(), id, dir)
				if err != nil {
					return err
				}
				files = append(files, f)
				if !jsonOut(cmd) {
					_, _ = fmt.Fprintln(cmd.OutOrStdout(), f.Path)
				}
			}
			if jsonOut(cmd) {
				out := map[string]any{"files": files, "frapto": map[string]any{
					"target": res.Frapto.Target, "cost_usd": res.Frapto.CostUSD, "adjusted": res.Frapto.Adjusted,
				}}
				if len(res.Frapto.Adjusted) == 0 {
					delete(out["frapto"].(map[string]any), "adjusted")
				}
				return printJSON(cmd, out)
			}
			_, _ = fmt.Fprintf(cmd.ErrOrStderr(), "via %s (cost about $%.4f)\n", cleanText(res.Frapto.Target, 64), res.Frapto.CostUSD)
			keys := make([]string, 0, len(res.Frapto.Adjusted))
			for k := range res.Frapto.Adjusted {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				_, _ = fmt.Fprintf(cmd.ErrOrStderr(), "adjusted %s: %s\n", cleanText(k, 32), cleanText(res.Frapto.Adjusted[k], 64))
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&model, "model", "", "image route or provider/model (default: [defaults].image)")
	cmd.Flags().IntVarP(&n, "count", "n", 1, "number of images (1-10)")
	cmd.Flags().StringVar(&size, "size", "", "size as WxH, e.g. 1024x1024 (rounded to a size the provider supports)")
	cmd.Flags().StringVarP(&outDir, "output", "o", "", "directory to save the images in (default: the current directory; created 0700 if missing)")
	return cmd
}
