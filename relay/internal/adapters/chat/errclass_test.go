// SPDX-License-Identifier: Apache-2.0

package chat

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestIsQuotaMessage(t *testing.T) {
	for _, m := range []string{
		"You exceeded your current quota",
		"Quota exhausted for this project",
		"Your credit balance is too low",
		"Billing hard limit reached",
		"insufficient quota",
		"Your account is not active, please check your billing details",
	} {
		require.True(t, IsQuotaMessage(m), m)
	}
	for _, m := range []string{"rate limit reached", "too many requests", "quota", "exceeded",
		"Rate limit reached for gpt-4. Visit https://platform.openai.com/account/billing to add a payment method",
		"Rate limit reached"} {
		require.False(t, IsQuotaMessage(m), m)
	}
}

func TestIsContentFilterMessage(t *testing.T) {
	for _, m := range []string{
		"finish_reason: content_filter",
		"Blocked by safety settings",
		"Request violates our Content Policy",
		"response was blocked",
	} {
		require.True(t, IsContentFilterMessage(m), m)
	}
	for _, m := range []string{"invalid model", "missing field messages", "context length exceeded"} {
		require.False(t, IsContentFilterMessage(m), m)
	}
}
