// SPDX-License-Identifier: Apache-2.0

// Package version holds the build version, injected with -ldflags.
package version

// Version is the frapto-relay version. Release builds override it via
// -ldflags "-X github.com/pjqwgumh-maker/frapto/relay/internal/version.Version=...".
var Version = "0.0.0-dev"
