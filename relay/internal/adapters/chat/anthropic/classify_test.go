// SPDX-License-Identifier: Apache-2.0
package anthropic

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
		{429, `{"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`, chat.ClassRateLimited},
		{429, `{"type":"error","error":{"message":"Your credit balance is too low"}}`, chat.ClassQuotaExhausted},
		{401, "", chat.ClassAuth},
		{403, "", chat.ClassAuth},
		{500, "", chat.ClassServer},
		{502, "", chat.ClassServer},
		{503, "", chat.ClassServer},
		{504, "", chat.ClassServer},
		{529, `{"type":"error","error":{"type":"overloaded_error"}}`, chat.ClassServer},
		{400, `{"type":"error","error":{"message":"prompt is too long: 210000 tokens > 200000 maximum"}}`, chat.ClassContextLength},
		{400, `{"error":{"message":"input exceeds the context window"}}`, chat.ClassContextLength},
		{400, `{"error":{"message":"max_tokens: Field required"}}`, chat.ClassBadRequest},
		{404, "", chat.ClassBadRequest},
		{400, `{"error":{"message":"invalid context_management setting"}}`, chat.ClassBadRequest},
		{400, `{"error":{"message":"request exceeds the model context limit"}}`, chat.ClassContextLength},
	}
	for _, c := range cases {
		require.Equal(t, c.want, Classify(c.status, []byte(c.body)), "status %d body %q", c.status, c.body)
	}
}
