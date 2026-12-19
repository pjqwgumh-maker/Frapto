// SPDX-License-Identifier: Apache-2.0

package config

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
	"github.com/gofrs/flock"
)

// LockWait is how long a writer waits for config.lock before giving up with
// ErrLocked. It is a variable only so that tests can shorten it; production
// code must not change it.
var LockWait = 5 * time.Second

// NoPrecondition is the ifMatch value that skips the If-Match check. The CLI
// uses it. The HTTP layer must never pass it on a client's behalf: it has to
// reject an empty or absent If-Match (428) before calling the Manager.
const NoPrecondition = ""

var (
	// ErrPreconditionFailed means the file no longer has the content the caller
	// read (its If-Match tag is stale). Nothing was written.
	ErrPreconditionFailed = errors.New("config changed since it was read")
	// ErrLocked means another process held config.lock for the whole wait.
	ErrLocked = errors.New("another process holds config.lock")
	// ErrUnknownKeys means the file has keys this version does not know, so a
	// decode and re-encode would silently delete them.
	ErrUnknownKeys = errors.New("config has keys this version does not know; a rewrite would drop them (remove or fix them in config.toml, then retry)")
	// ErrUnreadableDocument means the file on disk cannot be decoded (TOML
	// syntax error or a value of the wrong type), so it cannot be edited as a
	// document. It is distinct from ErrUnknownKeys.
	ErrUnreadableDocument = errors.New("config file cannot be decoded")
)

// ValidationError wraps the joined validation problems of a rejected change.
// Its text is the problems themselves; none of them repeats a secret value.
type ValidationError struct{ Err error }

func (e *ValidationError) Error() string { return e.Err.Error() }
func (e *ValidationError) Unwrap() error { return e.Err }

// ETagOf returns the strong ETag of a config file's bytes: the first 32 hex
// digits of its SHA-256 in double quotes.
func ETagOf(raw []byte) string {
	sum := sha256.Sum256(raw)
	return `"` + hex.EncodeToString(sum[:])[:32] + `"`
}

// EditResult describes an edit. Before is the file as it was (nil if it did not
// exist) and After is the file as it is now; they are the same bytes when
// Changed is false. ETag is the tag of After. It is the zero value on error.
type EditResult struct {
	Before, After []byte
	ETag          string
	Changed       bool
}

// EditFile applies fn to the config file at path.
//
// It takes config.lock (shared with the CLI), reads the file, checks ifMatch
// (NoPrecondition skips the check), decodes without defaults and runs fn. If fn
// changed nothing the file is left alone. Otherwise the result is re-encoded,
// validated, and only then written: the previous file is kept as
// path+".bak" and the new one is written via a temp file and rename. An
// invalid change, a failed fn or a stale ifMatch leaves every file untouched
// (the backup included).
// Re-encoding drops comments and reorders keys.
func EditFile(ctx context.Context, path, ifMatch string, fn func(doc *Config) error) (EditResult, error) {
	var res EditResult
	err := withLock(ctx, path, func() error {
		orig, err := readOptional(path)
		if err != nil {
			return err
		}
		res.Before, res.After, res.ETag = orig, orig, ETagOf(orig)
		if ifMatch != "" && ifMatch != res.ETag {
			return ErrPreconditionFailed
		}

		var doc Config
		md, err := toml.Decode(string(orig), &doc)
		if err != nil {
			return fmt.Errorf("%w: %w", ErrUnreadableDocument, decodeError(err))
		}
		if keys := md.Undecoded(); len(keys) > 0 {
			names := make([]string, len(keys))
			for i, k := range keys {
				names[i] = k.String()
			}
			sort.Strings(names)
			return fmt.Errorf("%w: %s", ErrUnknownKeys, strings.Join(names, ", "))
		}
		if doc.Version == 0 {
			doc.Version = currentVersion
		}
		before, err := encode(&doc)
		if err != nil {
			return err
		}
		if err := fn(&doc); err != nil {
			return err
		}
		after, err := encode(&doc)
		if err != nil {
			return err
		}
		if bytes.Equal(before, after) {
			return nil
		}
		if _, err := Parse(after); err != nil {
			return &ValidationError{Err: err}
		}
		if err := commit(path, orig, after); err != nil {
			return err
		}
		res.After, res.ETag, res.Changed = after, ETagOf(after), true
		return nil
	})
	if err != nil {
		return EditResult{}, err
	}
	return res, nil
}

// WriteRawFile validates raw as a complete config file and stores exactly
// those bytes (comments included), under the same lock, ifMatch and backup
// rules as EditFile. Identical bytes are not written.
func WriteRawFile(ctx context.Context, path, ifMatch string, raw []byte) (EditResult, error) {
	var res EditResult
	err := withLock(ctx, path, func() error {
		orig, err := readOptional(path)
		if err != nil {
			return err
		}
		res.Before, res.After, res.ETag = orig, orig, ETagOf(orig)
		if ifMatch != "" && ifMatch != res.ETag {
			return ErrPreconditionFailed
		}
		if _, err := Parse(raw); err != nil {
			return &ValidationError{Err: err}
		}
		if orig != nil && bytes.Equal(orig, raw) {
			return nil
		}
		if err := commit(path, orig, raw); err != nil {
			return err
		}
		res.After, res.ETag, res.Changed = bytes.Clone(raw), ETagOf(raw), true
		return nil
	})
	if err != nil {
		return EditResult{}, err
	}
	return res, nil
}

// LoadWithETag loads the config at path and returns it with the ETag of the
// bytes it was parsed from.
func LoadWithETag(path string) (*Config, string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, "", fmt.Errorf("read config: %w", err)
	}
	c, err := Parse(raw)
	if err != nil {
		return nil, "", err
	}
	return c, ETagOf(raw), nil
}

// withLock runs body holding config.lock, the lock the CLI uses, which lives
// next to the config file.
func withLock(ctx context.Context, path string, body func() error) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create config directory: %w", err)
	}
	lockCtx, cancel := context.WithTimeout(ctx, LockWait)
	defer cancel()
	fl := flock.New(filepath.Join(dir, "config.lock"))
	ok, err := fl.TryLockContext(lockCtx, 50*time.Millisecond)
	switch {
	case errors.Is(err, context.DeadlineExceeded), err == nil && !ok:
		return ErrLocked // the wait ran out
	case err != nil:
		return fmt.Errorf("lock config: %w", err) // cancelled, or the lock file is unusable
	}
	defer func() { _ = fl.Unlock() }()
	return body()
}

// readOptional reads path; a missing file reads as nil.
func readOptional(path string) ([]byte, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read config: %w", err)
	}
	return b, nil
}

func encode(c *Config) ([]byte, error) {
	var buf bytes.Buffer
	if err := toml.NewEncoder(&buf).Encode(c); err != nil {
		return nil, fmt.Errorf("encode config: %w", err)
	}
	return buf.Bytes(), nil
}

// commit replaces path with data and keeps orig (if any) as path+".bak". The
// new file is staged first and the backup written before the rename, so a
// failure at any step leaves the old config and the old backup in place.
func commit(path string, orig, data []byte) error {
	staged, err := stageFile(filepath.Dir(path), data)
	if err != nil {
		return err
	}
	if orig != nil {
		if err := atomicWrite(path+".bak", orig); err != nil {
			_ = os.Remove(staged)
			return fmt.Errorf("back up config: %w", err)
		}
	}
	return replaceFile(staged, path)
}

// atomicWrite replaces path with data: a 0600 temp file in the same directory
// is written and synced, renamed over path, and the directory is synced (not
// on Windows, which cannot sync a directory) so the rename survives a crash.
func atomicWrite(path string, data []byte) error {
	staged, err := stageFile(filepath.Dir(path), data)
	if err != nil {
		return err
	}
	return replaceFile(staged, path)
}

// stageFile writes data to a new 0600 temp file in dir, synced, and returns its
// name. On error nothing is left behind.
func stageFile(dir string, data []byte) (string, error) {
	tmp, err := os.CreateTemp(dir, ".config-*.tmp")
	if err != nil {
		return "", fmt.Errorf("create temp file: %w", err)
	}
	name := tmp.Name()
	fail := func(e error) (string, error) { _ = tmp.Close(); _ = os.Remove(name); return "", e }
	if err := tmp.Chmod(0o600); err != nil {
		return fail(fmt.Errorf("chmod temp file: %w", err))
	}
	if _, err := tmp.Write(data); err != nil {
		return fail(fmt.Errorf("write temp file: %w", err))
	}
	if err := tmp.Sync(); err != nil {
		return fail(fmt.Errorf("sync temp file: %w", err))
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(name)
		return "", fmt.Errorf("close temp file: %w", err)
	}
	return name, nil
}

// replaceFile renames the staged file over path and then syncs the directory.
// The rename is the commit point, so a directory sync failure afterwards is not
// reported as a failed write. (A rename can fail on Windows while another
// process has the target open; that is not retried here and is untested.)
func replaceFile(staged, path string) error {
	if err := os.Rename(staged, path); err != nil {
		_ = os.Remove(staged)
		return fmt.Errorf("replace %s: %w", filepath.Base(path), err)
	}
	if runtime.GOOS != "windows" {
		if d, err := os.Open(filepath.Dir(path)); err == nil {
			if err := d.Sync(); err != nil {
				slog.Debug("sync config directory", "error", err)
			}
			_ = d.Close()
		}
	}
	return nil
}
