// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

func TestProviderAddWritesConfig(t *testing.T) {
	d := home(t)
	out, err := run(t, "", "provider", "add", "anthropic", "--id", "claude", "--key", "anth-main")
	require.NoError(t, err, out)
	require.Contains(t, out, "comments in config.toml are not preserved")
	c, err := config.Load(d.ConfigFile())
	require.NoError(t, err)
	p, ok := c.Provider("claude")
	require.True(t, ok)
	require.Equal(t, "anthropic", p.Type)
	require.Equal(t, []string{"keychain:anth-main"}, p.Keys)
	fi, err := os.Stat(d.ConfigFile())
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())

	out, err = run(t, "", "--json", "provider", "list")
	require.NoError(t, err)
	require.Contains(t, out, `"claude"`)

	// Validation failure (duplicate id) restores the file.
	before, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	bakBefore, err := os.ReadFile(d.ConfigFile() + ".bak")
	require.NoError(t, err)
	_, err = run(t, "", "provider", "add", "fake", "--id", "a")
	require.Error(t, err)
	after, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	require.Equal(t, string(before), string(after))
	// A rejected edit must not touch the backup either.
	bak, err := os.ReadFile(d.ConfigFile() + ".bak")
	require.NoError(t, err)
	require.Equal(t, string(bakBefore), string(bak))
	fi, err = os.Stat(d.ConfigFile() + ".bak")
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())

	_, err = run(t, "", "provider", "rm", "claude")
	require.NoError(t, err)
	c, err = config.Load(d.ConfigFile())
	require.NoError(t, err)
	_, ok = c.Provider("claude")
	require.False(t, ok)
}

func TestProviderRmReferencedFailsAndRestores(t *testing.T) {
	d := home(t)
	before, _ := os.ReadFile(d.ConfigFile())
	_, err := run(t, "", "provider", "rm", "a") // route "fast" uses a/m
	require.Error(t, err)
	after, _ := os.ReadFile(d.ConfigFile())
	require.Equal(t, string(before), string(after))
}

func TestRouteSetCreatesRoute(t *testing.T) {
	d := home(t)
	_, err := run(t, "", "route", "set", "smart", "b/m", "a/m")
	require.NoError(t, err)
	c, err := config.Load(d.ConfigFile())
	require.NoError(t, err)
	r, ok := c.Route("smart")
	require.True(t, ok)
	require.Equal(t, []config.Target{{Model: "b/m"}, {Model: "a/m"}}, r.Targets)

	_, err = run(t, "", "route", "set", "fast", "b/m")
	require.NoError(t, err)
	out, err := run(t, "", "route", "show", "fast")
	require.NoError(t, err)
	require.Contains(t, out, "b/m")
	require.NotContains(t, out, "a/m")

	out, err = run(t, "", "--json", "route", "list")
	require.NoError(t, err)
	var rows []map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &rows))
	require.Len(t, rows, 2)
}

func TestRouteSimulateNeedsRelay(t *testing.T) {
	d := home(t)
	_, err := run(t, "", "route", "simulate", "fast")
	require.ErrorIs(t, err, discovery.ErrNotRunning)

	startServe(t, d)
	out, err := run(t, "", "--json", "route", "simulate", "fast")
	require.NoError(t, err, out)
	require.Contains(t, out, `"a/m"`)
}

func seedDB(t *testing.T, d paths.Dirs) {
	t.Helper()
	db, err := store.Open(filepath.Join(d.Data, "relay.db"))
	require.NoError(t, err)
	ctx := context.Background()
	require.NoError(t, db.ReplaceModels(ctx, store.ProviderModels{Provider: "a", ProviderType: "fake", Models: []string{"m1", "m2"}, SyncedAt: time.Now().UTC()}))
	require.NoError(t, db.ReplaceModels(ctx, store.ProviderModels{Provider: "b", ProviderType: "fake", Models: []string{"x"}, SyncedAt: time.Now().UTC()}))
	rec := store.NewRecorder(db, nil)
	now := time.Now().UTC()
	rec.Record(store.RequestRecord{ID: "r1", ReceivedAt: now.Add(-time.Minute), Route: "fast", Target: "b/m", Status: 200, PromptTokens: 10, CompletionTokens: 5})
	rec.Record(store.RequestRecord{ID: "r2", ReceivedAt: now, Route: "fast", Target: "a/m", Status: 502, Class: "server_error"})
	require.NoError(t, rec.Close())
	require.NoError(t, db.Close())
}

func TestModelsList(t *testing.T) {
	d := home(t)
	seedDB(t, d)
	out, err := run(t, "", "--json", "models", "list", "--provider", "a")
	require.NoError(t, err, out)
	var rows []map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &rows))
	require.Len(t, rows, 2)
	require.Equal(t, "m1", rows[0]["model"])

	out, err = run(t, "", "models", "list", "--capability", "vision")
	require.NoError(t, err)
	require.NotContains(t, out, "m1")

	_, err = run(t, "", "models", "list", "--capability", "bogus")
	require.Error(t, err)
}

func TestLogsJSON(t *testing.T) {
	d := home(t)
	seedDB(t, d)
	out, err := run(t, "", "--json", "logs", "--status", "error")
	require.NoError(t, err, out)
	var rows []map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &rows))
	require.Len(t, rows, 1)
	require.Equal(t, "r2", rows[0]["id"])

	out, err = run(t, "", "--json", "logs", "--limit", "1")
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal([]byte(out), &rows))
	require.Len(t, rows, 1)

	// Via the running relay's admin API.
	startServe(t, d)
	out, err = run(t, "", "--json", "logs", "--route", "fast")
	require.NoError(t, err, out)
	require.NoError(t, json.Unmarshal([]byte(out), &rows))
	require.Len(t, rows, 2)
}

func TestUsageJSON(t *testing.T) {
	d := home(t)
	seedDB(t, d)
	out, err := run(t, "", "--json", "usage", "--since", "7d")
	require.NoError(t, err, out)
	var rows []map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &rows))
	require.Len(t, rows, 1)
	require.EqualValues(t, 10, rows[0]["prompt_tokens"])

	_, err = run(t, "", "usage", "--since", "nope")
	require.Error(t, err)
}

func TestStartStop(t *testing.T) {
	d := home(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	oldSpawn, oldStop := spawnServe, stopProcess
	t.Cleanup(func() { spawnServe, stopProcess = oldSpawn, oldStop; cancel() })
	spawnServe = func(_ paths.Dirs) error {
		go func() { done <- RunServe(ctx, ServeOptions{Dirs: d}) }()
		return nil
	}
	stopProcess = func(pid int) error {
		require.Equal(t, os.Getpid(), pid)
		cancel()
		return nil
	}
	out, err := run(t, "", "start")
	require.NoError(t, err, out)
	require.Contains(t, out, "started")
	require.FileExists(t, d.DiscoveryFile())

	out, err = run(t, "", "start")
	require.NoError(t, err)
	require.Contains(t, out, "already running")

	out, err = run(t, "", "stop")
	require.NoError(t, err, out)
	require.NoError(t, <-done)
	require.NoFileExists(t, d.DiscoveryFile())

	_, err = run(t, "", "stop")
	require.ErrorIs(t, err, discovery.ErrNotRunning)
}

func TestServiceInstallDryRunLinux(t *testing.T) {
	home(t)
	t.Setenv("HOME", t.TempDir())
	old := serviceGOOS
	t.Cleanup(func() { serviceGOOS = old })
	serviceGOOS = "linux"
	out, err := run(t, "", "service", "install", "--dry-run")
	require.NoError(t, err, out)
	exe, _ := os.Executable()
	require.Contains(t, out, "frapto-relay.service")
	require.Contains(t, out, exe)
	require.Contains(t, out, `" serve`)
	require.NoFileExists(t, filepath.Join(os.Getenv("HOME"), ".config", "systemd", "user", "frapto-relay.service"))
	require.Contains(t, out, `Environment="FRAPTO_HOME=`+os.Getenv("FRAPTO_HOME")+`"`)

	t.Setenv("FRAPTO_HOME", `/tmp/a b/100%$x"q`)
	out, err = run(t, "", "service", "install", "--dry-run")
	require.NoError(t, err)
	require.Contains(t, out, `Environment="FRAPTO_HOME=/tmp/a b/100%%$x\"q"`)

	t.Setenv("FRAPTO_HOME", "/tmp/a\nb")
	_, err = run(t, "", "service", "install", "--dry-run")
	require.ErrorContains(t, err, "newline")

	t.Setenv("FRAPTO_HOME", "")
	out, err = run(t, "", "service", "install", "--dry-run")
	require.NoError(t, err)
	require.NotContains(t, out, "Environment=")
}

func TestServiceInstallDryRunDarwin(t *testing.T) {
	home(t)
	t.Setenv("HOME", t.TempDir())
	old := serviceGOOS
	t.Cleanup(func() { serviceGOOS = old })
	serviceGOOS = "darwin"
	out, err := run(t, "", "service", "install", "--dry-run")
	require.NoError(t, err, out)
	exe, _ := os.Executable()
	require.Contains(t, out, "dev.frapto.relay.plist")
	require.Contains(t, out, "<string>serve</string>")
	require.Contains(t, out, exe)
	require.Contains(t, out, "<key>FRAPTO_HOME</key>")

	t.Setenv("FRAPTO_HOME", "/tmp/a&b<c>")
	out, err = run(t, "", "service", "install", "--dry-run")
	require.NoError(t, err)
	require.Contains(t, out, "<string>/tmp/a&amp;b&lt;c&gt;</string>")

	serviceGOOS = "windows"
	out, err = run(t, "", "service", "install")
	require.True(t, IsSilent(err))
	require.Contains(t, out, "start")
}

func TestDoctorReportsFailures(t *testing.T) {
	keyring.MockInit()
	d := home(t)
	out, err := run(t, "", "doctor")
	require.NoError(t, err, out)
	require.Contains(t, out, "✔")
	require.NotContains(t, out, "✖")

	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte("version = 1\n[[routes]]\nname = 1\n"), 0o600))
	out, err = run(t, "", "doctor")
	require.True(t, IsSilent(err), out)
	require.Contains(t, out, "✖")

	out, err = run(t, "", "--json", "doctor")
	require.True(t, IsSilent(err))
	require.Contains(t, out, `"status": "fail"`)
}

func TestTokenRotate(t *testing.T) {
	d := home(t)
	_, err := run(t, "", "token", "rotate")
	require.Error(t, err)

	ctx, cancel := context.WithCancel(context.Background())
	reload := make(chan struct{})
	ready := make(chan discovery.Info, 1)
	done := make(chan error, 1)
	go func() { done <- RunServe(ctx, ServeOptions{Dirs: d, Ready: ready, Reload: reload}) }()
	info := <-ready
	t.Cleanup(func() { cancel(); <-done })
	old := signalReload
	t.Cleanup(func() { signalReload = old })
	signalReload = func(pid int) error {
		require.Equal(t, os.Getpid(), pid)
		reload <- struct{}{}
		return nil
	}
	out, err := run(t, "", "token", "rotate")
	require.NoError(t, err, out)
	require.NotContains(t, out, "frl_")
	got, err := discovery.Read(d.DiscoveryFile())
	require.NoError(t, err)
	require.NotEqual(t, info.Token, got.Token)
	require.True(t, strings.HasPrefix(got.Token, "frl_"))

	status := func(tok string) int {
		req, _ := http.NewRequest(http.MethodGet, info.BaseURL+"/v1/models", nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	require.Eventually(t, func() bool { return status(got.Token) == 200 }, 2*time.Second, 20*time.Millisecond)
	require.Equal(t, 401, status(info.Token))
}

// startWithReload runs RunServe with a Reload channel and returns it.
func startWithReload(t *testing.T, d paths.Dirs) (discovery.Info, chan struct{}) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	reload := make(chan struct{})
	ready := make(chan discovery.Info, 1)
	done := make(chan error, 1)
	go func() { done <- RunServe(ctx, ServeOptions{Dirs: d, Ready: ready, Reload: reload}) }()
	info := <-ready
	t.Cleanup(func() { cancel(); <-done })
	return info, reload
}

func TestTokenRotateRollsBackWhenSignalFails(t *testing.T) {
	d := home(t)
	startWithReload(t, d)
	before, err := os.ReadFile(d.DiscoveryFile())
	require.NoError(t, err)
	old := signalReload
	t.Cleanup(func() { signalReload = old })
	signalReload = func(int) error { return errors.New("boom") }
	_, err = run(t, "", "token", "rotate")
	require.ErrorContains(t, err, "restored")
	after, err := os.ReadFile(d.DiscoveryFile())
	require.NoError(t, err)
	require.Equal(t, string(before), string(after))
}

func TestTokenRotateRollsBackWhenNotAccepted(t *testing.T) {
	d := home(t)
	startWithReload(t, d)
	before, _ := os.ReadFile(d.DiscoveryFile())
	old := signalReload
	t.Cleanup(func() { signalReload = old })
	calls := 0
	signalReload = func(int) error { calls++; return nil } // relay never reloads
	_, err := run(t, "", "token", "rotate")
	require.ErrorContains(t, err, "did not accept")
	require.ErrorContains(t, err, "restart")
	require.Equal(t, 2, calls)
	after, _ := os.ReadFile(d.DiscoveryFile())
	require.Equal(t, string(before), string(after))
}

func TestTokenRotateRefusesOnWindows(t *testing.T) {
	d := home(t)
	startWithReload(t, d)
	before, _ := os.ReadFile(d.DiscoveryFile())
	oldOS, oldSig := rotateGOOS, signalReload
	t.Cleanup(func() { rotateGOOS, signalReload = oldOS, oldSig })
	rotateGOOS = "windows"
	signalReload = func(int) error { t.Fatal("must not signal"); return nil }
	_, err := run(t, "", "token", "rotate")
	require.ErrorContains(t, err, "stop")
	after, _ := os.ReadFile(d.DiscoveryFile())
	require.Equal(t, string(before), string(after))
}
