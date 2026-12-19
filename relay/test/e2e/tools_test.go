// SPDX-License-Identifier: Apache-2.0

//go:build e2e

package e2e

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// toolsConfig serves one fake provider per tool category. The video provider
// answers its first poll with success; the relay's poller waits 5 s before that
// poll (spec §5.9), so a video flow takes about 5 s.
const toolsConfig = `version = 1

[server]
listen = "127.0.0.1:0"

[[providers]]
id = "web"
type = "fake"
category = "search"

[[providers]]
id = "art"
type = "fake"
category = "image"

[[providers]]
id = "film"
type = "fake"
category = "video"
[providers.fake]
poll_script = ["succeeded"]

[[routes]]
name = "search"
category = "search"
targets = [{ provider = "web" }]

[[routes]]
name = "images"
category = "image"
targets = [{ model = "art/m" }]

[[routes]]
name = "videos"
category = "video"
targets = [{ model = "film/m" }]

[defaults]
search = "search"
image = "images"
video = "videos"
`

// call sends an authenticated JSON request like the curl examples in docs/tools.md.
func (r *relay) call(t *testing.T, method, path, body string) (*http.Response, []byte) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, strings.TrimRight(r.info.BaseURL, "/")+path, rd)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+r.info.Token)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return resp, b
}

func decode(t *testing.T, b []byte) map[string]any {
	t.Helper()
	var m map[string]any
	require.NoError(t, json.Unmarshal(b, &m), string(b))
	return m
}

var pngMagic = []byte("\x89PNG\r\n\x1a\n")

func TestE2ESearchImageVideoFlows(t *testing.T) {
	r := startRelay(t, toolsConfig)

	// Search: three results, and the provider that answered is named.
	resp, b := r.call(t, "POST", "/frapto/v1/search", `{"query":"golang generics","max_results":3}`)
	require.Equal(t, 200, resp.StatusCode, string(b))
	require.Equal(t, "web", resp.Header.Get("X-Frapto-Target"))
	require.Len(t, decode(t, b)["results"], 3)

	// Image: a URL that is fetched with the same token...
	resp, b = r.call(t, "POST", "/v1/images/generations", `{"prompt":"a red square","n":1,"size":"1024x1024"}`)
	require.Equal(t, 200, resp.StatusCode, string(b))
	url := decode(t, b)["data"].([]any)[0].(map[string]any)["url"].(string)
	require.Regexp(t, `^/frapto/v1/files/file_[0-9A-HJKMNP-TV-Z]{26}$`, url)
	resp, b = r.call(t, "GET", url, "")
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "image/png", resp.Header.Get("Content-Type"))
	require.True(t, bytes.HasPrefix(b, pngMagic))
	// ...which needs the token.
	noAuth, err := http.Get(strings.TrimRight(r.info.BaseURL, "/") + url)
	require.NoError(t, err)
	_ = noAuth.Body.Close()
	require.Equal(t, 401, noAuth.StatusCode)

	// Image: base64 in the response.
	_, b = r.call(t, "POST", "/v1/images/generations", `{"prompt":"a red square","response_format":"b64_json"}`)
	raw, err := base64.StdEncoding.DecodeString(decode(t, b)["data"].([]any)[0].(map[string]any)["b64_json"].(string))
	require.NoError(t, err)
	require.True(t, bytes.HasPrefix(raw, pngMagic))

	// Video: an estimate that bills nothing, then 202 and a job that succeeds.
	resp, b = r.call(t, "POST", "/frapto/v1/videos:estimate", `{"prompt":"a boat","duration_sec":5}`)
	require.Equal(t, 200, resp.StatusCode, string(b))
	require.InDelta(t, 0.625, decode(t, b)["est_cost_usd"], 1e-9)
	_, b = r.call(t, "GET", "/frapto/v1/jobs", "")
	require.Empty(t, decode(t, b)["jobs"], "the estimate created no job")

	resp, b = r.call(t, "POST", "/frapto/v1/videos", `{"prompt":"a boat","duration_sec":5}`)
	require.Equal(t, 202, resp.StatusCode, string(b))
	jobID := decode(t, b)["job_id"].(string)
	require.Regexp(t, `^job_[0-9A-HJKMNP-TV-Z]{26}$`, jobID)
	require.Equal(t, "/frapto/v1/jobs/"+jobID, resp.Header.Get("Location"))

	var job map[string]any
	require.Eventually(t, func() bool {
		_, b := r.call(t, "GET", "/frapto/v1/jobs/"+jobID, "")
		job = decode(t, b)
		return job["state"] == "succeeded"
	}, 30*time.Second, 250*time.Millisecond, "job did not succeed: %v", job)
	result := job["result"].(map[string]any)
	require.Equal(t, "video/mp4", result["mime"])
	resp, b = r.call(t, "GET", result["url"].(string), "")
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "video/mp4", resp.Header.Get("Content-Type"))
	require.Equal(t, "fake-mp4-body-16", string(b))
	for _, leak := range []string{"example.invalid", "fake-film", "upstream"} {
		require.NotContains(t, resp.Header.Get("Content-Disposition")+fmtJSON(job), leak)
	}

	// The job list has it; a second job can be canceled before it finishes.
	_, b = r.call(t, "GET", "/frapto/v1/jobs?state=succeeded", "")
	require.Len(t, decode(t, b)["jobs"], 1)
	_, b = r.call(t, "POST", "/frapto/v1/videos", `{"prompt":"another","duration_sec":5}`)
	job2 := decode(t, b)["job_id"].(string)
	_, b = r.call(t, "POST", "/frapto/v1/jobs/"+job2+":cancel", "")
	require.Equal(t, "canceled", decode(t, b)["state"])
}

func fmtJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

const budgetConfig = `[policy]
daily_budget_usd = 0.2

`

func TestE2EVideoBudgetRefused(t *testing.T) {
	// "version = 1" must stay first in the file; [policy] goes before the other tables.
	cfg := strings.Replace(toolsConfig, "[server]", budgetConfig+"[server]", 1)
	r := startRelay(t, cfg)

	// 5 s x 0.10 USD/s x 1.25 margin = 0.625 USD, over the 0.2 USD day.
	resp, b := r.call(t, "POST", "/frapto/v1/videos", `{"prompt":"a boat","duration_sec":5}`)
	require.Equal(t, 402, resp.StatusCode, string(b))
	require.Equal(t, "daily_budget_exceeded", decode(t, b)["error"].(map[string]any)["type"])
	require.NotContains(t, string(b), "job_id")

	resp, b = r.call(t, "POST", "/frapto/v1/videos:estimate", `{"prompt":"a boat","duration_sec":5}`)
	require.Equal(t, 402, resp.StatusCode, string(b))

	// The refused submit is kept as a failed job (an audit trail); nothing is in flight.
	_, b = r.call(t, "GET", "/frapto/v1/jobs?state=queued,running", "")
	require.Empty(t, decode(t, b)["jobs"], "a refused job leaves nothing in flight")
	_, b = r.call(t, "GET", "/frapto/v1/jobs", "")
	jobs := decode(t, b)["jobs"].([]any)
	require.Len(t, jobs, 1)
	require.Equal(t, "failed", jobs[0].(map[string]any)["state"])
	require.Equal(t, "daily_budget_exceeded", jobs[0].(map[string]any)["error"].(map[string]any)["class"])

	// A cheap tool request still fits in the budget (a search costs 0.00125).
	resp, b = r.call(t, "POST", "/frapto/v1/search", `{"query":"q"}`)
	require.Equal(t, 200, resp.StatusCode, string(b))
}

// docsPath is docs/tools.md seen from relay/test/e2e.
const docsPath = "../../../docs/tools.md"

var (
	docsConfigRe = regexp.MustCompile("(?s)<!-- e2e:config -->\n```toml\n(.*?)\n```")
	docsBashRe   = regexp.MustCompile("(?s)```bash\n(.*?)\n```")
)

// TestE2EDocsCurlFlow runs the bash blocks of docs/tools.md, verbatim and in
// order, against the fake config the document ships. A change to an endpoint or
// a field that the document does not follow fails here.
func TestE2EDocsCurlFlow(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the documented flow is a bash script")
	}
	for _, tool := range []string{"bash", "curl", "jq", "base64", "file"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}
	doc, err := os.ReadFile(docsPath)
	require.NoError(t, err)
	m := docsConfigRe.FindSubmatch(doc)
	require.NotNil(t, m, "docs/tools.md has no <!-- e2e:config --> toml block")
	blocks := docsBashRe.FindAllSubmatch(doc, -1)
	require.NotEmpty(t, blocks, "docs/tools.md has no bash blocks")

	var script bytes.Buffer
	script.WriteString("set -euo pipefail\n")
	for _, b := range blocks {
		script.Write(b[1])
		script.WriteString("\n")
	}

	r := startRelay(t, string(m[1]))
	runDir := filepath.Dir(r.json) // the examples read ./relay.json
	// A hard deadline: WaitDelay makes Wait return (and close the output pipes)
	// even if an orphaned curl or sleep still holds them after bash is killed.
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "bash", "-c", script.String())
	cmd.WaitDelay = 2 * time.Second
	cmd.Dir = runDir
	// The relay listens on 127.0.0.1: keep a proxy from the environment out of it.
	cmd.Env = append(os.Environ(), "FRAPTO_HOME="+r.home,
		"NO_PROXY=127.0.0.1,localhost", "no_proxy=127.0.0.1,localhost",
		"http_proxy=", "HTTP_PROXY=", "https_proxy=", "HTTPS_PROXY=", "all_proxy=", "ALL_PROXY=")
	out, err := cmd.CombinedOutput()
	require.NoError(t, ctx.Err(), "the documented flow did not finish in 90s\n%s", out)
	require.NoError(t, err, "the documented curl flow failed:\n%s", out)
	require.NotContains(t, string(out), r.info.Token, "the token must not be echoed by the examples")

	// What the flow was documented to produce.
	read := func(name string) []byte {
		b, err := os.ReadFile(filepath.Join(runDir, name))
		require.NoError(t, err, name)
		return b
	}
	require.True(t, bytes.HasPrefix(read("image.png"), pngMagic))
	require.True(t, bytes.HasPrefix(read("image-b64.png"), pngMagic))
	require.Equal(t, "fake-mp4-body-16", string(read("video.mp4")))
	require.Equal(t, "succeeded", decode(t, read("job.json"))["state"])
	require.Len(t, decode(t, read("search.json"))["results"], 3)
}

// TestE2ECLIToolCommands drives the real binary's search/image/video/job
// commands against a running relay.
func TestE2ECLIToolCommands(t *testing.T) {
	r := startRelay(t, toolsConfig)
	run := func(args ...string) (string, error) {
		cmd := exec.Command(r.bin, args...)
		cmd.Env = append(os.Environ(), "FRAPTO_HOME="+r.home)
		cmd.Stdin = strings.NewReader("")
		out, err := cmd.CombinedOutput()
		return string(out), err
	}

	out, err := run("search", "golang")
	require.NoError(t, err, out)
	require.Contains(t, out, "fake result 1")

	dir := filepath.Join(t.TempDir(), "pics")
	out, err = run("image", "-o", dir, "a red square")
	require.NoError(t, err, out)
	files, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Len(t, files, 1)
	require.Regexp(t, `^file_[0-9A-HJKMNP-TV-Z]{26}\.png$`, files[0].Name())

	// Without a terminal and without --yes nothing is submitted.
	out, err = run("video", "a boat")
	require.Error(t, err, out)
	require.Contains(t, out, "--yes")
	out, err = run("--json", "job", "list")
	require.NoError(t, err, out)
	require.JSONEq(t, "[]", out)

	out, err = run("video", "--dry-run", "a boat")
	require.NoError(t, err, out)
	require.Contains(t, out, "$0.6250")
	require.NotContains(t, out, r.info.Token)
}
