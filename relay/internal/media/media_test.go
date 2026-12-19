// SPDX-License-Identifier: Apache-2.0
package media

import (
	"bytes"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

var wantID = regexp.MustCompile(`^file_[0-9A-HJKMNP-TV-Z]{26}$`)

func TestMediaSaveOpenRoundTrip(t *testing.T) {
	m, err := Open(filepath.Join(t.TempDir(), "media"))
	require.NoError(t, err)
	id, err := m.Save(strings.NewReader("hello"), "video/mp4", 1<<20)
	require.NoError(t, err)
	require.Regexp(t, wantID, id)

	rc, mime, err := m.Open(id)
	require.NoError(t, err)
	defer func() { _ = rc.Close() }()
	require.Equal(t, "video/mp4", mime)
	b, err := io.ReadAll(rc)
	require.NoError(t, err)
	require.Equal(t, "hello", string(b))
	_, err = rc.Seek(1, io.SeekStart)
	require.NoError(t, err)

	require.NoError(t, m.Remove(id))
	_, _, err = m.Open(id)
	require.ErrorIs(t, err, ErrNotFound)
	require.NoError(t, m.Remove(id)) // idempotent
}

func TestMediaExtensions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "media")
	m, err := Open(dir)
	require.NoError(t, err)
	for mime, ext := range map[string]string{
		"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp",
		"video/mp4": ".mp4", "application/zip": ".bin",
	} {
		id, err := m.Save(strings.NewReader("x"), mime, 10)
		require.NoError(t, err)
		_, err = os.Stat(filepath.Join(dir, id+ext))
		require.NoError(t, err, mime)
		_, got, err := m.Open(id)
		require.NoError(t, err)
		if ext == ".bin" {
			require.Equal(t, "application/octet-stream", got)
		} else {
			require.Equal(t, mime, got)
		}
	}
}

func TestMediaSavePerms(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permissions")
	}
	dir := filepath.Join(t.TempDir(), "media")
	m, err := Open(dir)
	require.NoError(t, err)
	id, err := m.Save(strings.NewReader("x"), "image/png", 10)
	require.NoError(t, err)
	di, err := os.Stat(dir)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o700), di.Mode().Perm())
	fi, err := os.Stat(filepath.Join(dir, id+".png"))
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())
	ents, _ := os.ReadDir(dir)
	require.Len(t, ents, 1) // no temp files left
}

func TestMediaRejectsBadID(t *testing.T) {
	m, err := Open(filepath.Join(t.TempDir(), "media"))
	require.NoError(t, err)
	for _, id := range []string{"../etc/passwd", "file_short", "", "file_" + strings.Repeat("a", 26), "file_" + strings.Repeat("U", 26), "file_" + strings.Repeat("0", 25) + "/"} {
		_, _, err := m.Open(id)
		require.ErrorIs(t, err, ErrNotFound, id)
		require.ErrorIs(t, m.Remove(id), ErrNotFound, id)
	}
}

func TestMediaMaxSize(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "media")
	m, err := Open(dir)
	require.NoError(t, err)
	_, err = m.Save(bytes.NewReader(make([]byte, 11)), "image/png", 10)
	require.Error(t, err)
	require.True(t, errors.Is(err, ErrTooLarge))
	ents, _ := os.ReadDir(dir)
	require.Empty(t, ents)
	_, err = m.Save(bytes.NewReader(make([]byte, 10)), "image/png", 10)
	require.NoError(t, err)
}

func TestMediaRejectsSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlinks")
	}
	dir := filepath.Join(t.TempDir(), "media")
	m, err := Open(dir)
	require.NoError(t, err)
	secret := filepath.Join(t.TempDir(), "secret")
	require.NoError(t, os.WriteFile(secret, []byte("s"), 0o600))
	id := "file_" + strings.Repeat("0", 26)
	require.NoError(t, os.Symlink(secret, filepath.Join(dir, id+".png")))
	_, _, err = m.Open(id)
	require.ErrorIs(t, err, ErrNotFound)
}

func TestMediaWeirdIDs(t *testing.T) {
	m, err := Open(filepath.Join(t.TempDir(), "media"))
	require.NoError(t, err)
	for _, id := range []string{"file_" + strings.Repeat("0", 25) + "\x00", strings.Repeat("file_0", 5000), "file_" + strings.Repeat("0", 26) + "\n"} {
		_, _, err := m.Open(id)
		require.ErrorIs(t, err, ErrNotFound)
	}
}

func TestMediaSaveMaxGuards(t *testing.T) {
	m, err := Open(filepath.Join(t.TempDir(), "media"))
	require.NoError(t, err)
	for _, max := range []int64{0, -1, math.MaxInt64} {
		_, err := m.Save(strings.NewReader("x"), "image/png", max)
		require.Error(t, err, max)
	}
}

func TestMediaMimeNormalized(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "media")
	m, err := Open(dir)
	require.NoError(t, err)
	id, err := m.Save(strings.NewReader("x"), "Image/PNG; charset=binary", 10)
	require.NoError(t, err)
	_, err = os.Stat(filepath.Join(dir, id+".png"))
	require.NoError(t, err)
}

func TestMediaOpenSweepsTempFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "media")
	require.NoError(t, os.MkdirAll(dir, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(dir, ".tmp-123"), []byte("x"), 0o600))
	_, err := Open(dir)
	require.NoError(t, err)
	ents, _ := os.ReadDir(dir)
	require.Empty(t, ents)
}
