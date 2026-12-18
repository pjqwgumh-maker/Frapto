// SPDX-License-Identifier: Apache-2.0

package secrets

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	"github.com/BurntSushi/toml"
)

// secretsFile is the on-disk format of secrets.toml:
//
//	[secrets]  # name -> plaintext value (only when the keychain is unavailable)
//	groq = "gsk-..."
//	[index]    # name -> true, for every stored name (also those held in the keychain)
//	groq = true
type secretsFile struct {
	Secrets map[string]string `toml:"secrets"`
	Index   map[string]bool   `toml:"index"`
}

func (f *secretsFile) names() []string {
	set := map[string]struct{}{}
	for n, ok := range f.Index {
		if ok {
			set[n] = struct{}{}
		}
	}
	for n := range f.Secrets {
		set[n] = struct{}{}
	}
	out := make([]string, 0, len(set))
	for n := range set {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

func (r *Resolver) readFile() (*secretsFile, error) {
	f := &secretsFile{Secrets: map[string]string{}, Index: map[string]bool{}}
	if r.SecretsFile == "" {
		return f, nil
	}
	if _, err := toml.DecodeFile(r.SecretsFile, f); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return f, nil
		}
		// toml errors can quote file content; do not include them.
		return nil, errors.New("cannot read secrets file " + r.SecretsFile)
	}
	if f.Secrets == nil {
		f.Secrets = map[string]string{}
	}
	if f.Index == nil {
		f.Index = map[string]bool{}
	}
	return f, nil
}

// writeFile writes atomically: temp file in the same dir, chmod 0600, rename.
func (r *Resolver) writeFile(f *secretsFile) error {
	if r.SecretsFile == "" {
		return errors.New("no secrets file configured")
	}
	var buf bytes.Buffer
	if err := toml.NewEncoder(&buf).Encode(f); err != nil {
		return errors.New("encode secrets file")
	}
	dir := filepath.Dir(r.SecretsFile)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create secrets dir: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".secrets-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp secrets file: %w", err)
	}
	defer func() { _ = os.Remove(tmp.Name()) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod secrets file: %w", err)
	}
	if _, err := tmp.Write(buf.Bytes()); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write secrets file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close secrets file: %w", err)
	}
	if err := os.Rename(tmp.Name(), r.SecretsFile); err != nil {
		return fmt.Errorf("rename secrets file: %w", err)
	}
	return nil
}
