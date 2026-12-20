// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bytes"
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

func TestMain(m *testing.M) {
	slog.SetDefault(slog.New(slog.DiscardHandler))
	os.Exit(m.Run())
}

const fakeConfig = `version = 1

[server]
listen = "127.0.0.1:0"

[[providers]]
id = "a"
type = "fake"
[providers.fake]
script = ["500"]

[[providers]]
id = "b"
type = "fake"

[[routes]]
name = "fast"
targets = [{ model = "a/m" }, { model = "b/m" }]

[defaults]
chat = "fast"
`

// home sets FRAPTO_HOME to a temp dir, writes the fake config and returns the dirs.
func home(t *testing.T) paths.Dirs {
	t.Helper()
	t.Setenv("FRAPTO_HOME", t.TempDir())
	t.Setenv("FRAPTO_RELAY_URL", "")
	t.Setenv("FRAPTO_RELAY_TOKEN", "")
	d, err := paths.Resolve()
	require.NoError(t, err)
	require.NoError(t, d.Ensure())
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(fakeConfig), 0o600))
	return d
}

func run(t *testing.T, stdin string, args ...string) (string, error) {
	t.Helper()
	var out bytes.Buffer
	cmd := NewRootCmd()
	cmd.SetOut(&out)
	cmd.SetErr(&out)
	cmd.SetIn(strings.NewReader(stdin))
	cmd.SetArgs(args)
	err := cmd.Execute()
	return out.String(), err
}

// startServe runs RunServe until the test ends and returns its discovery info.
func startServe(t *testing.T, d paths.Dirs) (discovery.Info, context.CancelFunc, chan error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan discovery.Info, 1)
	done := make(chan error, 1)
	go func() { done <- RunServe(ctx, ServeOptions{Dirs: d, Ready: ready}) }()
	select {
	case info := <-ready:
		t.Cleanup(func() { cancel(); <-done })
		return info, cancel, done
	case err := <-done:
		cancel()
		t.Fatalf("serve exited early: %v", err)
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("serve did not become ready")
	}
	return discovery.Info{}, nil, nil
}

func TestServeWritesDiscoveryAndShutsDownClean(t *testing.T) {
	d := home(t)
	info, cancel, done := startServe(t, d)
	require.FileExists(t, d.DiscoveryFile())
	got, err := discovery.Read(d.DiscoveryFile())
	require.NoError(t, err)
	require.Equal(t, "daemon", got.Mode)
	require.Equal(t, info.BaseURL, got.BaseURL)
	require.True(t, strings.HasPrefix(got.Token, "frl_"))

	cancel()
	select {
	case err := <-done:
		require.NoError(t, err)
		done <- err // let the cleanup receive too
	case <-time.After(15 * time.Second):
		t.Fatal("serve did not shut down")
	}
	require.NoFileExists(t, d.DiscoveryFile())
	l, err := discovery.AcquireLock(d.LockFile())
	require.NoError(t, err)
	require.NoError(t, l.Release())
}

func TestServeCreatesMinimalConfig(t *testing.T) {
	d := home(t)
	require.NoError(t, os.Remove(d.ConfigFile()))
	_, cancel, _ := startServe(t, d)
	defer cancel()
	b, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	require.Equal(t, "version = 1\n", string(b))
	fi, err := os.Stat(d.ConfigFile())
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())
}

func TestServeOverwritesStaleDiscovery(t *testing.T) {
	d := home(t)
	require.NoError(t, discovery.Write(d.DiscoveryFile(), discovery.Info{Version: 1, PID: 999999, BaseURL: "http://127.0.0.1:1", Token: "frl_old"}))
	info, _, _ := startServe(t, d)
	got, err := discovery.Read(d.DiscoveryFile())
	require.NoError(t, err)
	require.Equal(t, os.Getpid(), got.PID)
	require.Equal(t, info.Token, got.Token)
	require.NotEqual(t, "frl_old", got.Token)
}

func TestServeRefusesSecondInstance(t *testing.T) {
	d := home(t)
	startServe(t, d)
	err := RunServe(context.Background(), ServeOptions{Dirs: d})
	require.ErrorIs(t, err, discovery.ErrAlreadyRunning)
}

func TestStatusCommand(t *testing.T) {
	d := home(t)
	out, err := run(t, "", "status")
	require.Error(t, err)
	require.Contains(t, out, "not running")

	info, _, _ := startServe(t, d)
	out, err = run(t, "", "status")
	require.NoError(t, err)
	require.Contains(t, out, "running  "+info.BaseURL)
	require.NotContains(t, out, info.Token)
}

func TestChatCommandShowsVia(t *testing.T) {
	d := home(t)
	startServe(t, d)
	out, err := run(t, "", "chat", "--model", "fast", "hello")
	require.NoError(t, err, out)
	require.Contains(t, out, "via b/m (attempts: 2)")

	out, err = run(t, "", "chat", "--model", "fast", "--no-stream", "hello")
	require.NoError(t, err, out)
	require.Contains(t, out, "via b/m (attempts: 2)")
}

func TestKeyAddFromStdin(t *testing.T) {
	keyring.MockInit()
	home(t)
	out, err := run(t, "sk-test-123456\n", "key", "add", "groq-main")
	require.NoError(t, err)
	require.Equal(t, "保存しました: keychain:groq-main\n", out)

	out, err = run(t, "", "key", "list")
	require.NoError(t, err)
	require.Contains(t, out, "groq-main")
	require.Contains(t, out, "…3456", "the same last-4 mask as the Admin API")
	require.NotContains(t, out, "sk-t")
	require.NotContains(t, out, "sk-test-123456")

	_, err = run(t, "", "key", "rm", "groq-main")
	require.NoError(t, err)
	out, err = run(t, "", "key", "list")
	require.NoError(t, err)
	require.NotContains(t, out, "groq-main")
}

func TestConfigValidateReportsErrors(t *testing.T) {
	home(t)
	bad := filepath.Join(t.TempDir(), "bad.toml")
	require.NoError(t, os.WriteFile(bad, []byte(`version = 1
[[providers]]
id = "x"
type = "openai-compat"
base_url = "https://example.com/v1"
keys = ["sk-plaintext-secret"]
`), 0o600))
	out, err := run(t, "", "config", "validate", bad)
	require.Error(t, err)
	require.Contains(t, out, "must be keychain:")
	require.NotContains(t, out, "Error:")
	require.NotContains(t, out, "sk-plaintext-secret")

	out, err = run(t, "", "config", "validate")
	require.NoError(t, err, out)
}

func TestConfigPath(t *testing.T) {
	d := home(t)
	out, err := run(t, "", "config", "path")
	require.NoError(t, err)
	require.Equal(t, d.ConfigFile()+"\n", out)
}
