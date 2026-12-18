// SPDX-License-Identifier: Apache-2.0

package chat

import "strings"

// IsQuotaMessage reports whether an upstream message describes an exhausted
// quota or billing problem rather than a transient rate limit.
func IsQuotaMessage(msg string) bool {
	m := strings.ToLower(msg)
	if strings.Contains(m, "quota") &&
		(strings.Contains(m, "exceeded") || strings.Contains(m, "exhausted") || strings.Contains(m, "insufficient")) {
		return true
	}
	return strings.Contains(m, "billing") || strings.Contains(m, "credit balance")
}

// IsContentFilterMessage reports whether an upstream message says the request
// or response was blocked by a content filter.
func IsContentFilterMessage(msg string) bool {
	m := strings.ToLower(msg)
	for _, s := range []string{"content_filter", "safety", "blocked", "content policy"} {
		if strings.Contains(m, s) {
			return true
		}
	}
	return false
}
