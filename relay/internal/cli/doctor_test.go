// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func TestDoctorResolvesHeaderSecrets(t *testing.T) {
	d := home(t)
	var got string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Get("X-Org")
		_, _ = w.Write([]byte(`{"data":[{"id":"m1"}]}`))
	}))
	defer up.Close()
	t.Setenv("FRAPTO_DOCTOR_HDR", "hdr-sekrit")
	cfg := &config.Config{Providers: []config.Provider{
		{ID: "ok", Type: "openai-compat", BaseURL: up.URL, Headers: map[string]string{"X-Org": "env:FRAPTO_DOCTOR_HDR"}},
		{ID: "bad", Type: "openai-compat", BaseURL: up.URL, Headers: map[string]string{"X-Org": "env:FRAPTO_DOCTOR_MISSING"}},
	}}
	out := checkProviderKeys(context.Background(), d, cfg)
	require.Len(t, out, 2)
	require.Equal(t, checkOK, out[0].Status, out[0].Detail)
	require.Equal(t, "hdr-sekrit", got)
	require.Equal(t, checkFail, out[1].Status)
	require.Equal(t, "a header secret could not be resolved", out[1].Detail)
}
