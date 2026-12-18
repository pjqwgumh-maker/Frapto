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
