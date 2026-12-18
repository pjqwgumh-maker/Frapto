// SPDX-License-Identifier: Apache-2.0

// Command genschema writes the config JSON Schema to stdout.
package main

import (
	"fmt"
	"os"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func main() {
	b, err := config.Schema()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	_, _ = os.Stdout.Write(b)
}
