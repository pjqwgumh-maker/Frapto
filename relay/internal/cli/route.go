// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
)

func newRouteCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "route", Short: "Manage routes"}
	cmd.AddCommand(newRouteListCmd(), newRouteShowCmd(), newRouteSetCmd(), newRouteSimulateCmd())
	return cmd
}

type routeJSON struct {
	Name     string   `json:"name"`
	Category string   `json:"category"`
	Targets  []string `json:"targets"`
}

func toRouteJSON(r config.Route) routeJSON {
	out := routeJSON{Name: r.Name, Category: r.Category, Targets: []string{}}
	for _, t := range r.Targets {
		m := t.Model
		if m == "" {
			m = t.Provider + "/*"
		}
		out.Targets = append(out.Targets, m)
	}
	return out
}

func printRoute(cmd *cobra.Command, r routeJSON) {
	_, _ = fmt.Fprintf(cmd.OutOrStdout(), "%s  %s\n", r.Name, strings.Join(r.Targets, " → "))
}

func newRouteListCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List routes",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			_, c, err := loadConfig()
			if err != nil {
				return err
			}
			rows := make([]routeJSON, 0, len(c.Routes))
			for _, r := range c.Routes {
				rows = append(rows, toRouteJSON(r))
			}
			if jsonOut(cmd) {
				return printJSON(cmd, rows)
			}
			for _, r := range rows {
				printRoute(cmd, r)
			}
			return nil
		},
	}
}

func newRouteShowCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "show <name>",
		Short: "Show one route",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			_, c, err := loadConfig()
			if err != nil {
				return err
			}
			r, ok := c.Route(args[0])
			if !ok {
				return fmt.Errorf("no route %q", args[0])
			}
			if jsonOut(cmd) {
				return printJSON(cmd, toRouteJSON(*r))
			}
			printRoute(cmd, toRouteJSON(*r))
			return nil
		},
	}
}

func newRouteSetCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "set <name> <provider/model>...",
		Short: "Replace a route's targets (creating the route if needed)",
		Args:  cobra.MinimumNArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			name := args[0]
			targets := make([]config.Target, 0, len(args)-1)
			for _, m := range args[1:] {
				targets = append(targets, config.Target{Model: m})
			}
			if err := editConfig(cmd.Context(), d, cmd.ErrOrStderr(), func(c *config.Config) error {
				for i := range c.Routes {
					if c.Routes[i].Name == name {
						c.Routes[i].Targets = targets
						return nil
					}
				}
				c.Routes = append(c.Routes, config.Route{Name: name, Targets: targets})
				return nil
			}); err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]any{"route": name, "targets": args[1:]})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "route %s: %s\n", name, strings.Join(args[1:], " → "))
			return err
		},
	}
}

func newRouteSimulateCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "simulate <name>",
		Short: "Show the order the running relay would try targets and keys now",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			info, ok, err := runningRelay(cmd.Context(), d)
			if err != nil {
				return err
			}
			if !ok {
				return fmt.Errorf("route simulate needs a running relay: %w", discovery.ErrNotRunning)
			}
			var out struct {
				Route    string                  `json:"route"`
				Attempts []router.PlannedAttempt `json:"attempts"`
			}
			if _, err := adminDo(cmd.Context(), info, http.MethodPost, "/admin/v1/routes/"+url.PathEscape(args[0])+":simulate", &out); err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, out)
			}
			for i, a := range out.Attempts {
				line := fmt.Sprintf("%d. %s  key %s", i+1, a.Target, a.KeyName)
				if a.Reason != "" {
					line += "  (" + a.Reason + ")"
				}
				_, _ = fmt.Fprintln(cmd.OutOrStdout(), line)
			}
			return nil
		},
	}
}
