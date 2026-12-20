// SPDX-License-Identifier: Apache-2.0

package secrets

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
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
	require.NotContains(t, s.String(), s.Value)
	require.Equal(t, "****", Secret{Value: "short"}.Masked())
}

func TestErrorsNeverContainValue(t *testing.T) {
	const val = "gsk-SUPERSECRETVALUE-123456"
	keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	_, err := r.Store("groq", val)
	require.NoError(t, err)
	// corrupt the file so that it still contains the value
	require.NoError(t, os.WriteFile(r.SecretsFile, []byte("[secrets\ngroq = \""+val+"\n"), 0o600))

	_, err = r.Resolve(Ref{Scheme: "keychain", Name: "groq"})
	require.Error(t, err)
	require.NotContains(t, err.Error(), val)
	_, err = r.List()
	require.Error(t, err)
	require.NotContains(t, err.Error(), val)
	_, err = r.Store("other", val)
	require.Error(t, err)
	require.NotContains(t, err.Error(), val)
	err = r.Delete("groq")
	require.Error(t, err)
	require.NotContains(t, err.Error(), val)
}

func TestStoreOtherKeychainErrorDoesNotWritePlaintext(t *testing.T) {
	keyring.MockInitWithError(errors.New("password too long"))
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	_, err := r.Store("groq", "gsk-value12345")
	require.Error(t, err)
	_, statErr := os.Stat(r.SecretsFile)
	require.True(t, os.IsNotExist(statErr))
}

func TestFallbackOnDBusError(t *testing.T) {
	keyring.MockInitWithError(errors.New("The name org.freedesktop.secrets was not provided by any .service files"))
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	_, err := r.Store("groq", "gsk-value12345")
	require.NoError(t, err)
	_, err = os.Stat(r.SecretsFile)
	require.NoError(t, err)
}

func TestEmptySecretsFile(t *testing.T) {
	keyring.MockInit()
	r := &Resolver{}
	ref, err := r.Store("groq", "gsk-value12345")
	require.NoError(t, err)
	s, err := r.Resolve(ref)
	require.NoError(t, err)
	require.Equal(t, "gsk-value12345", s.Value)
	require.NoError(t, r.Delete("groq"))

	keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)
	_, err = r.Store("groq", "gsk-value12345")
	require.Error(t, err)
}

func TestDeleteReturnsOtherKeychainErrors(t *testing.T) {
	keyring.MockInitWithError(errors.New("boom"))
	r := &Resolver{SecretsFile: filepath.Join(t.TempDir(), "secrets.toml")}
	require.Error(t, r.Delete("groq"))
	keyring.MockInitWithError(keyring.ErrNotFound)
	require.NoError(t, r.Delete("groq"))
}

func TestSecretMarshalAndSlogMasked(t *testing.T) {
	const val = "gsk-1234567890abcdef"
	s := Secret{Ref: Ref{Scheme: "env", Name: "X"}, Value: val}
	b, err := json.Marshal(s)
	require.NoError(t, err)
	require.NotContains(t, string(b), val)
	b, err = json.Marshal(map[string]Secret{"k": s})
	require.NoError(t, err)
	require.NotContains(t, string(b), val)
	tb, _ := s.MarshalText()
	require.NotContains(t, string(tb), val)

	var buf bytes.Buffer
	slog.New(slog.NewJSONHandler(&buf, nil)).Info("x", "secret", s)
	slog.New(slog.NewTextHandler(&buf, nil)).Info("x", "secret", s)
	require.NotContains(t, buf.String(), val)
	require.Contains(t, buf.String(), "gsk-…cdef")
}

func TestHasDoesNotResolveKeychainValues(t *testing.T) {
	keyring.MockInit()
	dir := t.TempDir()
	r := &Resolver{SecretsFile: filepath.Join(dir, "secrets.toml"), Env: func(k string) string {
		if k == "SET" {
			return "v"
		}
		return ""
	}}
	require.True(t, r.Has(Ref{"env", "SET"}))
	require.False(t, r.Has(Ref{"env", "UNSET"}))

	require.False(t, r.Has(Ref{"keychain", "groq"}))
	_, err := r.Store("groq", "gsk-value")
	require.NoError(t, err)
	require.True(t, r.Has(Ref{"keychain", "groq"}), "a name in the index counts")
	require.False(t, r.Has(Ref{"keychain", "other"}))

	f := filepath.Join(dir, "key.txt")
	require.False(t, r.Has(Ref{"file", f}))
	require.NoError(t, os.WriteFile(f, []byte("  \n"), 0o600))
	require.False(t, r.Has(Ref{"file", f}), "an empty file does not resolve")
	require.NoError(t, os.WriteFile(f, []byte("value\n"), 0o600))
	require.True(t, r.Has(Ref{"file", f}))
}

// Two Resolvers on one secrets.toml stand for two processes (the CLI and a
// running relay): their read-modify-writes must not lose each other's names.
func TestConcurrentWritersOnOneFileLoseNothing(t *testing.T) {
	keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)
	path := filepath.Join(t.TempDir(), "secrets.toml")
	const per = 20
	var wg sync.WaitGroup
	for w := 0; w < 4; w++ {
		w := w
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := &Resolver{SecretsFile: path}
			for i := 0; i < per; i++ {
				_, err := r.Store(fmt.Sprintf("k%d-%d", w, i), "value-"+fmt.Sprint(i))
				assert.NoError(t, err)
			}
		}()
	}
	wg.Wait()
	names, err := (&Resolver{SecretsFile: path}).List()
	require.NoError(t, err)
	require.Len(t, names, 4*per)
	if runtime.GOOS != "windows" {
		for _, p := range []string{path, path + ".lock"} {
			st, err := os.Stat(p)
			require.NoError(t, err)
			require.Equal(t, os.FileMode(0o600), st.Mode().Perm(), p)
		}
	}
}

func TestWriteFailsCleanlyWhileAnotherProcessHoldsTheLock(t *testing.T) {
	keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)
	old := lockWait
	lockWait = 100 * time.Millisecond
	defer func() { lockWait = old }()
	path := filepath.Join(t.TempDir(), "secrets.toml")
	held := make(chan struct{})
	release := make(chan struct{})
	go func() {
		_ = withFileLock(path, func() error { close(held); <-release; return nil })
	}()
	<-held
	_, err := (&Resolver{SecretsFile: path}).Store("a", "v")
	close(release)
	require.ErrorContains(t, err, "locked")
}

// A keychain that blocks (locked keychain prompt) must not block anything that
// only needs secrets.toml.
func TestBlockedKeychainStoreDoesNotBlockOtherCalls(t *testing.T) {
	path := filepath.Join(t.TempDir(), "secrets.toml")
	require.NoError(t, os.WriteFile(path, []byte("[secrets]\nfilekey = \"abc\"\n[index]\nfilekey = true\n"), 0o600))
	block := make(chan struct{})
	entered := make(chan struct{})
	oldSet, oldGet := keychainSet, keychainGet
	keychainSet = func(string, string) error { close(entered); <-block; return nil }
	keychainGet = func(string) (string, error) { return "", keyring.ErrNotFound }
	defer func() { keychainSet, keychainGet = oldSet, oldGet }()

	r := &Resolver{SecretsFile: path}
	done := make(chan struct{})
	go func() { defer close(done); _, _ = r.Store("blocked", "v") }()
	<-entered

	finished := make(chan struct{})
	go func() {
		defer close(finished)
		names, err := r.List()
		assert.NoError(t, err)
		assert.Contains(t, names, "filekey")
		assert.True(t, r.Has(Ref{Scheme: "keychain", Name: "filekey"}))
		assert.Equal(t, BackendFile, r.Backend("filekey"))
		s, err := r.Resolve(Ref{Scheme: "keychain", Name: "filekey"})
		assert.NoError(t, err)
		assert.Equal(t, "abc", s.Value)
	}()
	select {
	case <-finished:
	case <-time.After(2 * time.Second):
		t.Fatal("List/Has/Backend/Resolve were blocked by a Store stuck in the keychain")
	}
	close(block)
	<-done
}
