// SPDX-License-Identifier: Apache-2.0
package media

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestPruneOlderThanRemovesOnlyOldMedia(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	require.NoError(t, err)
	oldID, err := m.Save(strings.NewReader("old"), "image/png", 1<<10)
	require.NoError(t, err)
	newID, err := m.Save(strings.NewReader("new"), "video/mp4", 1<<10)
	require.NoError(t, err)
	b64ID, err := m.Save(strings.NewReader("b64"), "image/webp", 1<<10)
	require.NoError(t, err)
	old := time.Now().Add(-8 * 24 * time.Hour)
	require.NoError(t, os.Chtimes(filepath.Join(dir, oldID+".png"), old, old))
	require.NoError(t, os.Chtimes(filepath.Join(dir, b64ID+".webp"), old, old))
	other := filepath.Join(dir, "notes.txt") // not a media name: never touched
	require.NoError(t, os.WriteFile(other, []byte("x"), 0o600))
	require.NoError(t, os.Chtimes(other, old, old))

	n, err := m.PruneOlderThan(time.Now().Add(-7 * 24 * time.Hour))
	require.NoError(t, err)
	require.Equal(t, 2, n)
	_, _, err = m.Open(oldID)
	require.ErrorIs(t, err, ErrNotFound)
	_, _, err = m.Open(b64ID)
	require.ErrorIs(t, err, ErrNotFound)
	f, _, err := m.Open(newID)
	require.NoError(t, err)
	_ = f.Close()
	require.FileExists(t, other)
}
