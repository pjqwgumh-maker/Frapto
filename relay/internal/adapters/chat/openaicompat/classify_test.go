// SPDX-License-Identifier: Apache-2.0
package openaicompat

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
)

func TestClassify(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{429, "", chat.ClassRateLimited},
		{401, "", chat.ClassAuth},
		{403, "", chat.ClassAuth},
		{500, "", chat.ClassServer},
		{502, "", chat.ClassServer},
		{503, "", chat.ClassServer},
		{504, "", chat.ClassServer},
		{529, "", chat.ClassServer},
		{400, `{"error":{"code":"context_length_exceeded"}}`, chat.ClassContextLength},
		{400, "This model's maximum context length is 8192", chat.ClassContextLength},
		{400, "too many tokens", chat.ClassContextLength},
		{400, "bad param", chat.ClassBadRequest},
		{404, "", chat.ClassBadRequest},
		{422, "", chat.ClassBadRequest},
	}
	for _, c := range cases {
		require.Equal(t, c.want, Classify(c.status, []byte(c.body)), "status %d body %q", c.status, c.body)
	}
}

func TestClassifyQuotaAndContentFilter(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{429, `{"error":{"message":"You exceeded your current quota"}}`, chat.ClassQuotaExhausted},
		{429, `{"error":{"message":"rate limit"}}`, chat.ClassRateLimited},
		{400, `{"error":{"code":"content_filter"}}`, chat.ClassContentFilter},
		{403, `{"error":{"message":"blocked by content policy"}}`, chat.ClassContentFilter},
		{403, `{"error":{"message":"invalid api key"}}`, chat.ClassAuth},
		{403, `{"error":{"message":"your IP is blocked"}}`, chat.ClassAuth},
		{403, `{"error":{"message":"account blocked"}}`, chat.ClassAuth},
		{429, `{"error":{"message":"Rate limit reached for gpt-4. Visit https://platform.openai.com/account/billing to add a payment method"}}`, chat.ClassRateLimited},
		{400, `{"error":{"message":"maximum context length, blocked"}}`, chat.ClassContextLength},
	}
	for _, c := range cases {
		require.Equal(t, c.want, Classify(c.status, []byte(c.body)), "status %d body %q", c.status, c.body)
	}
}
