// SPDX-License-Identifier: Apache-2.0
package gemini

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
		{429, `{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}`, chat.ClassRateLimited},
		{429, `{"error":{"code":429,"message":"Quota exceeded for metric: generate_content_free_tier_requests, limit: 50","status":"RESOURCE_EXHAUSTED","details":[{"violations":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}]}}`, chat.ClassQuotaExhausted},
		{429, `{"error":{"message":"You exceeded your current quota per day","status":"RESOURCE_EXHAUSTED"}}`, chat.ClassQuotaExhausted},
		{429, `{"error":{"message":"Quota exceeded for metric: requests per minute","status":"RESOURCE_EXHAUSTED","details":[{"violations":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}]}]}}`, chat.ClassRateLimited},
		{401, "", chat.ClassAuth},
		{403, `{"error":{"status":"PERMISSION_DENIED"}}`, chat.ClassAuth},
		{400, `{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}`, chat.ClassAuth},
		{500, `{"error":{"status":"INTERNAL"}}`, chat.ClassServer},
		{503, `{"error":{"status":"UNAVAILABLE"}}`, chat.ClassServer},
		{502, "", chat.ClassServer},
		{504, "", chat.ClassServer},
		{400, `{"error":{"message":"The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).","status":"INVALID_ARGUMENT"}}`, chat.ClassContextLength},
		{400, `{"error":{"message":"Invalid JSON payload","status":"INVALID_ARGUMENT"}}`, chat.ClassBadRequest},
		{404, `{"error":{"status":"NOT_FOUND"}}`, chat.ClassBadRequest},
		{418, `{"error":{"status":"RESOURCE_EXHAUSTED"}}`, chat.ClassRateLimited},
		{418, `{"error":{"status":"UNAVAILABLE"}}`, chat.ClassServer},
	}
	for _, c := range cases {
		require.Equal(t, c.want, Classify(c.status, []byte(c.body)), "%d %s", c.status, c.body)
	}
}
