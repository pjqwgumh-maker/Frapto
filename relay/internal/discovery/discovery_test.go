// SPDX-License-Identifier: Apache-2.0

package discovery

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func healthServer(t *testing.T, code int) *httptest.Server {
	t.Helper()
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/admin/v1/health" {
			http.NotFound(w, r)
			return
		}
		w.WriteHeader(code)
		_, _ = w.Write([]byte(`{"status":"ok","version":"test"}`))
	}))
	t.Cleanup(s.Close)
	return s
}

func TestTokenFormat(t *testing.T) {
	re := regexp.MustCompile(`^frl_[0-9A-Za-z]{43}$`)
	a, err := NewToken()
	require.NoError(t, err)
	b, err := NewToken()
	require.NoError(t, err)
	require.Regexp(t, re, a)
	require.Regexp(t, re, b)
	require.NotEqual(t, a, b)
}

func TestWriteIsAtomicAnd0600(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sub", "relay.json")
	in := Info{Version: 1, PID: 42, BaseURL: "http://127.0.0.1:4141", Token: "frl_x", RelayVersion: "v", Mode: "serve", StartedAt: time.Now().UTC().Truncate(time.Second)}
	require.NoError(t, Write(path, in))
	st, err := os.Stat(path)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), st.Mode().Perm())
	dst, err := os.Stat(filepath.Dir(path))
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o700), dst.Mode().Perm())
	out, err := Read(path)
	require.NoError(t, err)
	require.Equal(t, in, out)
	entries, err := os.ReadDir(filepath.Dir(path))
	require.NoError(t, err)
	require.Len(t, entries, 1, "no temp files left behind")
}

func TestDiscoverStalePid(t *testing.T) {
	s := healthServer(t, 200)
	path := filepath.Join(t.TempDir(), "relay.json")
	require.NoError(t, Write(path, Info{Version: 1, PID: 999999, BaseURL: s.URL, Token: "frl_x"}))
	_, err := Discover(context.Background(), path, nil)
	require.ErrorIs(t, err, ErrNotRunning)
}

func TestDiscoverMissingFile(t *testing.T) {
	_, err := Discover(context.Background(), filepath.Join(t.TempDir(), "none.json"), nil)
	require.ErrorIs(t, err, ErrNotRunning)
}

func TestDiscoverHealthy(t *testing.T) {
	s := healthServer(t, 200)
	path := filepath.Join(t.TempDir(), "relay.json")
	require.NoError(t, Write(path, Info{Version: 1, PID: os.Getpid(), BaseURL: s.URL, Token: "frl_x"}))
	got, err := Discover(context.Background(), path, nil)
	require.NoError(t, err)
	require.Equal(t, s.URL, got.BaseURL)
}

func TestDiscoverUnhealthy(t *testing.T) {
	s := healthServer(t, 500)
	path := filepath.Join(t.TempDir(), "relay.json")
	require.NoError(t, Write(path, Info{Version: 1, PID: os.Getpid(), BaseURL: s.URL}))
	_, err := Discover(context.Background(), path, nil)
	require.ErrorIs(t, err, ErrNotRunning)
}

func TestDiscoverEnvOverride(t *testing.T) {
	s := healthServer(t, 200)
	t.Setenv("FRAPTO_RELAY_URL", s.URL)
	t.Setenv("FRAPTO_RELAY_TOKEN", "frl_env")
	got, err := Discover(context.Background(), filepath.Join(t.TempDir(), "absent.json"), nil)
	require.NoError(t, err)
	require.Equal(t, s.URL, got.BaseURL)
	require.Equal(t, "frl_env", got.Token)
}

func TestLockExclusive(t *testing.T) {
	path := filepath.Join(t.TempDir(), "d", "relay.lock")
	l1, err := AcquireLock(path)
	require.NoError(t, err)
	_, err = AcquireLock(path)
	require.ErrorIs(t, err, ErrAlreadyRunning)
	require.NoError(t, l1.Release())
	l2, err := AcquireLock(path)
	require.NoError(t, err)
	require.NoError(t, l2.Release())
}

func TestListenFallsBackToNextPort(t *testing.T) {
	// find a free base port, occupy it, then expect the next one
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	base := probe.Addr().(*net.TCPAddr).Port
	t.Cleanup(func() { _ = probe.Close() })
	ln, err := listenRange("127.0.0.1", base, base+9)
	if err != nil {
		t.Skipf("port range unavailable: %v", err)
	}
	defer func() { _ = ln.Close() }()
	port := ln.Addr().(*net.TCPAddr).Port
	require.Greater(t, port, base)
	require.LessOrEqual(t, port, base+9)
}

func TestListenExplicitPortNoFallback(t *testing.T) {
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer func() { _ = probe.Close() }()
	_, err = Listen(probe.Addr().String())
	require.Error(t, err)
}

func TestDiscoverCorruptFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.json")
	require.NoError(t, os.WriteFile(path, []byte("{not json"), 0o600))
	_, err := Discover(context.Background(), path, nil)
	require.ErrorIs(t, err, ErrNotRunning)
}
