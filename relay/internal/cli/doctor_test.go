// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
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

func TestDoctorWarnsMaxDailyUSDOnChatRoute(t *testing.T) {
	d := home(t)
	cfg := strings.Replace(fakeConfig, `targets = [{ model = "a/m" }, { model = "b/m" }]`,
		`targets = [{ model = "a/m", max_daily_usd = 1.5 }, { model = "b/m" }]`, 1)
	require.NotEqual(t, fakeConfig, cfg)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(cfg), 0o600))
	var warns []check
	for _, c := range runDoctor(context.Background(), d) {
		if strings.HasPrefix(c.Name, "route ") {
			warns = append(warns, c)
		}
	}
	require.Len(t, warns, 1)
	require.Equal(t, "route fast target a/m", warns[0].Name)
	require.Equal(t, checkWarn, warns[0].Status)
	require.Contains(t, warns[0].Detail, "max_daily_usd")
	require.Contains(t, warns[0].Detail, "not enforced for chat")
	// doctor and the Admin API's lint warnings say exactly the same thing
	require.Equal(t, config.ChatDailyCapWarning, warns[0].Detail)

	// no cap on a chat target, or a cap on a tool route: no warning
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(fakeConfig), 0o600))
	for _, c := range runDoctor(context.Background(), d) {
		require.False(t, strings.HasPrefix(c.Name, "route "), "%+v", c)
	}
}
