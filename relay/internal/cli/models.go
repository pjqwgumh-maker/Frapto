// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

type modelJSON struct {
	Provider      string    `json:"provider"`
	Model         string    `json:"model"`
	SyncedAt      time.Time `json:"synced_at"`
	Known         bool      `json:"known"`
	ContextWindow int       `json:"context_window,omitempty"`
	Tools         string    `json:"tools,omitempty"`
	Vision        bool      `json:"vision,omitempty"`
}

func newModelsCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "models", Short: "Synced provider models"}
	cmd.AddCommand(newModelsSyncCmd(), newModelsListCmd())
	return cmd
}

func printModels(cmd *cobra.Command, ms []modelJSON) error {
	if jsonOut(cmd) {
		return printJSON(cmd, ms)
	}
	for _, m := range ms {
		line := m.Provider + "/" + m.Model
		if m.ContextWindow > 0 {
			line += fmt.Sprintf("  ctx %d", m.ContextWindow)
		}
		if m.Tools != "" {
			line += "  tools:" + m.Tools
		}
		if m.Vision {
			line += "  vision"
		}
		_, _ = fmt.Fprintln(cmd.OutOrStdout(), line)
	}
	return nil
}

func newModelsSyncCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "sync",
		Short: "Ask the running relay to sync every provider's model list now",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			info, ok, err := runningRelay(cmd.Context(), d)
			if err != nil {
				return err
			}
			if !ok {
				return fmt.Errorf("models sync needs a running relay: %w", discovery.ErrNotRunning)
			}
			var out struct {
				Models []modelJSON `json:"models"`
			}
			if _, err := adminDo(cmd.Context(), info, http.MethodPost, "/admin/v1/models:sync", &out); err != nil {
				return err
			}
			return printModels(cmd, out.Models)
		},
	}
}

func newModelsListCmd() *cobra.Command {
	var provider, capability string
	cmd := &cobra.Command{
		Use:   "list",
		Short: "List synced models",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if capability != "" && capability != "tools" && capability != "vision" {
				return fmt.Errorf("--capability must be tools or vision")
			}
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			ms, err := listModels(cmd, d)
			if err != nil {
				return err
			}
			out := []modelJSON{}
			for _, m := range ms {
				if provider != "" && m.Provider != provider {
					continue
				}
				if capability == "tools" && (m.Tools == "" || m.Tools == "no") {
					continue
				}
				if capability == "vision" && !m.Vision {
					continue
				}
				out = append(out, m)
			}
			return printModels(cmd, out)
		},
	}
	cmd.Flags().StringVar(&provider, "provider", "", "only this provider id")
	cmd.Flags().StringVar(&capability, "capability", "", "only models with this capability: tools or vision")
	return cmd
}

func listModels(cmd *cobra.Command, d paths.Dirs) ([]modelJSON, error) {
	info, ok, err := runningRelay(cmd.Context(), d)
	if err != nil {
		return nil, err
	}
	if ok {
		var out struct {
			Models []modelJSON `json:"models"`
		}
		_, err := adminDo(cmd.Context(), info, http.MethodGet, "/admin/v1/models", &out)
		return out.Models, err
	}
	db, err := openDB(d)
	if err != nil {
		return nil, err
	}
	defer func() { _ = db.Close() }()
	syncer := catalog.NewSyncer(db, nil, nil, catalog.Embedded(), slog.Default())
	sm, err := syncer.Models(cmd.Context())
	if err != nil {
		return nil, err
	}
	out := make([]modelJSON, 0, len(sm))
	for _, m := range sm {
		out = append(out, modelJSON{Provider: m.Provider, Model: m.Model, SyncedAt: m.SyncedAt, Known: m.Known,
			ContextWindow: m.Info.ContextWindow, Tools: m.Info.Tools, Vision: m.Info.Vision})
	}
	return out, nil
}
