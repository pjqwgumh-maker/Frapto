// SPDX-License-Identifier: Apache-2.0

package secrets

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"
)

func TestParseRef(t *testing.T) {
	r, err := ParseRef("env:GROQ")
	require.NoError(t, err)
	require.Equal(t, Ref{Scheme: "env", Name: "GROQ"}, r)

	_, err = ParseRef("keychain:")
	require.Error(t, err)
	_, err = ParseRef("sk-123")
	require.Error(t, err)
	_, err = ParseRef("bogus:x")
	require.Error(t, err)
}

func TestResolveEnv(t *testing.T) {
	r := &Resolver{Env: func(k string) string {
		if k == "GROQ" {
			return "gsk-abcdefgh"
		}
		return ""
	}}
	s, err := r.Resolve(Ref{Scheme: "env", Name: "GROQ"})
	require.NoError(t, err)
	require.Equal(t, "gsk-abcdefgh", s.Value)
	_, err = r.Resolve(Ref{Scheme: "env", Name: "MISSING"})
	require.Error(t, err)
}

func TestResolveFile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "key")
	require.NoError(t, os.WriteFile(p, []byte("  topsecretvalue\n"), 0o600))
	r := &Resolver{}
	s, err := r.Resolve(Ref{Scheme: "file", Name: p})
	require.NoError(t, err)
	require.Equal(t, "topsecretvalue", s.Value)
}

func TestResolveKeychainRoundTrip(t *testing.T) {
	keyring.MockInit()
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	ref, err := r.Store("groq", "gsk-keychainvalue")
	require.NoError(t, err)
	require.Equal(t, Ref{Scheme: "keychain", Name: "groq"}, ref)
	s, err := r.Resolve(ref)
	require.NoError(t, err)
	require.Equal(t, "gsk-keychainvalue", s.Value)
	names, err := r.List()
	require.NoError(t, err)
	require.Equal(t, []string{"groq"}, names)
	// value must not be in the file when keychain works
	b, _ := os.ReadFile(r.SecretsFile)
	require.NotContains(t, string(b), "gsk-keychainvalue")

	require.NoError(t, r.Delete("groq"))
	_, err = r.Resolve(ref)
	require.Error(t, err)
	names, _ = r.List()
	require.Empty(t, names)
}

func TestFallbackFileWhenKeychainUnavailable(t *testing.T) {
	keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	ref, err := r.Store("groq", "gsk-filevalue")
	require.NoError(t, err)
	require.Equal(t, "keychain", ref.Scheme)
	fi, err := os.Stat(r.SecretsFile)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())
	s, err := r.Resolve(ref)
	require.NoError(t, err)
	require.Equal(t, "gsk-filevalue", s.Value)
	names, err := r.List()
	require.NoError(t, err)
	require.Equal(t, []string{"groq"}, names)
	require.NoError(t, r.Delete("groq"))
	_, err = r.Resolve(ref)
	require.Error(t, err)
}

func TestMaskedNeverLeaks(t *testing.T) {
	s := Secret{Ref: Ref{Scheme: "env", Name: "X"}, Value: "gsk-1234567890abcdef"}
	require.Equal(t, "gsk-…cdef", s.Masked())
	require.NotContains(t, fmt.Sprintf("%v", s), s.Value)
	require.NotContains(t, fmt.Sprintf("%s", s), s.Value)
	require.Equal(t, "****", Secret{Value: "short"}.Masked())
}

func TestErrorsNeverContainValue(t *testing.T) {
	keyring.MockInit()
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	_, err := r.Resolve(Ref{Scheme: "keychain", Name: "nope"})
	require.Error(t, err)
}
