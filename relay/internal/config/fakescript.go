// SPDX-License-Identifier: Apache-2.0

package config

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

// ValidateFakeScriptEntry checks one FakeSpec.Script entry: ok, 429[:<retry-after>],
// 401, 500, 400[:context_length], quota, content_filter, ttft:<duration>, drop:<n>.
func ValidateFakeScriptEntry(entry string) error {
	kind, arg, _ := strings.Cut(entry, ":")
	switch kind {
	case "ok", "401", "500", "quota", "content_filter":
		if arg != "" {
			return fmt.Errorf("script entry %q: %s takes no argument", entry, kind)
		}
	case "429":
	case "400":
		if arg != "" && arg != "context_length" {
			return fmt.Errorf("script entry %q: unknown 400 argument", entry)
		}
	case "ttft":
		if d, err := time.ParseDuration(arg); err != nil || d < 0 {
			return fmt.Errorf("script entry %q: ttft needs a non-negative duration", entry)
		}
	case "drop":
		if n, err := strconv.Atoi(arg); err != nil || n < 0 {
			return fmt.Errorf("script entry %q: drop needs a non-negative integer", entry)
		}
	default:
		return fmt.Errorf("script entry %q: unknown entry", entry)
	}
	return nil
}

// ParseFakePollEntry parses one FakeSpec.PollScript entry: queued,
// running[:<0..1>], succeeded, failed or 500. It returns the kind and the
// progress (0 unless running). Progress must be finite and within 0..1.
func ParseFakePollEntry(entry string) (kind string, progress float64, err error) {
	kind, arg, _ := strings.Cut(entry, ":")
	switch kind {
	case "queued", "succeeded", "failed", "500":
		if arg != "" {
			return "", 0, fmt.Errorf("poll_script entry %q: %s takes no argument", entry, kind)
		}
	case "running":
		if arg != "" {
			p, perr := strconv.ParseFloat(arg, 64)
			if perr != nil || math.IsNaN(p) || math.IsInf(p, 0) || p < 0 || p > 1 {
				return "", 0, fmt.Errorf("poll_script entry %q: progress must be a number from 0 to 1", entry)
			}
			progress = p
		}
	default:
		return "", 0, fmt.Errorf("poll_script entry %q: unknown entry", entry)
	}
	return kind, progress, nil
}
