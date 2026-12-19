// SPDX-License-Identifier: Apache-2.0

package searchutil

import (
	"testing"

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

func TestClassifyMessageIgnoresBody(t *testing.T) {
	got := Classify(400, []byte(`{"q":"my secret query"}`))
	require.NotContains(t, got.Message, "secret")
}

func TestRecencyBucket(t *testing.T) {
	for in, want := range map[int]int{-1: 0, 0: 0, 1: 1, 2: 7, 7: 7, 8: 31, 31: 31, 32: 365, 900: 365} {
		require.Equal(t, want, RecencyBucket(in), in)
	}
}
