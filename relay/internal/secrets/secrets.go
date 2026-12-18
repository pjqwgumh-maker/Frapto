// SPDX-License-Identifier: Apache-2.0

// Package secrets resolves secret references (keychain:, env:, file:) to values.
// Secret values never appear in error messages or String() output.
package secrets

import (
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

// String is the same as Masked so that accidental logging cannot leak.
func (s Secret) String() string { return s.Masked() }

// GoString keeps %#v from leaking the value.
func (s Secret) GoString() string { return s.Masked() }

// Resolver resolves and stores secrets. The zero value is usable except that
// file-fallback storage requires SecretsFile.
type Resolver struct {
	Env         func(string) string // defaults to os.Getenv
	SecretsFile string              // path of secrets.toml (fallback store and name index)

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
func (r *Resolver) Store(name, value string) (Ref, error) {
	if name == "" {
		return Ref{}, errors.New("secret name must not be empty")
	}
	ref := Ref{Scheme: "keychain", Name: name}
	r.mu.Lock()
	defer r.mu.Unlock()
	f, err := r.readFile()
	if err != nil {
		return Ref{}, err
	}
	err = keychainSet(name, value)
	if err == nil {
		delete(f.Secrets, name)
	} else if errors.Is(err, keyring.ErrNotFound) {
		return Ref{}, fmt.Errorf("store secret %q in keychain: %w", name, err)
	} else {
		r.warnOnce.Do(func() {
			slog.Warn("OS keychain unavailable; storing secrets in plaintext file", "file", r.SecretsFile)
		})
		f.Secrets[name] = value
	}
	f.Index[name] = true
	if err := r.writeFile(f); err != nil {
		return Ref{}, err
	}
	return ref, nil
}

// Delete removes a secret from the keychain and the file store.
func (r *Resolver) Delete(name string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	f, err := r.readFile()
	if err != nil {
		return err
	}
	// Keychain errors (not found, unavailable) are not fatal for deletion.
	_ = keychainDelete(name)
	delete(f.Secrets, name)
	delete(f.Index, name)
	return r.writeFile(f)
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
	if v, err := keychainGet(ref.Name); err == nil && v != "" {
		return Secret{Ref: ref, Value: v}, nil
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
