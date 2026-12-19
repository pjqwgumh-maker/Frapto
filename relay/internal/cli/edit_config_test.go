// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/gofrs/flock"
	"github.com/stretchr/testify/require"
)

func TestEditConfigRejectedChangeMessageAndBackup(t *testing.T) {
	d := home(t)
	before, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	out, err := run(t, "", "provider", "add", "fake", "--id", "a") // duplicate id
	require.ErrorContains(t, err, "change rejected, config left unchanged:")
	require.ErrorContains(t, err, "duplicate provider id")
	require.Contains(t, out, "comments in config.toml are not preserved")
	after, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	require.Equal(t, string(before), string(after))
}

func TestEditConfigLockedMessage(t *testing.T) {
	d := home(t)
	fl := flock.New(filepath.Join(d.Config, "config.lock"))
	ok, err := fl.TryLock()
	require.NoError(t, err)
	require.True(t, ok)
	defer func() { _ = fl.Unlock() }()
	before, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	_, err = run(t, "", "provider", "add", "fake", "--id", "zz")
	require.ErrorContains(t, err, "lock config: another process holds config.lock")
	after, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	require.Equal(t, string(before), string(after))
}

func TestEditConfigRefusesToDropUnknownKeys(t *testing.T) {
	d := home(t)
	src := "version = 1\n[server]\nfuture_setting = 1\n"
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(src), 0o600))
	_, err := run(t, "", "provider", "add", "fake", "--id", "zz")
	require.ErrorContains(t, err, "server.future_setting")
	after, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	require.Equal(t, src, string(after))
}
