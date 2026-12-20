// SPDX-License-Identifier: Apache-2.0

// Package secrets resolves secret references (keychain:, env:, file:) to values.
// Secret values never appear in error messages or String() output.
package secrets

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"sync"

	"github.com/zalando/go-keyring"
)

// KeychainService is the service name used for OS keychain entries.
const KeychainService = "frapto"

// Ref is a parsed secret reference. Scheme is "keychain", "env" or "file".
type Ref struct{ Scheme, Name string }

// ParseRef parses "keychain:<name>", "env:<VAR>" or "file:<path>".
func ParseRef(s string) (Ref, error) {
	scheme, name, ok := strings.Cut(s, ":")
	if !ok {
		return Ref{}, errors.New("secret reference must be keychain:<name>, env:<VAR> or file:<path>")
	}
	switch scheme {
	case "keychain", "env", "file":
	default:
		return Ref{}, fmt.Errorf("unknown secret reference scheme %q", scheme)
	}
	if name == "" {
		return Ref{}, fmt.Errorf("secret reference %q has an empty name", scheme+":")
	}
	return Ref{Scheme: scheme, Name: name}, nil
}

// String renders the reference in its config-file form.
func (r Ref) String() string { return r.Scheme + ":" + r.Name }

// Secret is a resolved secret value.
type Secret struct {
	Ref   Ref
	Value string
}

// Masked returns the first 4 and last 4 characters joined by "…", or "****"
// when the value has 8 characters or fewer.
func (s Secret) Masked() string {
	r := []rune(s.Value)
	if len(r) <= 8 {
		return "****"
	}
	return string(r[:4]) + "…" + string(r[len(r)-4:])
}

// APIMask is the form the Admin API shows: "…" and the last 4 characters when
// the value has at least 12 characters, "****" otherwise. It never reveals a
// prefix, and nothing at all for a short value (Masked would show 8 of the 9
// characters of a 9-character value).
func (s Secret) APIMask() string {
	r := []rune(s.Value)
	if len(r) < 12 {
		return "****"
	}
	return "…" + string(r[len(r)-4:])
}

// String is the same as Masked so that accidental logging cannot leak.
func (s Secret) String() string { return s.Masked() }

// GoString keeps %#v from leaking the value.
func (s Secret) GoString() string { return s.Masked() }

// MarshalJSON emits the masked value only.
func (s Secret) MarshalJSON() ([]byte, error) { return json.Marshal(s.Masked()) }

// MarshalText emits the masked value only.
func (s Secret) MarshalText() ([]byte, error) { return []byte(s.Masked()), nil }

// LogValue implements slog.LogValuer and logs the masked value only.
func (s Secret) LogValue() slog.Value { return slog.StringValue(s.Masked()) }

// keychainUnavailable reports whether err means the OS keychain cannot be used
// at all (no platform support, or no reachable Secret Service / D-Bus).
func keychainUnavailable(err error) bool {
	return unavailableReason(err) != ""
}

func unavailableReason(err error) string {
	if errors.Is(err, keyring.ErrUnsupportedPlatform) {
		return "unsupported platform"
	}
	m := strings.ToLower(err.Error())
	for _, k := range []string{"org.freedesktop.secrets", "dbus", "d-bus", "secret service", "secretservice"} {
		if strings.Contains(m, k) {
			return "secret service unreachable"
		}
	}
	return ""
}

// Resolver resolves and stores secrets. The zero value is usable except that
// file-fallback storage requires SecretsFile.
type Resolver struct {
	Env         func(string) string // defaults to os.Getenv
	SecretsFile string              // path of secrets.toml (fallback store and name index)
	// ForceFile keeps keychain: secrets in secrets.toml (0600) and never calls
	// the OS keychain, for tests and headless hosts (serve enables it with
	// FRAPTO_SECRETS_BACKEND=file). It requires SecretsFile.
	ForceFile bool

	warnOnce sync.Once
	mu       sync.Mutex
}

func (r *Resolver) getenv(k string) string {
	if r.Env != nil {
		return r.Env(k)
	}
	return os.Getenv(k)
}

// Resolve returns the secret a reference points to.
func (r *Resolver) Resolve(ref Ref) (Secret, error) {
	switch ref.Scheme {
	case "env":
		v := r.getenv(ref.Name)
		if v == "" {
			return Secret{}, fmt.Errorf("environment variable %s is not set or empty", ref.Name)
		}
		return Secret{Ref: ref, Value: v}, nil
	case "file":
		b, err := os.ReadFile(ref.Name)
		if err != nil {
			return Secret{}, fmt.Errorf("read secret file: %w", err)
		}
		v := strings.TrimSpace(string(b))
		if v == "" {
			return Secret{}, fmt.Errorf("secret file %s is empty", ref.Name)
		}
		return Secret{Ref: ref, Value: v}, nil
	case "keychain":
		return r.resolveKeychain(ref)
	}
	return Secret{}, fmt.Errorf("unknown secret reference scheme %q", ref.Scheme)
}

// Store saves a secret in the OS keychain, falling back to secrets.toml
// (mode 0600) when the keychain is unavailable. The name is always recorded in
// the file index. The returned Ref is always keychain:<name>.
//
// The OS keychain call (which can block on a locked keychain) runs without
// holding any lock; only the secrets.toml read-modify-write is locked.
func (r *Resolver) Store(name, value string) (Ref, error) {
	if name == "" {
		return Ref{}, errors.New("secret name must not be empty")
	}
	ref := Ref{Scheme: "keychain", Name: name}
	if r.ForceFile && r.SecretsFile == "" {
		return Ref{}, errors.New("secrets file backend selected but no secrets file configured")
	}
	// Fail early, before anything is stored, if the file cannot be read.
	if _, err := r.snapshot(); err != nil {
		return Ref{}, err
	}
	inFile := r.ForceFile // does the value go to secrets.toml?
	if !r.ForceFile {
		err := keychainSet(name, value)
		switch {
		case err == nil:
		case keychainUnavailable(err):
			if r.SecretsFile == "" {
				return Ref{}, errors.New("OS keychain unavailable and no secrets file configured")
			}
			r.warnOnce.Do(func() {
				slog.Warn("OS keychain unavailable; storing secrets in plaintext file",
					"reason", unavailableReason(err), "file", r.SecretsFile)
			})
			inFile = true
		default:
			return Ref{}, fmt.Errorf("store secret %q in keychain: %w", name, err)
		}
	}
	if r.SecretsFile == "" {
		return ref, nil
	}
	err := r.update(func(f *secretsFile) {
		if inFile {
			f.Secrets[name] = value
		} else {
			delete(f.Secrets, name)
		}
		f.Index[name] = true
	})
	if err != nil {
		return Ref{}, err
	}
	return ref, nil
}

// Delete removes a secret from the keychain and the file store.
func (r *Resolver) Delete(name string) error {
	if _, err := r.snapshot(); err != nil {
		return err
	}
	// Not-found and keychain-unavailable are not fatal for deletion.
	if !r.ForceFile {
		if err := keychainDelete(name); err != nil &&
			!errors.Is(err, keyring.ErrNotFound) && !keychainUnavailable(err) {
			return fmt.Errorf("delete secret %q from keychain: %w", name, err)
		}
	}
	if r.SecretsFile == "" {
		return nil
	}
	return r.update(func(f *secretsFile) {
		delete(f.Secrets, name)
		delete(f.Index, name)
	})
}

// snapshot reads secrets.toml under the in-process lock. Readers need no file
// lock: the file is replaced atomically.
func (r *Resolver) snapshot() (*secretsFile, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.readFile()
}

// update is the one read-modify-write of secrets.toml. It holds the
// in-process lock and a flock on secrets.toml.lock, so a second process (the
// CLI against a running relay) cannot lose a write. It must not be called
// around a keychain call.
func (r *Resolver) update(change func(*secretsFile)) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return withFileLock(r.SecretsFile, func() error {
		f, err := r.readFile()
		if err != nil {
			return err
		}
		change(f)
		return r.writeFile(f)
	})
}

// List returns the stored secret names, sorted.
func (r *Resolver) List() ([]string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	f, err := r.readFile()
	if err != nil {
		return nil, err
	}
	return f.names(), nil
}

func (r *Resolver) resolveKeychain(ref Ref) (Secret, error) {
	if !r.ForceFile {
		if v, err := keychainGet(ref.Name); err == nil && v != "" {
			return Secret{Ref: ref, Value: v}, nil
		}
	}
	r.mu.Lock()
	f, err := r.readFile()
	r.mu.Unlock()
	if err != nil {
		return Secret{}, err
	}
	if v, ok := f.Secrets[ref.Name]; ok && v != "" {
		return Secret{Ref: ref, Value: v}, nil
	}
	return Secret{}, fmt.Errorf("secret %q not found in keychain or secrets file", ref.Name)
}

// Backend says where the secret called name is stored.
type Backend string

// Where a secret is stored.
const (
	BackendKeychain Backend = "keychain"
	BackendFile     Backend = "file"
	BackendNone     Backend = "none"
)

// Backend reports where the keychain secret called name lives: the OS keychain
// (asked once; the value is read to test for presence and dropped at once),
// secrets.toml, or nowhere. It returns and logs no value. With ForceFile the
// keychain is not asked.
func (r *Resolver) Backend(name string) Backend {
	if !r.ForceFile {
		if v, err := keychainGet(name); err == nil && v != "" {
			return BackendKeychain
		}
	}
	r.mu.Lock()
	f, err := r.readFile()
	r.mu.Unlock()
	if err == nil && f.Secrets[name] != "" {
		return BackendFile
	}
	return BackendNone
}

// Has reports whether ref looks usable without asking the OS keychain: a
// keychain name is in the name index (every name Store records is there), an
// environment variable is set and not empty, a file can be read and is not
// empty. It is for warnings such as "this reference does not resolve yet"; it
// never returns a value, and Resolve remains the authority.
func (r *Resolver) Has(ref Ref) bool {
	switch ref.Scheme {
	case "env":
		return r.getenv(ref.Name) != ""
	case "file":
		b, err := os.ReadFile(ref.Name)
		return err == nil && strings.TrimSpace(string(b)) != ""
	case "keychain":
		names, err := r.List()
		if err != nil {
			return false
		}
		for _, n := range names {
			if n == ref.Name {
				return true
			}
		}
	}
	return false
}
