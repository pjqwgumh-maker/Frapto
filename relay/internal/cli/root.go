// SPDX-License-Identifier: Apache-2.0

// Package cli defines the frapto-relay command tree.
package cli

import (
	"encoding/json"
	"errors"

	"github.com/spf13/cobra"
)

// errSilent signals a failure whose explanation has already been printed;
// callers should exit with status 1 without printing anything more.
var errSilent = errors.New("exit status 1")

// IsSilent reports whether err needs no further message before exiting 1.
func IsSilent(err error) bool { return errors.Is(err, errSilent) }

// NewRootCmd builds the root command; subcommands are attached here.
func NewRootCmd() *cobra.Command {
	root := &cobra.Command{
		Use:           "frapto-relay",
		Short:         "Frapto Relay: a local OpenAI-compatible LLM gateway with automatic fallback",
		SilenceUsage:  true,
		SilenceErrors: true,
	}
	root.PersistentFlags().Bool("json", false, "print machine-readable JSON")
	root.AddCommand(newVersionCmd(), newServeCmd(), newStatusCmd(), newKeyCmd(), newChatCmd(), newConfigCmd(),
		newProviderCmd(), newRouteCmd(), newModelsCmd(), newLogsCmd(), newUsageCmd(),
		newDoctorCmd(), newServiceCmd(), newTokenCmd(), newSearchCmd(), newImageCmd(), newVideoCmd(), newJobCmd())
	root.AddCommand(newLifecycleCmds()...)
	return root
}

func jsonOut(cmd *cobra.Command) bool {
	v, _ := cmd.Flags().GetBool("json")
	return v
}

func printJSON(cmd *cobra.Command, v any) error {
	enc := json.NewEncoder(cmd.OutOrStdout())
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
