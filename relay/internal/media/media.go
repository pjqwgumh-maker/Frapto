// SPDX-License-Identifier: Apache-2.0

// Package media stores generated images and videos under the data directory.
package media

import (
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/oklog/ulid/v2"
)

var (
	// ErrNotFound is returned for unknown or malformed file ids.
	ErrNotFound = errors.New("media file not found")
	// ErrTooLarge is returned when a saved stream exceeds the size cap.
	ErrTooLarge = errors.New("media file too large")
)

var idRe = regexp.MustCompile(`^file_[0-9A-HJKMNP-TV-Z]{26}$`)

var extByMime = map[string]string{
	"image/png":  ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"video/mp4":  ".mp4",
}

var mimeByExt = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp",
	".mp4": "video/mp4", ".bin": "application/octet-stream",
}

// Store keeps media files in one directory (0700), each file 0600.
type Store struct{ dir string }

// Open creates dir (0700) if needed and returns a Store for it.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create media dir: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, fmt.Errorf("secure media dir: %w", err)
	}
	// Sweep temporary files left behind by a crash during Save.
	if ents, err := os.ReadDir(dir); err == nil {
		for _, e := range ents {
			if strings.HasPrefix(e.Name(), ".tmp-") {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	return &Store{dir: dir}, nil
}

// Dir returns the directory the files live in.
func (m *Store) Dir() string { return m.dir }

// Save writes r (at most max bytes) as a new file and returns its id. The
// content goes to a temporary file first and is renamed into place, so a
// failed or oversized save leaves nothing behind.
func (m *Store) Save(r io.Reader, mimeType string, max int64) (string, error) {
	if max <= 0 || max == math.MaxInt64 {
		return "", errors.New("media: invalid max size")
	}
	ext := ".bin"
	if mt, _, err := mime.ParseMediaType(mimeType); err == nil {
		if e, ok := extByMime[mt]; ok {
			ext = e
		}
	}
	id := "file_" + ulid.MustNew(ulid.Timestamp(time.Now()), rand.Reader).String()
	tmp, err := os.CreateTemp(m.dir, ".tmp-*") // 0600
	if err != nil {
		return "", fmt.Errorf("create media file: %w", err)
	}
	defer func() { _ = os.Remove(tmp.Name()) }() // no-op after a successful rename
	n, err := io.Copy(tmp, io.LimitReader(r, max+1))
	if err != nil {
		_ = tmp.Close()
		return "", fmt.Errorf("write media file: %w", err)
	}
	if n > max {
		_ = tmp.Close()
		return "", ErrTooLarge
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(tmp.Name(), filepath.Join(m.dir, id+ext)); err != nil {
		return "", fmt.Errorf("store media file: %w", err)
	}
	return id, nil
}

// find locates the file for id; the id is validated first so it can never
// escape the directory.
func (m *Store) find(id string) (path, mime string, err error) {
	if !idRe.MatchString(id) {
		return "", "", ErrNotFound
	}
	for ext, mt := range mimeByExt {
		p := filepath.Join(m.dir, id+ext)
		if st, err := os.Lstat(p); err == nil && st.Mode().IsRegular() {
			return p, mt, nil
		}
	}
	return "", "", ErrNotFound
}

// Open returns the file and its MIME type.
func (m *Store) Open(id string) (io.ReadSeekCloser, string, error) {
	p, mt, err := m.find(id)
	if err != nil {
		return nil, "", err
	}
	f, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, "", ErrNotFound
	}
	if err != nil {
		return nil, "", err
	}
	// Re-check on the open descriptor so a swap after Lstat is not followed.
	if st, err := f.Stat(); err != nil || !st.Mode().IsRegular() {
		_ = f.Close()
		return nil, "", ErrNotFound
	}
	return f, mt, nil
}

// Remove deletes the file. A missing (well-formed) id is not an error; a
// malformed id returns ErrNotFound.
func (m *Store) Remove(id string) error {
	p, _, err := m.find(id)
	if errors.Is(err, ErrNotFound) {
		if idRe.MatchString(id) {
			return nil
		}
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// PruneOlderThan removes every stored media file (and leftover temporary
// file) last modified before cutoff and returns how many it removed. It is
// the retention sweep: generated images, which no job row points to, and the
// results of expired jobs go the same way. Anything that is not a regular file
// with a media name is left alone.
func (m *Store) PruneOlderThan(cutoff time.Time) (int, error) {
	ents, err := os.ReadDir(m.dir)
	if err != nil {
		return 0, fmt.Errorf("read media dir: %w", err)
	}
	removed := 0
	var firstErr error
	for _, e := range ents {
		name := e.Name()
		if !strings.HasPrefix(name, ".tmp-") {
			base := strings.TrimSuffix(name, filepath.Ext(name))
			if !idRe.MatchString(base) {
				continue
			}
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() || !info.ModTime().Before(cutoff) {
			continue
		}
		if err := os.Remove(filepath.Join(m.dir, name)); err != nil {
			if !errors.Is(err, os.ErrNotExist) && firstErr == nil {
				firstErr = err
			}
			continue
		}
		removed++
	}
	return removed, firstErr
}
