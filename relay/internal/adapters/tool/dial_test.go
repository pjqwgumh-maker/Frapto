// SPDX-License-Identifier: Apache-2.0
package tool

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

func TestDoJSONMarksDialErrorNotSent(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := l.Addr().String()
	require.NoError(t, l.Close()) // nothing listens: connection refused
	req, _ := http.NewRequest("GET", "http://"+addr, nil)
	err = DoJSON(context.Background(), http.DefaultClient, req, secrets.Secret{}, nil, nil)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.True(t, ue.NotSent)
	require.Zero(t, ue.Status)
}

func TestDoJSONReadTimeoutIsNotMarkedNotSent(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { time.Sleep(300 * time.Millisecond) }))
	defer srv.Close()
	c := &http.Client{Timeout: 50 * time.Millisecond}
	req, _ := http.NewRequest("GET", srv.URL, nil)
	err := DoJSON(context.Background(), c, req, secrets.Secret{}, nil, nil)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.False(t, ue.NotSent)
	require.Equal(t, chat.ClassTimeout, ue.Class)
}
