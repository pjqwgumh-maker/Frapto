// SPDX-License-Identifier: Apache-2.0
package server

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func firstFileURL(t *testing.T, e *toolsEnv) string {
	t.Helper()
	resp := postJSON(t, e.env, "/v1/images/generations", imgBody)
	require.Equal(t, 200, resp.StatusCode)
	return decode(t, resp)["data"].([]any)[0].(map[string]any)["url"].(string)
}

func TestFilesRequireToken(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	url := firstFileURL(t, e)
	for _, auth := range []string{"", "Bearer wrong"} {
		req, _ := http.NewRequest("GET", e.srv.URL+url, nil)
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		resp, err := e.srv.Client().Do(req)
		require.NoError(t, err)
		_ = resp.Body.Close()
		require.Equal(t, 401, resp.StatusCode)
	}
}

func TestFilesBadIDIs404(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	_ = firstFileURL(t, e)
	for _, id := range []string{
		"file_short", "file_01ARZ3NDEKTSV4RRFFQ69G5FAV", // too short; and a well-formed id with no file
		"..%2f..%2frelay.db", "file_..%2f..%2frelay", "%2e%2e", "FILE_01ARZ3NDEKTSV4RRFFQ69G5FAV", "file_01ARZ3NDEKTSV4RRFFQ69G5FA",
		"file_01ARZ3NDEKTSV4RRFFQ69G5FAVX", "file_01ARZ3NDEKTSV4RRFFQ69G5FAV.png", "file_01arz3ndektsv4rrffq69g5fav",
		"file_01ARZ3NDEKTSV4RRFFQ69G5FA1", // well-formed, no such file
	} {
		resp := e.do(t, "GET", "/frapto/v1/files/"+id, nil, nil)
		require.Equal(t, 404, resp.StatusCode, id)
	}
}

func TestFilesNoSniff(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	url := firstFileURL(t, e)
	resp := e.do(t, "GET", url, nil, nil)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
	require.Equal(t, "private, no-store", resp.Header.Get("Cache-Control"))
	require.Equal(t, "sandbox", resp.Header.Get("Content-Security-Policy"))
	require.Equal(t, "same-origin", resp.Header.Get("Cross-Origin-Resource-Policy"))
	require.Equal(t, "image/png", resp.Header.Get("Content-Type"))
	cd := resp.Header.Get("Content-Disposition")
	require.True(t, strings.HasPrefix(cd, "inline; filename=\"file_"), cd)
	require.True(t, strings.HasSuffix(cd, `.png"`), cd)
	id := strings.TrimPrefix(url, "/frapto/v1/files/")
	require.Contains(t, cd, id)
}

func TestFilesRange(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	url := firstFileURL(t, e)
	full, err := io.ReadAll(e.do(t, "GET", url, nil, nil).Body)
	require.NoError(t, err)
	require.Greater(t, len(full), 8)
	resp := e.do(t, "GET", url, nil, map[string]string{"Range": "bytes=1-3"})
	require.Equal(t, 206, resp.StatusCode)
	part, _ := io.ReadAll(resp.Body)
	require.Equal(t, full[1:4], part)
	require.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
}

// A file whose extension does not map to an image or video MIME is never
// served inline, and its type is not guessed from the content.
func TestFilesOctetStreamIsAttachment(t *testing.T) {
	e := newToolsEnv(t, nil, nil)
	id := "file_01ARZ3NDEKTSV4RRFFQ69G5FAV"
	require.NoError(t, os.WriteFile(filepath.Join(e.dir, "media", id+".bin"), []byte("<html><script>alert(1)</script>"), 0o600))
	resp := e.do(t, "GET", "/frapto/v1/files/"+id, nil, nil)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "application/octet-stream", resp.Header.Get("Content-Type"))
	require.True(t, strings.HasPrefix(resp.Header.Get("Content-Disposition"), "attachment;"))
	require.Equal(t, "nosniff", resp.Header.Get("X-Content-Type-Options"))
}
