// SPDX-License-Identifier: Apache-2.0

// Command frapto-relay is the Frapto Relay entry point.
package main

import (
	"fmt"
	"os"

	"github.com/pjqwgumh-maker/frapto/relay/internal/cli"
)

func main() {
	if err := cli.NewRootCmd().Execute(); err != nil {
		if !cli.IsSilent(err) {
			fmt.Fprintln(os.Stderr, "Error:", err)
		}
		os.Exit(1)
	}
}
