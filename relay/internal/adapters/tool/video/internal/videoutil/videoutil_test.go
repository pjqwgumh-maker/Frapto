// SPDX-License-Identifier: Apache-2.0

package videoutil

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

func TestNearestTiesGoUp(t *testing.T) {
	require.Equal(t, 9, Nearest(7, 5, 9))
	require.Equal(t, 5, Nearest(6, 5, 9))
	require.Equal(t, 6, Nearest(5, 4, 6, 8))
	require.Equal(t, 8, Nearest(7, 4, 6, 8))
	require.Equal(t, 4, Nearest(-10, 4, 6, 8))
}

func TestReason(t *testing.T) {
	key := secrets.Secret{Value: "KEY-abc-123"}
	got := Reason("bad KEY-abc-123\n\tsee https://x.example/a?b=KEY-abc-123 or www.x.example or cdn.example.com/p/q done", key)
	require.NotContains(t, got, "KEY-abc-123")
	require.NotContains(t, got, "example")
	require.Equal(t, "bad *** see [url] or [url] or [url] done", got)
	require.Len(t, []rune(Reason(strings.Repeat("é", 1000), key)), MaxReasonRunes)
	require.Empty(t, Reason("  \n ", key))
}

func TestSubmittedClearsStatusOnly2xx(t *testing.T) {
	ok := Submitted(&chat.UpstreamError{Class: chat.ClassServer, Status: 200, Message: "m"}).(*chat.UpstreamError)
	require.Zero(t, ok.Status)
	st := &chat.UpstreamError{Class: chat.ClassServer, Status: 500}
	require.Equal(t, 500, Submitted(st).(*chat.UpstreamError).Status)
	ns := &chat.UpstreamError{Class: chat.ClassServer, NotSent: true}
	require.True(t, Submitted(ns).(*chat.UpstreamError).NotSent)
}

func TestURLPolicyStrictByDefault(t *testing.T) {
	var p URLPolicy
	for _, ok := range []string{"https://a.example/x", "https://a.example:443/x"} {
		_, err := p.Check(ok)
		require.NoError(t, err, ok)
	}
	for _, bad := range []string{"", "http://a.example/x", "https://u@a.example/x", "https://1.2.3.4/x", "https://[::1]/x", "https://a.example:444/x", "mailto:a@b.c", "https://a.example/\x00", "https:a.example/x"} {
		_, err := p.Check(bad)
		require.ErrorIs(t, err, ErrBadURL, bad)
	}
}

func TestValidToken(t *testing.T) {
	for _, ok := range []string{"16:9", "720p", "4k", "1080p"} {
		require.True(t, ValidToken(ok), ok)
	}
	for _, bad := range []string{"", "a b", "16:9\"}", strings.Repeat("a", 33), "a/b"} {
		require.False(t, ValidToken(bad), bad)
	}
}
