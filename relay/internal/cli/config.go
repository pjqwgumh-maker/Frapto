// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"fmt"
	"strings"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

func newConfigCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "config", Short: "Inspect the config file"}
	cmd.AddCommand(&cobra.Command{
		Use:   "path",
		Short: "Print the config file path",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]string{"path": d.ConfigFile()})
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), d.ConfigFile())
			return err
		},
	}, &cobra.Command{
		Use:   "validate [PATH]",
		Short: "Validate a config file; prints one error per line",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var path string
			if len(args) == 1 {
				path = args[0]
			} else {
				d, err := paths.Resolve()
				if err != nil {
					return err
				}
				path = d.ConfigFile()
			}
			var errs []string
			if _, err := config.Load(path); err != nil {
				for _, l := range strings.Split(err.Error(), "\n") {
					if l = strings.TrimSpace(l); l != "" {
						errs = append(errs, l)
					}
				}
			}
			if jsonOut(cmd) {
				_ = printJSON(cmd, map[string]any{"path": path, "valid": len(errs) == 0, "errors": errs})
			} else if len(errs) == 0 {
				_, _ = fmt.Fprintf(cmd.OutOrStdout(), "OK: %s\n", path)
			} else {
				for _, e := range errs {
					_, _ = fmt.Fprintln(cmd.OutOrStdout(), e)
				}
			}
			if len(errs) > 0 {
				return errSilent
			}
			return nil
		},
	})
	return cmd
}
