// SPDX-License-Identifier: Apache-2.0

package errbody

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestFieldsReadsNamedStringsOnly(t *testing.T) {
	body := []byte(`{"name":"content_moderation","errors":["a","b"],"meta":{"name":"skipped"},"n":5,"deep":{"name":["x"]}}`)
	require.ElementsMatch(t, []string{"content_moderation", "x"}, Fields(body, map[string]bool{"name": true}))
	require.ElementsMatch(t, []string{"a", "b"}, Fields(body, map[string]bool{"errors": true}))
	require.Nil(t, Fields([]byte(`not json name`), map[string]bool{"name": true}))
}

func TestIsQuotaBody(t *testing.T) {
	require.True(t, IsQuotaBody([]byte(`{"error":{"code":"insufficient_quota"}}`)))
	require.True(t, IsQuotaBody([]byte(`{"error":{"code":"billing_hard_limit_reached"}}`)))
	require.False(t, IsQuotaBody([]byte(`{"error":{"message":"rate limit: quota exceeded per minute"}}`)))
	require.False(t, IsQuotaBody([]byte(`insufficient_quota but not json`)))
}
