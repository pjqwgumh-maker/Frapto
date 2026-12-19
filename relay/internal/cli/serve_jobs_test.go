// SPDX-License-Identifier: Apache-2.0
package cli

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
)

const videoConfig = `version = 1

[server]
listen = "127.0.0.1:0"

[defaults]
video = "vid"

[[providers]]
id = "v1"
type = "fake"
category = "video"
keys = ["env:FRAPTO_TEST_VIDEO_KEY"]
[providers.fake]
poll_script = ["running:0.5"]

[[routes]]
name = "vid"
category = "video"
targets = [{ model = "v1/m" }]
`

func apiDo(t *testing.T, info discovery.Info, method, path, body string) (int, map[string]any) {
	t.Helper()
	req, err := http.NewRequest(method, info.BaseURL+path, strings.NewReader(body))
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+info.Token)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

// A running job survives a relay restart: serve closes the job manager before
// the database, leaks no goroutine, and the next start resumes polling.
func TestServeShutsDownJobManagerAndResumesJobs(t *testing.T) {
	t.Setenv("FRAPTO_TEST_VIDEO_KEY", "k")
	d := home(t)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(videoConfig), 0o600))

	info, cancel, done := startServe(t, d)
	code, out := apiDo(t, info, "POST", "/frapto/v1/videos", `{"prompt":"p"}`)
	require.Equal(t, 202, code, "%v", out)
	id := out["job_id"].(string)

	cancel()
	select {
	case err := <-done:
		require.NoError(t, err)
		done <- err
	case <-time.After(15 * time.Second):
		t.Fatal("serve did not shut down with a job in flight")
	}

	info2, cancel2, done2 := startServe(t, d)
	code, got := apiDo(t, info2, "GET", "/frapto/v1/jobs/"+id, "")
	require.Equal(t, 200, code)
	require.Contains(t, []any{"queued", "running"}, got["state"], "resumed, not failed: %v", got)
	cancel2()
	select {
	case err := <-done2:
		require.NoError(t, err)
		done2 <- err
	case <-time.After(15 * time.Second):
		t.Fatal("serve did not shut down")
	}
}
