// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

// A key the operator disabled is skipped by doctor (as by the Relay), and the
// provider is not blamed for it.
func TestDoctorSkipsDisabledKeys(t *testing.T) {
	d := home(t)
	var keys []string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		keys = append(keys, r.Header.Get("Authorization"))
		_, _ = w.Write([]byte(`{"data":[{"id":"m1"}]}`))
	}))
	defer up.Close()
	t.Setenv("FRAPTO_DOCTOR_K1", "key-one")
	t.Setenv("FRAPTO_DOCTOR_K2", "key-two")
	cfg := &config.Config{Providers: []config.Provider{
		{ID: "two", Type: "openai-compat", BaseURL: up.URL, Keys: []string{"env:FRAPTO_DOCTOR_K1", "env:FRAPTO_DOCTOR_K2"}},
		{ID: "one", Type: "openai-compat", BaseURL: up.URL, Keys: []string{"env:FRAPTO_DOCTOR_K1"}},
	}}
	// no database: nothing is disabled
	out := checkProviderKeys(context.Background(), d, cfg)
	require.Equal(t, checkOK, out[0].Status, out[0].Detail)
	require.Len(t, keys, 3)

	db, err := openDB(d)
	require.NoError(t, err)
	require.NoError(t, db.SetKeyDisabled(context.Background(), "env:FRAPTO_DOCTOR_K1", true))
	require.NoError(t, db.Close())
	keys = nil
	out = checkProviderKeys(context.Background(), d, cfg)
	require.Equal(t, []string{"Bearer key-two"}, keys, "the disabled key is never sent")
	require.Equal(t, check{"provider two", checkOK, "1 models; 1 disabled key(s) skipped"}, out[0])
	require.Equal(t, check{"provider one", checkWarn, "every key is disabled (skipped)"}, out[1])
}

// A relay.db that cannot be read is a warning, not silence: disabled keys may
// then be probed. Doctor never migrates or creates the database.
func TestDoctorWarnsWhenDisabledKeysCannotBeRead(t *testing.T) {
	d := home(t)
	require.NoError(t, os.WriteFile(filepath.Join(d.Data, "relay.db"), []byte("this is not a database, at all, no"), 0o600))
	cfg := &config.Config{Providers: []config.Provider{{ID: "k", Type: "fake", Keys: []string{"env:X"}}}}
	out := checkProviderKeys(context.Background(), d, cfg)
	require.Equal(t, "disabled keys", out[0].Name)
	require.Equal(t, checkWarn, out[0].Status)

	// no database at all: nothing to warn about, and none is created
	d2 := home(t)
	out = checkProviderKeys(context.Background(), d2, cfg)
	require.NotEqual(t, "disabled keys", out[0].Name)
	_, err := os.Stat(filepath.Join(d2.Data, "relay.db"))
	require.True(t, os.IsNotExist(err))
}
