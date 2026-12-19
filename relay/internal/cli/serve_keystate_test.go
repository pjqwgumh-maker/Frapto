// SPDX-License-Identifier: Apache-2.0
package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
	require.NotContains(t, err.Error(), "vault", "the rejected value is not echoed")
}

// serve with FRAPTO_SECRETS_BACKEND=file resolves keychain: keys from
// secrets.toml and never asks the OS keychain.
func TestServeSecretsBackendFileResolvesFromSecretsFile(t *testing.T) {
	keyring.MockInitWithError(os.ErrInvalid) // any keychain call would fail loudly
	t.Cleanup(keyring.MockInit)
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

// With the file backend on, serve says so once at start: secrets are
// plaintext (0600) and keys added by `key add` (keychain) are not visible.
func TestServeWarnsWhenFileBackendActive(t *testing.T) {
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	t.Setenv("FRAPTO_SECRETS_BACKEND", "file")
	d := home(t)
	info, cancel, done := startServe(t, d)
	_ = info
	cancel()
	require.NoError(t, <-done)
	done <- nil
	require.Equal(t, 1, strings.Count(buf.String(), "FRAPTO_SECRETS_BACKEND=file"), buf.String())
	require.Contains(t, buf.String(), "level=WARN")
}

func TestServeDoesNotWarnWithDefaultBackend(t *testing.T) {
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	d := home(t)
	_, cancel, done := startServe(t, d)
	cancel()
	require.NoError(t, <-done)
	done <- nil
	require.NotContains(t, buf.String(), "FRAPTO_SECRETS_BACKEND")
}

// The key endpoints run on the serve wiring: a key stored through the API with
// the file backend lands in secrets.toml; disabling is kept in the database,
// the provider-wide test skips the key, and a restart keeps it disabled.
func TestServeKeyAPIEndToEnd(t *testing.T) {
	t.Setenv("FRAPTO_SECRETS_BACKEND", "file")
	t.Setenv("FRAPTO_TEST_DK1", "dk1-value-0123456789")
	t.Setenv("FRAPTO_TEST_DK2", "dk2-value-0123456789")
	d := home(t)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(disabledKeyConfig), 0o600))

	info, cancel, done := startServe(t, d)
	req, err := http.NewRequest("POST", info.BaseURL+"/admin/v1/keys", strings.NewReader(`{"name":"fk","value":"gsk-file-backed-value"}`))
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+info.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	var out map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&out))
	_ = resp.Body.Close()
	require.Equal(t, 201, resp.StatusCode, "%v", out)
	require.Equal(t, "file", out["backend"])
	require.Equal(t, "…alue", out["masked"])

	id := "key_" + hashHex16("env:FRAPTO_TEST_DK1")
	code, out := apiDo(t, info, "POST", "/admin/v1/keys/"+id+":disable", "")
	require.Equal(t, 200, code, "%v", out)
	require.Equal(t, true, out["disabled"])

	code, out = apiDo(t, info, "POST", "/admin/v1/providers/a:test", "")
	require.Equal(t, 200, code, "%v", out)
	keys := out["keys"].([]any)
	require.Equal(t, true, keys[0].(map[string]any)["disabled"])
	require.Equal(t, "skipped", keys[0].(map[string]any)["class"])
	require.Nil(t, keys[1].(map[string]any)["disabled"])

	cancel()
	select {
	case err := <-done:
		require.NoError(t, err)
		done <- err
	case <-time.After(15 * time.Second):
		t.Fatal("serve did not shut down")
	}
	info, _, _ = startServe(t, d)
	code, out = apiDo(t, info, "GET", "/admin/v1/keys", "")
	require.Equal(t, 200, code, "%v", out)
	for _, k := range out["keys"].([]any) {
		kj := k.(map[string]any)
		require.Equal(t, kj["ref"] == "env:FRAPTO_TEST_DK1", kj["disabled"], kj["ref"])
	}
}

func hashHex16(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])[:16]
}
