// SPDX-License-Identifier: Apache-2.0

package config

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gofrs/flock"
	"github.com/stretchr/testify/require"
)

const plaintextKey = "sk-PLAINTEXT-DO-NOT-LEAK"

const commentedConfig = `# my hand-written config
version = 1

# the only provider
[[providers]]
id = "mock"
type = "fake"
[providers.fake]
script = ["ok"]
models = ["m1"]

[[routes]]
name = "old" # keep me
category = "chat"
targets = [{ model = "mock/m1" }]
`

func writeConfig(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.toml")
	require.NoError(t, os.WriteFile(path, []byte(content), 0o600))
	return path
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	return string(b)
}

func addFake(id string) func(*Config) error {
	return func(c *Config) error {
		c.Providers = append(c.Providers, Provider{ID: id, Type: "fake"})
		return nil
	}
}

func TestETagIsContentHash(t *testing.T) {
	a, b := ETagOf([]byte("a")), ETagOf([]byte("b"))
	require.Regexp(t, regexp.MustCompile(`^"[0-9a-f]{32}"$`), a)
	require.NotEqual(t, a, b)
	require.Equal(t, a, ETagOf([]byte("a")))
	// SHA-256("") = e3b0c442 98fc1c14 9afbf4c8 996fb924 ...
	require.Equal(t, `"e3b0c44298fc1c149afbf4c8996fb924"`, ETagOf(nil))
}

func TestEditFileAtomicAndPerm0600(t *testing.T) {
	path := writeConfig(t, baseConfig)
	// A group/world readable original must not leak its mode to the rewrite.
	require.NoError(t, os.Chmod(path, 0o644))
	res, err := EditFile(context.Background(), path, "", addFake("extra"))
	require.NoError(t, err)
	require.True(t, res.Changed)
	require.Equal(t, baseConfig, string(res.Before))

	got := readFile(t, path)
	require.Equal(t, got, string(res.After))
	require.Equal(t, ETagOf(res.After), res.ETag)
	c, err := Load(path)
	require.NoError(t, err)
	_, ok := c.Provider("extra")
	require.True(t, ok)
	require.Equal(t, baseConfig, readFile(t, path+".bak"))

	for _, p := range []string{path, path + ".bak"} {
		fi, err := os.Stat(p)
		require.NoError(t, err)
		require.Equal(t, os.FileMode(0o600), fi.Mode().Perm(), p)
	}
	left, err := filepath.Glob(filepath.Join(filepath.Dir(path), ".config-*.tmp"))
	require.NoError(t, err)
	require.Empty(t, left, "temp files must not be left behind")
}

func TestEditFileIfMatchMismatch(t *testing.T) {
	path := writeConfig(t, baseConfig)
	stale := ETagOf([]byte("something else"))
	called := false
	res, err := EditFile(context.Background(), path, stale, func(*Config) error { called = true; return nil })
	require.ErrorIs(t, err, ErrPreconditionFailed)
	require.False(t, called, "fn must not run when If-Match fails")
	require.False(t, res.Changed)
	require.Equal(t, baseConfig, readFile(t, path))
	require.NoFileExists(t, path+".bak")

	// A matching tag goes through and reports the new tag.
	res, err = EditFile(context.Background(), path, ETagOf([]byte(baseConfig)), addFake("extra"))
	require.NoError(t, err)
	require.Equal(t, ETagOf([]byte(readFile(t, path))), res.ETag)

	// Weak and wildcard tags never match a stored file.
	for _, bad := range []string{"*", `W/` + res.ETag} {
		_, err = EditFile(context.Background(), path, bad, addFake("again"))
		require.ErrorIs(t, err, ErrPreconditionFailed, bad)
	}
}

func TestEditFileValidatesBeforeWrite(t *testing.T) {
	path := writeConfig(t, commentedConfig)
	res, err := EditFile(context.Background(), path, NoPrecondition, addFake("mock")) // duplicate id
	var verr *ValidationError
	require.ErrorAs(t, err, &verr)
	require.ErrorContains(t, err, "duplicate provider id")
	require.False(t, res.Changed)
	require.Equal(t, commentedConfig, readFile(t, path), "an invalid change must not touch the file")
	require.NoFileExists(t, path+".bak", "an invalid change must not replace the backup")
}

func TestEditFileFnErrorWritesNothing(t *testing.T) {
	path := writeConfig(t, commentedConfig)
	boom := errors.New("boom")
	_, err := EditFile(context.Background(), path, "", func(c *Config) error {
		c.Aliases = map[string]string{"a": "old"}
		return boom
	})
	require.ErrorIs(t, err, boom)
	require.Equal(t, commentedConfig, readFile(t, path))
	require.NoFileExists(t, path+".bak")
}

func TestEditFileNoopDoesNotWrite(t *testing.T) {
	path := writeConfig(t, commentedConfig)
	old := time.Now().Add(-time.Hour).Truncate(time.Second)
	require.NoError(t, os.Chtimes(path, old, old))

	res, err := EditFile(context.Background(), path, ETagOf([]byte(commentedConfig)), func(*Config) error { return nil })
	require.NoError(t, err)
	require.False(t, res.Changed)
	require.Equal(t, ETagOf([]byte(commentedConfig)), res.ETag)
	require.Equal(t, commentedConfig, string(res.After))
	require.Equal(t, commentedConfig, readFile(t, path), "comments must survive a no-op edit")
	require.NoFileExists(t, path+".bak")
	fi, err := os.Stat(path)
	require.NoError(t, err)
	require.True(t, fi.ModTime().Equal(old), "the file was rewritten")

	// Setting a field to the value it already has is also a no-op.
	res, err = EditFile(context.Background(), path, "", func(c *Config) error { c.Routes[0].Category = "chat"; return nil })
	require.NoError(t, err)
	require.False(t, res.Changed)
	require.Equal(t, commentedConfig, readFile(t, path))
}

func TestEditFileRefusesToDropUnknownKeys(t *testing.T) {
	src := "version = 1\n[server]\nfuture_setting = 1\n"
	path := writeConfig(t, src)
	called := false
	_, err := EditFile(context.Background(), path, "", func(*Config) error { called = true; return nil })
	require.ErrorIs(t, err, ErrUnknownKeys)
	require.NotErrorIs(t, err, ErrUnreadableDocument)
	require.ErrorContains(t, err, "server.future_setting")
	require.ErrorContains(t, err, "remove or fix them in config.toml, then retry")
	require.False(t, called)
	require.Equal(t, src, readFile(t, path))
	require.NoFileExists(t, path+".bak")
}

func TestEditFileConcurrentWritersSerialized(t *testing.T) {
	path := writeConfig(t, baseConfig)
	const n = 20
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := EditFile(context.Background(), path, "", addFake(fmt.Sprintf("p%02d", i)))
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		require.NoError(t, err)
	}
	c, err := Load(path)
	require.NoError(t, err)
	for i := range n {
		_, ok := c.Provider(fmt.Sprintf("p%02d", i))
		require.True(t, ok, "provider p%02d was lost", i)
	}
}

func TestEditFileOnlyOneWriterWinsWithTheSameETag(t *testing.T) {
	path := writeConfig(t, baseConfig)
	etag := ETagOf([]byte(baseConfig))
	const n = 8
	var wg sync.WaitGroup
	results := make(chan error, n)
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := EditFile(context.Background(), path, etag, addFake(fmt.Sprintf("w%d", i)))
			results <- err
		}()
	}
	wg.Wait()
	close(results)
	wins, stale := 0, 0
	for err := range results {
		switch {
		case err == nil:
			wins++
		case errors.Is(err, ErrPreconditionFailed):
			stale++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	require.Equal(t, 1, wins)
	require.Equal(t, n-1, stale)
}

func TestEditFileLockTimeout(t *testing.T) {
	path := writeConfig(t, baseConfig)
	old := LockWait
	LockWait = 150 * time.Millisecond
	t.Cleanup(func() { LockWait = old })

	fl := flock.New(filepath.Join(filepath.Dir(path), "config.lock"))
	ok, err := fl.TryLock()
	require.NoError(t, err)
	require.True(t, ok)
	defer func() { _ = fl.Unlock() }()

	start := time.Now()
	_, err = EditFile(context.Background(), path, "", addFake("x"))
	require.ErrorIs(t, err, ErrLocked)
	require.GreaterOrEqual(t, time.Since(start), 100*time.Millisecond)
	_, err = WriteRawFile(context.Background(), path, "", []byte(baseConfig+"\n"))
	require.ErrorIs(t, err, ErrLocked)
	require.Equal(t, baseConfig, readFile(t, path))
}

func TestEditFileCreatesMissingFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "config.toml")
	res, err := EditFile(context.Background(), path, "", addFake("mock"))
	require.NoError(t, err)
	require.True(t, res.Changed)
	require.Nil(t, res.Before)
	require.NoFileExists(t, path+".bak")
	c, err := Load(path)
	require.NoError(t, err)
	require.Equal(t, 1, c.Version)
}

func TestWriteRawFilePreservesBytes(t *testing.T) {
	path := writeConfig(t, baseConfig)
	res, err := WriteRawFile(context.Background(), path, ETagOf([]byte(baseConfig)), []byte(commentedConfig))
	require.NoError(t, err)
	require.True(t, res.Changed)
	require.Equal(t, commentedConfig, readFile(t, path), "comments must be kept byte for byte")
	require.Equal(t, ETagOf([]byte(commentedConfig)), res.ETag)
	require.Equal(t, baseConfig, readFile(t, path+".bak"))

	// Identical bytes: nothing is written and the backup is not rotated.
	res, err = WriteRawFile(context.Background(), path, "", []byte(commentedConfig))
	require.NoError(t, err)
	require.False(t, res.Changed)
	require.Equal(t, baseConfig, readFile(t, path+".bak"))

	_, err = WriteRawFile(context.Background(), path, ETagOf([]byte("stale")), []byte(baseConfig))
	require.ErrorIs(t, err, ErrPreconditionFailed)
	require.Equal(t, commentedConfig, readFile(t, path))
}

func TestWriteRawFileRejectsPlaintextKey(t *testing.T) {
	path := writeConfig(t, baseConfig)
	bad := baseConfig + "\n[[providers]]\nid = \"x\"\ntype = \"openai-compat\"\nbase_url = \"http://x/v1\"\nkeys = [\"" + plaintextKey + "\"]\n"
	_, err := WriteRawFile(context.Background(), path, "", []byte(bad))
	var verr *ValidationError
	require.ErrorAs(t, err, &verr)
	require.ErrorContains(t, err, "keys[0]")
	require.NotContains(t, err.Error(), plaintextKey)
	require.Equal(t, baseConfig, readFile(t, path))
	require.NoFileExists(t, path+".bak")
}

func TestConfigErrorsNeverEchoValues(t *testing.T) {
	provider := func(extra string) string {
		return "[[providers]]\nid = \"x\"\ntype = \"openai-compat\"\nbase_url = \"http://x/v1\"\n" + extra
	}
	// Values are never echoed. Key and table names are: they are how a problem
	// is located ("unknown config key server.bogus"), and a secret is a value.
	cases := map[string]string{
		"plaintext key":       provider("keys = [\"" + plaintextKey + "\"]\n"),
		"plaintext header":    provider("[providers.headers]\nAuthorization = \"Bearer " + plaintextKey + "\"\n"),
		"unquoted key":        provider("keys = [" + plaintextKey + "]\n"),
		"unterminated string": provider("keys = [\"" + plaintextKey + "\n"),
		"bad escape":          provider("keys = [\"\\q" + plaintextKey + "\"]\n"),
		"junk after value":    provider("base_url = 1 " + plaintextKey + "\n"),
		"bad duration":        "[policy]\nttft_timeout = \"" + plaintextKey + "\"\n",
		"duplicate key":       "version = 1\nversion = 1 " + plaintextKey + "\n",
	}
	for name, src := range cases {
		check := func(t *testing.T, err error) {
			t.Helper()
			require.Error(t, err)
			msg := err.Error()
			require.NotContains(t, msg, plaintextKey)
			require.NotContains(t, msg, "PLAINTEXT")
			require.NotContains(t, msg, "sk-")
		}
		t.Run(name+"/Parse", func(t *testing.T) { _, err := Parse([]byte(src)); check(t, err) })
		t.Run(name+"/WriteRawFile", func(t *testing.T) {
			path := writeConfig(t, baseConfig)
			_, err := WriteRawFile(context.Background(), path, "", []byte(src))
			check(t, err)
		})
	}
	t.Run("EditFile via fn", func(t *testing.T) {
		path := writeConfig(t, baseConfig)
		_, err := EditFile(context.Background(), path, "", func(c *Config) error {
			c.Providers = append(c.Providers, Provider{ID: "x", Type: "openai-compat", BaseURL: "http://x/v1", Keys: []string{plaintextKey}})
			return nil
		})
		require.Error(t, err)
		require.NotContains(t, err.Error(), plaintextKey)
		require.Equal(t, baseConfig, readFile(t, path))
	})
	t.Run("EditFile on a broken file", func(t *testing.T) {
		path := writeConfig(t, cases["unquoted key"])
		_, err := EditFile(context.Background(), path, "", func(*Config) error { return nil })
		require.Error(t, err)
		require.NotContains(t, err.Error(), "PLAINTEXT")
	})
}

func TestValidationErrorMessageIsTheJoinedProblems(t *testing.T) {
	_, err := Parse([]byte("version = 2\n[defaults]\nchat=\"zzz\"\n"))
	ve := &ValidationError{Err: err}
	require.Equal(t, err.Error(), ve.Error())
	require.ErrorIs(t, ve, err)
	require.True(t, strings.Contains(ve.Error(), "unsupported config version"))
}

func TestAtomicWriteReplacesWholeFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "f")
	require.NoError(t, atomicWrite(path, []byte("one")))
	require.NoError(t, atomicWrite(path, []byte("two-longer")))
	require.Equal(t, "two-longer", readFile(t, path))
	fi, err := os.Stat(path)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())
}

func TestEditFileBrokenFileIsUnreadableDocument(t *testing.T) {
	for name, src := range map[string]string{
		"syntax": "version = ",
		"types":  "[server]\nlisten = 5\n",
	} {
		path := writeConfig(t, src)
		called := false
		_, err := EditFile(context.Background(), path, "", func(*Config) error { called = true; return nil })
		require.ErrorIs(t, err, ErrUnreadableDocument, name)
		require.NotErrorIs(t, err, ErrUnknownKeys, name)
		require.False(t, called, name)
		require.Equal(t, src, readFile(t, path))
	}
}

func TestEditFileLockWaitCancelIsNotErrLocked(t *testing.T) {
	path := writeConfig(t, baseConfig)
	fl := flock.New(filepath.Join(filepath.Dir(path), "config.lock"))
	ok, err := fl.TryLock()
	require.NoError(t, err)
	require.True(t, ok)
	defer func() { _ = fl.Unlock() }()

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	cctx, ccancel := context.WithCancel(context.Background())
	go func() { time.Sleep(50 * time.Millisecond); ccancel() }()
	_, err = EditFile(cctx, path, "", addFake("x"))
	require.ErrorIs(t, err, context.Canceled)
	require.NotErrorIs(t, err, ErrLocked)

	// A caller deadline that expires first is the same as the lock wait running out.
	_, err = EditFile(ctx, path, "", addFake("x"))
	require.ErrorIs(t, err, ErrLocked)
}

func TestEditFileFailedBackupKeepsOldBackupAndConfig(t *testing.T) {
	path := writeConfig(t, baseConfig)
	// The backup cannot be replaced (it is a non-empty directory), so the edit fails.
	require.NoError(t, os.MkdirAll(filepath.Join(path+".bak", "x"), 0o700))
	_, err := EditFile(context.Background(), path, "", addFake("extra"))
	require.Error(t, err)
	require.Equal(t, baseConfig, readFile(t, path))
	left, gerr := filepath.Glob(filepath.Join(filepath.Dir(path), ".config-*.tmp"))
	require.NoError(t, gerr)
	require.Empty(t, left, "the staged file must be removed")
}

func TestNoPreconditionMeansUnconditional(t *testing.T) {
	require.Equal(t, "", NoPrecondition)
}

func TestDecodeErrorsKeepLocationNeverValues(t *testing.T) {
	cases := []struct{ name, src, wantKey string }{
		{"int into string", "[server]\nlisten = 5\n", "server.listen"},
		{"string into int", "version = \"x\"\n", "version"},
		{"string into slice", "[[providers]]\nid = \"a\"\ntype = \"fake\"\nkeys = \"" + plaintextKey + "\"\n", "providers.keys"},
		{"out of range", "version = 99999999999999999999999\n", "version"},
		{"out of range 2", "[policy]\nbreaker_failures = 98765432109876543210\n", "policy.breaker_failures"},
		{"float into int", "[policy]\nbreaker_failures = 1.5\n", "policy.breaker_failures"},
	}
	for _, tc := range cases {
		_, err := Parse([]byte(tc.src))
		require.Error(t, err, tc.name)
		msg := err.Error()
		require.Contains(t, msg, "line ", tc.name)
		require.Contains(t, msg, tc.wantKey, tc.name)
		require.NotContains(t, msg, "PLAINTEXT", tc.name)
		require.NotRegexp(t, `\d{5,}`, msg, tc.name)
		require.NotContains(t, msg, "1.5", tc.name)
		require.NotContains(t, msg, "last key \"\"", tc.name)
	}
}
