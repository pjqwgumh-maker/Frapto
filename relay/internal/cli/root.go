// SPDX-License-Identifier: Apache-2.0

// Package cli defines the frapto-relay command tree.
package cli

import "github.com/spf13/cobra"

// NewRootCmd builds the root command; subcommands are attached here.
func NewRootCmd() *cobra.Command {
	root := &cobra.Command{
		Use:          "frapto-relay",
		Short:        "Frapto Relay: a local OpenAI-compatible LLM gateway with automatic fallback",
		SilenceUsage: true,
	}
	root.AddCommand(newVersionCmd())
	return root
}
