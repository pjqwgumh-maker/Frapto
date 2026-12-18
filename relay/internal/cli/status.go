// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"errors"
	"fmt"
	"time"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

func newStatusCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "status",
		Short: "Show whether a relay is running",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			info, err := discovery.Discover(cmd.Context(), d.DiscoveryFile(), nil)
			if errors.Is(err, discovery.ErrNotRunning) {
				if jsonOut(cmd) {
					_ = printJSON(cmd, map[string]any{"running": false})
				} else {
					_, _ = fmt.Fprintln(cmd.OutOrStdout(), "not running")
				}
				return errSilent
			}
			if err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]any{
					"running": true, "base_url": info.BaseURL, "pid": info.PID,
					"relay_version": info.RelayVersion, "mode": info.Mode, "started_at": info.StartedAt,
				})
			}
			line := fmt.Sprintf("running  %s  pid %d  v%s", info.BaseURL, info.PID, info.RelayVersion)
			if !info.StartedAt.IsZero() {
				line += "  up " + uptime(time.Since(info.StartedAt))
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), line)
			return err
		},
	}
}

// uptime renders d coarsely: 42s, 3m, 2h5m.
func uptime(d time.Duration) string {
	switch {
	case d < time.Minute:
		return fmt.Sprintf("%ds", int(d.Seconds()))
	case d < time.Hour:
		return fmt.Sprintf("%dm", int(d.Minutes()))
	default:
		return fmt.Sprintf("%dh%dm", int(d.Hours()), int(d.Minutes())%60)
	}
}
