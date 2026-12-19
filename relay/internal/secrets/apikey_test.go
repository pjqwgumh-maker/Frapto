// SPDX-License-Identifier: Apache-2.0

package secrets

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"
)

func TestAPIMaskShowsLast4Only(t *testing.T) {
	v := "gsk-1234567890abcdef"
	got := Secret{Value: v}.APIMask()
	require.Equal(t, "…cdef", got)
	require.NotContains(t, got, "gsk-", "no prefix is revealed")
	require.Equal(t, "…2345", Secret{Value: "abcdefgh12345"}.APIMask())
	require.Equal(t, "…bcde", Secret{Value: "123456789abcde"}.APIMask())
	require.Equal(t, "…ぁぃぅぇ", Secret{Value: "あいうえおかきくけこさしぁぃぅぇ"}.APIMask(), "last 4 runes, not bytes")
}

func TestAPIMaskShortValueHidden(t *testing.T) {
	for _, v := range []string{"", "a", "12345678", "123456789", "12345678901"} {
		got := Secret{Value: v}.APIMask()
		require.Equal(t, "****", got, "value of %d chars", len(v))
	}
	// The boundary: exactly 12 characters is the shortest that shows anything.
	require.Equal(t, "…9012", Secret{Value: "123456789012"}.APIMask())
	// 9 characters: the legacy Masked() would show 8 of them; APIMask nothing.
	require.NotContains(t, Secret{Value: "abcdefghi"}.APIMask(), "abcd")
}

func TestBackendReportsKeychainThenFile(t *testing.T) {
	keyring.MockInit()
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	_, err := r.Store("viakc", "gsk-keychain-value-1234")
	require.NoError(t, err)
	require.Equal(t, BackendKeychain, r.Backend("viakc"))
	require.Equal(t, BackendNone, r.Backend("missing"))

	keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)
	_, err = r.Store("viafile", "gsk-file-value-123456")
	require.NoError(t, err)
	require.Equal(t, BackendFile, r.Backend("viafile"))
	require.Equal(t, BackendNone, r.Backend("missing"))
	require.Equal(t, "file", string(r.Backend("viafile")))
}

func TestBackendNeverLogsOrReturnsValues(t *testing.T) {
	keyring.MockInit()
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(old) })
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	const value = "gsk-must-not-appear-0001"
	_, err := r.Store("k", value)
	require.NoError(t, err)
	b := r.Backend("k")
	require.NotContains(t, string(b), value)
	require.NotContains(t, buf.String(), value)
	require.Contains(t, []Backend{BackendKeychain, BackendFile, BackendNone}, b)
}

// count swaps the keychain accessors for counters and restores them.
func countKeychain(t *testing.T) *atomic.Int32 {
	t.Helper()
	var n atomic.Int32
	set, get, del := keychainSet, keychainGet, keychainDelete
	keychainSet = func(string, string) error { n.Add(1); return errors.New("keychain must not be called") }
	keychainGet = func(string) (string, error) { n.Add(1); return "", errors.New("keychain must not be called") }
	keychainDelete = func(string) error { n.Add(1); return errors.New("keychain must not be called") }
	t.Cleanup(func() { keychainSet, keychainGet, keychainDelete = set, get, del })
	return &n
}

func TestForceFileNeverTouchesKeychain(t *testing.T) {
	keyring.MockInit()
	n := countKeychain(t)
	dir := filepath.Join(t.TempDir(), "nested", "config")
	r := &Resolver{ForceFile: true, SecretsFile: filepath.Join(dir, "secrets.toml")}

	ref, err := r.Store("groq", "gsk-force-file-value1")
	require.NoError(t, err)
	require.Equal(t, "keychain:groq", ref.String(), "the reference form is unchanged")
	s, err := r.Resolve(ref)
	require.NoError(t, err)
	require.Equal(t, "gsk-force-file-value1", s.Value)
	require.Equal(t, BackendFile, r.Backend("groq"))
	require.Equal(t, BackendNone, r.Backend("other"))
	require.True(t, r.Has(ref))
	names, err := r.List()
	require.NoError(t, err)
	require.Equal(t, []string{"groq"}, names)
	require.NoError(t, r.Delete("groq"))
	_, err = r.Resolve(ref)
	require.Error(t, err)
	require.Equal(t, BackendNone, r.Backend("groq"))

	require.Zero(t, n.Load(), "ForceFile must make zero keychain calls")
}

func TestForceFileModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes")
	}
	dir := filepath.Join(t.TempDir(), "fresh")
	r := &Resolver{ForceFile: true, SecretsFile: filepath.Join(dir, "secrets.toml")}
	_, err := r.Store("k", "gsk-mode-check-value")
	require.NoError(t, err)
	fi, err := os.Stat(r.SecretsFile)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())
	di, err := os.Stat(dir)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o700), di.Mode().Perm())
}

func TestForceFileWithoutSecretsFileFails(t *testing.T) {
	r := &Resolver{ForceFile: true}
	_, err := r.Store("k", "gsk-no-file-value-12")
	require.Error(t, err)
	require.False(t, strings.Contains(err.Error(), "gsk-no-file"))
}
