// SPDX-License-Identifier: Apache-2.0
package cli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"

	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const disabledKeyConfig = `version = 1

[server]
listen = "127.0.0.1:0"

[[providers]]
id = "a"
type = "fake"
keys = ["env:FRAPTO_TEST_DK1", "env:FRAPTO_TEST_DK2"]

[[routes]]
name = "fast"
targets = [{ model = "a/m" }]

[defaults]
chat = "fast"
`

// A key disabled before the relay started (persisted in relay.db) is disabled
// in the tracker from the first request.
func TestServeLoadsDisabledKeysAtStart(t *testing.T) {
	t.Setenv("FRAPTO_TEST_DK1", "v1")
	t.Setenv("FRAPTO_TEST_DK2", "v2")
	d := home(t)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(disabledKeyConfig), 0o600))
	db, err := store.Open(filepath.Join(d.Data, "relay.db"))
	require.NoError(t, err)
	require.NoError(t, db.SetKeyDisabled(context.Background(), "env:FRAPTO_TEST_DK1", true))
	require.NoError(t, db.Close())

	info, _, _ := startServe(t, d)
	code, out := apiDo(t, info, "GET", "/admin/v1/health?deep=true", "")
	require.Equal(t, 200, code, "%v", out)
	keys := out["keys"].(map[string]any)
	require.Equal(t, "disabled", keys["a/FRAPTO_TEST_DK1"].(map[string]any)["state"])
	require.Equal(t, "ok", keys["a/FRAPTO_TEST_DK2"].(map[string]any)["state"])
}

func TestSecretsBackendFromEnv(t *testing.T) {
	for _, v := range []string{"", "auto", "keychain", "AUTO"} {
		force, err := forceFileBackend(v)
		require.NoError(t, err, v)
		require.False(t, force, v)
	}
	force, err := forceFileBackend("file")
	require.NoError(t, err)
	require.True(t, force)
	force, err = forceFileBackend("File")
	require.NoError(t, err)
	require.True(t, force)
	_, err = forceFileBackend("vault")
	require.Error(t, err)
	require.False(t, strings.Contains(err.Error(), "secret value"))
}

// serve with FRAPTO_SECRETS_BACKEND=file resolves keychain: keys from
// secrets.toml and never asks the OS keychain.
func TestServeSecretsBackendFileResolvesFromSecretsFile(t *testing.T) {
	keyring.MockInitWithError(os.ErrInvalid) // any keychain call would fail loudly
	t.Setenv("FRAPTO_SECRETS_BACKEND", "file")
	d := home(t)
	cfg := strings.ReplaceAll(disabledKeyConfig, `keys = ["env:FRAPTO_TEST_DK1", "env:FRAPTO_TEST_DK2"]`, `keys = ["keychain:fk"]`)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(cfg), 0o600))
	require.NoError(t, os.WriteFile(d.SecretsFile(), []byte("[secrets]\nfk = \"gsk-file-backed-value\"\n[index]\nfk = true\n"), 0o600))

	info, _, _ := startServe(t, d)
	code, out := apiDo(t, info, "POST", "/v1/chat/completions", `{"model":"fast","messages":[{"role":"user","content":"hi"}]}`)
	require.Equal(t, 200, code, "%v", out)
}

func TestServeRejectsUnknownSecretsBackend(t *testing.T) {
	t.Setenv("FRAPTO_SECRETS_BACKEND", "vault")
	d := home(t)
	err := RunServe(context.Background(), ServeOptions{Dirs: d})
	require.Error(t, err)
	require.Contains(t, err.Error(), "FRAPTO_SECRETS_BACKEND")
}
