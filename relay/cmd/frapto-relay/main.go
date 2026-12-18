// SPDX-License-Identifier: Apache-2.0

// Command frapto-relay is the Frapto Relay entry point.
package main

import (
	"os"

	"github.com/pjqwgumh-maker/frapto/relay/internal/cli"
)

func main() {
	if err := cli.NewRootCmd().Execute(); err != nil {
		os.Exit(1)
	}
}
