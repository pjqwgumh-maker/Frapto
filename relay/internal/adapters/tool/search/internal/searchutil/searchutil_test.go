// SPDX-License-Identifier: Apache-2.0

package searchutil

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
)

func TestClassify(t *testing.T) {
	cases := []struct {
		status int
		body   string
		quota  []int
		want   chat.ErrClass
	}{
		{401, "", nil, chat.ClassAuth},
		{403, "", nil, chat.ClassAuth},
		{429, `{"error":"slow"}`, nil, chat.ClassRateLimited},
		{429, `{"error":"quota exceeded"}`, nil, chat.ClassQuotaExhausted},
		{429, `{"error":"plan limit reached"}`, nil, chat.ClassRateLimited},
		{429, `{"error":"usage limit"}`, nil, chat.ClassRateLimited},
		{429, `not json at all quota exceeded`, nil, chat.ClassRateLimited},
		{429, ``, nil, chat.ClassRateLimited},
		// Realistic rate limits that mention quota-ish words must stay rate_limited.
		{429, `{"type":"ErrorResponse","error":{"id":"x","status":429,"code":"RATE_LIMITED","detail":"Request rate limit exceeded for plan","meta":{"plan":"Free","rate_limit":1,"rate_limit_per_second":1,"quota_limit":2000,"quota_current":13}}}`, nil, chat.ClassRateLimited},
		{429, `{"error":{"code":"RATE_LIMITED","detail":"quota exceeded","meta":{"quota_limit":5}}}`, nil, chat.ClassRateLimited},
		{429, `{"error":{"message":"You have exceeded your usage limit per second"}}`, nil, chat.ClassRateLimited},
		{429, `{"message":"Rate limit exceeded: quota per minute"}`, nil, chat.ClassRateLimited},
		{429, `{"detail":"Too many requests: usage limit per minute"}`, nil, chat.ClassRateLimited},
		// Real quota exhaustion.
		{429, `{"type":"ErrorResponse","error":{"id":"x","status":429,"code":"QUOTA_LIMITED","detail":"Request quota limit exceeded for plan","meta":{"quota_limit":2000,"quota_current":2000}}}`, nil, chat.ClassQuotaExhausted},
		{429, `{"message":"Not enough credits"}`, nil, chat.ClassQuotaExhausted},
		{429, `{"error":{"message":"insufficient_quota"}}`, nil, chat.ClassQuotaExhausted},
		{402, "", nil, chat.ClassQuotaExhausted},
		{400, `{"message":"Not enough credits"}`, nil, chat.ClassQuotaExhausted},
		{400, `{"message":"bad"}`, nil, chat.ClassBadRequest},
		{422, "", nil, chat.ClassBadRequest},
		{500, "", nil, chat.ClassServer},
		{503, "", nil, chat.ClassServer},
		{432, "", []int{432, 433}, chat.ClassQuotaExhausted},
	}
	for _, c := range cases {
		got := Classify(c.status, []byte(c.body), c.quota...)
		require.Equal(t, c.want, got.Class, "%d %s", c.status, c.body)
		require.Equal(t, c.status, got.Status)
	}
}

func TestLenientStr(t *testing.T) {
	var v struct {
		A, B, C, D, E, F Str
	}
	require.NoError(t, json.Unmarshal([]byte(`{"A":"x","B":12,"C":null,"D":{"o":1},"E":[1],"F":true}`), &v))
	require.Equal(t, Str("x"), v.A)
	require.Equal(t, Str("12"), v.B)
	require.Empty(t, v.C)
	require.Empty(t, v.D)
	require.Empty(t, v.E)
	require.Empty(t, v.F)
}

func TestStrCapsOnUTF8Boundary(t *testing.T) {
	big := strings.Repeat("あ", MaxFieldBytes) // 3 bytes each
	var v struct{ A Str }
	b, _ := json.Marshal(map[string]string{"A": big})
	require.NoError(t, json.Unmarshal(b, &v))
	require.LessOrEqual(t, len(v.A), MaxFieldBytes)
	require.Greater(t, len(v.A), MaxFieldBytes-4)
	require.True(t, utf8.ValidString(string(v.A)))
	require.Equal(t, "short", Cap("short"))
}

func TestDecodeItemsSkipsBadItems(t *testing.T) {
	type item struct{ T Str }
	raws := []json.RawMessage{json.RawMessage(`{"T":"a"}`), json.RawMessage(`"junk"`), json.RawMessage(`{"T":5}`), json.RawMessage(`null`)}
	got := DecodeItems[item](raws)
	require.Equal(t, []item{{"a"}, {"5"}}, got)
}

func TestClassifyMessageIgnoresBody(t *testing.T) {
	got := Classify(400, []byte(`{"q":"my secret query"}`))
	require.NotContains(t, got.Message, "secret")
}

func TestRecencyBucket(t *testing.T) {
	for in, want := range map[int]int{-1: 0, 0: 0, 1: 1, 2: 7, 7: 7, 8: 31, 31: 31, 32: 365, 900: 365} {
		require.Equal(t, want, RecencyBucket(in), in)
	}
}
