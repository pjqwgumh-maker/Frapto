// SPDX-License-Identifier: Apache-2.0

package config

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

const baseConfig = `version = 1

[[providers]]
id = "mock"
type = "fake"
[providers.fake]
script = ["ok"]
models = ["m1"]

[[routes]]
name = "old"
category = "chat"
targets = [{ model = "mock/m1" }]
`

const newRouteConfig = baseConfig + `
[[routes]]
name = "new"
category = "chat"
targets = [{ model = "mock/m1" }]
`

type reloadRecorder struct {
	mu   sync.Mutex
	errs []error
}

func (r *reloadRecorder) record(_ *Config, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.errs = append(r.errs, err)
}

func (r *reloadRecorder) snapshot() []error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]error(nil), r.errs...)
}

func startWatch(t *testing.T, initial string) (path string, s *Store, rec *reloadRecorder) {
	t.Helper()
	dir := t.TempDir()
	path = filepath.Join(dir, "config.toml")
	require.NoError(t, os.WriteFile(path, []byte(initial), 0o600))
	c, err := Load(path)
	require.NoError(t, err)
	s = NewStore(c)
	rec = &reloadRecorder{}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	ready := make(chan struct{})
	go func() {
		done <- watch(ctx, path, s, slog.New(slog.DiscardHandler), rec.record, func() { close(ready) })
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			require.NoError(t, err)
		case <-time.After(2 * time.Second):
			t.Error("Watch did not return after ctx cancel")
		}
	})
	select {
	case <-ready: // the watcher is registered before the first write
	case <-time.After(2 * time.Second):
		t.Fatal("watcher did not become ready")
	}
	return path, s, rec
}

func TestWatcherReloadsValidChange(t *testing.T) {
	path, s, rec := startWatch(t, baseConfig)
	require.NoError(t, os.WriteFile(path, []byte(newRouteConfig), 0o600))

	require.Eventually(t, func() bool {
		_, ok := s.Current().Route("new")
		return ok
	}, 2*time.Second, 20*time.Millisecond)
	require.Eventually(t, func() bool {
		for _, err := range rec.snapshot() {
			if err == nil {
				return true
			}
		}
		return false
	}, 2*time.Second, 20*time.Millisecond)
}

func TestWatcherKeepsOldConfigOnInvalidFile(t *testing.T) {
	path, s, rec := startWatch(t, baseConfig)
	before := s.Current()
	require.NoError(t, os.WriteFile(path, []byte("version = "), 0o600))

	require.Eventually(t, func() bool {
		for _, err := range rec.snapshot() {
			if err != nil {
				return true
			}
		}
		return false
	}, 2*time.Second, 20*time.Millisecond)
	require.Same(t, before, s.Current())
}

func TestWatcherHandlesRenameSave(t *testing.T) {
	path, s, _ := startWatch(t, baseConfig)
	tmp := filepath.Join(filepath.Dir(path), ".config.toml.tmp")
	require.NoError(t, os.WriteFile(tmp, []byte(newRouteConfig), 0o600))
	require.NoError(t, os.Rename(tmp, path))

	require.Eventually(t, func() bool {
		_, ok := s.Current().Route("new")
		return ok
	}, 2*time.Second, 20*time.Millisecond)
}
