// SPDX-License-Identifier: Apache-2.0

package chat

import "strings"

// IsQuotaMessage reports whether an upstream message describes an exhausted
// quota or billing problem rather than a transient rate limit.
func IsQuotaMessage(msg string) bool {
	m := strings.ToLower(msg)
	if strings.Contains(m, "insufficient_quota") || strings.Contains(m, "credit balance") {
		return true
	}
	if strings.Contains(m, "quota") &&
		(strings.Contains(m, "exceeded") || strings.Contains(m, "exhausted") || strings.Contains(m, "insufficient")) {
		return true
	}
	// "billing" alone also appears in transient rate-limit texts (e.g. a link
	// to /account/billing), so require a hard-limit style phrase.
	if strings.Contains(m, "billing") {
		if strings.Contains(m, "hard limit") || strings.Contains(m, "not active") {
			return true
		}
		return strings.Contains(m, "limit reached") && !strings.Contains(m, "rate limit")
	}
	return false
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
