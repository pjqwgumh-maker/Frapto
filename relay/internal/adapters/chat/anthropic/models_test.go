// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

func TestListModelsPaginates(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/v1/models", r.URL.Path)
		require.Equal(t, "k", r.Header.Get("x-api-key"))
		require.Equal(t, apiVersion, r.Header.Get("anthropic-version"))
		if r.URL.Query().Get("after_id") == "" {
			_, _ = w.Write([]byte(`{"data":[{"id":"claude-a"}],"has_more":true,"last_id":"claude-a"}`))
			return
		}
		require.Equal(t, "claude-a", r.URL.Query().Get("after_id"))
		_, _ = w.Write([]byte(`{"data":[{"id":"claude-b"}],"has_more":false,"last_id":"claude-b"}`))
	}))
	defer up.Close()
	got, err := New(config.Policy{}).ListModels(context.Background(), &config.Provider{BaseURL: up.URL}, secrets.Secret{Value: "k"})
	require.NoError(t, err)
	require.Equal(t, []string{"claude-a", "claude-b"}, got)
}
