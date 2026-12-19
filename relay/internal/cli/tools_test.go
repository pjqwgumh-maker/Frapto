// SPDX-License-Identifier: Apache-2.0
package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

const toolsConfig = `version = 1

[server]
listen = "127.0.0.1:0"

[defaults]
search = "srch"
image = "img"
video = "vid"

[[providers]]
id = "s1"
type = "fake"
category = "search"

[[providers]]
id = "i1"
type = "fake"
category = "image"

[[providers]]
id = "v1"
type = "fake"
category = "video"
[providers.fake]
poll_script = ["running:0.5", "succeeded"]

[[routes]]
name = "srch"
category = "search"
targets = [{ provider = "s1" }]

[[routes]]
name = "img"
category = "image"
targets = [{ model = "i1/m" }]

[[routes]]
name = "vid"
category = "video"
targets = [{ model = "v1/m" }]
`

var (
	fileIDRe = regexp.MustCompile(`file_[0-9A-HJKMNP-TV-Z]{26}`)
	jobIDPat = regexp.MustCompile(`job_[0-9A-HJKMNP-TV-Z]{26}`)
)

// toolsServe serves toolsConfig (plus extra TOML appended to the end, for
// [policy] and similar tables only when the caller adds them first).
func toolsServe(t *testing.T, cfg string) (paths.Dirs, discovery.Info) {
	t.Helper()
	d := home(t)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(cfg), 0o600))
	info, _, _ := startServe(t, d)
	return d, info
}

func fastPolling(t *testing.T) {
	t.Helper()
	old, oldSleep := jobPollInterval, jobSleep
	jobPollInterval = 5 * time.Millisecond
	// The relay's poller waits 5 s, then 10 s, between polls; make that instant.
	jobSleep = func(ctx context.Context, _ time.Duration) error {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(5 * time.Millisecond):
			return nil
		}
	}
	t.Cleanup(func() { jobPollInterval, jobSleep = old, oldSleep })
}

func jobsOnRelay(t *testing.T, info discovery.Info) []any {
	t.Helper()
	code, out := apiDo(t, info, "GET", "/frapto/v1/jobs", "")
	require.Equal(t, 200, code, "%v", out)
	return out["jobs"].([]any)
}

func TestSearchCommandTable(t *testing.T) {
	toolsServe(t, toolsConfig)
	out, err := run(t, "", "search", "golang")
	require.NoError(t, err, out)
	for _, want := range []string{"fake result 1", "fake result 3", "https://example.invalid/2", "fake snippet 1", "via s1"} {
		require.Contains(t, out, want)
	}
	require.NotContains(t, out, "golang", "the query text is not echoed back")

	out, err = run(t, "", "search", "-n", "2", "--content", "golang")
	require.NoError(t, err, out)
	require.Contains(t, out, "fake content 2")
	require.NotContains(t, out, "fake result 3")

	out, err = run(t, "", "search", "--route", "srch", "--recency-days", "7", "golang")
	require.NoError(t, err, out)
	require.Contains(t, out, "fake result 1")

	// --json is the relay's response, parseable on its own.
	out, err = run(t, "", "--json", "search", "golang")
	require.NoError(t, err, out)
	var got struct {
		Results []struct{ Title, URL string } `json:"results"`
		Frapto  struct {
			Target string `json:"target"`
		} `json:"frapto"`
	}
	require.NoError(t, json.Unmarshal([]byte(out), &got), out)
	require.Len(t, got.Results, 3)
	require.Equal(t, "s1", got.Frapto.Target)
}

func TestSearchCommandErrors(t *testing.T) {
	toolsServe(t, toolsConfig)
	_, err := run(t, "", "search")
	require.Error(t, err)
	_, err = run(t, "", "search", "-n", "99", "q")
	require.Error(t, err)
	out, err := run(t, "", "search", "--route", "nope", "q")
	require.Error(t, err)
	require.Contains(t, err.Error(), "404", out)
	require.NotContains(t, err.Error(), "frl_", "the token never appears in errors")
}

func TestToolCommandsNeedRunningRelay(t *testing.T) {
	home(t)
	for _, args := range [][]string{{"search", "q"}, {"image", "p"}, {"video", "--yes", "p"}, {"job", "list"}, {"job", "get", "job_00000000000000000000000001"}} {
		_, err := run(t, "", args...)
		require.ErrorIs(t, err, discovery.ErrNotRunning, args)
	}
}

func TestImageCommandSavesFile(t *testing.T) {
	toolsServe(t, toolsConfig)
	dir := filepath.Join(t.TempDir(), "out", "images") // does not exist yet
	out, err := run(t, "", "image", "-o", dir, "a red square")
	require.NoError(t, err, out)
	id := fileIDRe.FindString(out)
	require.NotEmpty(t, id, out)
	path := filepath.Join(dir, id+".png")
	require.Contains(t, out, path)
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	require.Equal(t, []byte("\x89PNG"), b[:4])
	if runtime.GOOS != "windows" {
		fi, err := os.Stat(path)
		require.NoError(t, err)
		require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())
		di, err := os.Stat(dir)
		require.NoError(t, err)
		require.Equal(t, os.FileMode(0o700), di.Mode().Perm(), "a created -o directory is 0700")
	}
	require.NotContains(t, out, "a red square", "the prompt is not echoed back")

	// -n 2 saves two files with distinct ids.
	out, err = run(t, "", "image", "-n", "2", "--size", "512x512", "-o", dir, "p")
	require.NoError(t, err, out)
	ids := fileIDRe.FindAllString(out, -1)
	require.Len(t, ids, 2)
	require.NotEqual(t, ids[0], ids[1])
	ents, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Len(t, ents, 3)
}

func TestImageCommandJSONShape(t *testing.T) {
	toolsServe(t, toolsConfig)
	dir := t.TempDir()
	out, err := run(t, "", "--json", "image", "-o", dir, "p")
	require.NoError(t, err, out)
	var got struct {
		Files []struct {
			ID   string `json:"id"`
			Path string `json:"path"`
			MIME string `json:"mime"`
			Size int64  `json:"bytes"`
		} `json:"files"`
		Frapto struct {
			Target string `json:"target"`
		} `json:"frapto"`
	}
	require.NoError(t, json.Unmarshal([]byte(out), &got), out)
	require.Len(t, got.Files, 1)
	require.Regexp(t, `^file_[0-9A-HJKMNP-TV-Z]{26}$`, got.Files[0].ID)
	require.Equal(t, filepath.Join(dir, got.Files[0].ID+".png"), got.Files[0].Path)
	require.Equal(t, "image/png", got.Files[0].MIME)
	require.Positive(t, got.Files[0].Size)
	require.Equal(t, "i1/m", got.Frapto.Target)
	require.FileExists(t, got.Files[0].Path)
}

func TestImageCommandErrors(t *testing.T) {
	toolsServe(t, toolsConfig)
	_, err := run(t, "", "image")
	require.Error(t, err)
	_, err = run(t, "", "image", "--size", "huge", "p")
	require.Error(t, err)
	_, err = run(t, "", "image", "--model", "nope/x", "p")
	require.Error(t, err)
	require.Contains(t, err.Error(), "404")
}

func TestImageDefaultsToCurrentDirectory(t *testing.T) {
	toolsServe(t, toolsConfig)
	wd := t.TempDir()
	t.Chdir(wd)
	out, err := run(t, "", "image", "p")
	require.NoError(t, err, out)
	id := fileIDRe.FindString(out)
	require.FileExists(t, filepath.Join(wd, id+".png"))
}

func TestSaveFileRefusesOverwriteAndSymlinks(t *testing.T) {
	const id = "file_0123456789ABCDEFGHJKMNPQRS"
	dir := t.TempDir()
	path, n, err := saveFile(dir, id, "image/png", strings.NewReader("one"))
	require.NoError(t, err)
	require.Equal(t, filepath.Join(dir, id+".png"), path)
	require.EqualValues(t, 3, n)

	// An existing file is never overwritten.
	_, _, err = saveFile(dir, id, "image/png", strings.NewReader("two"))
	require.Error(t, err)
	require.Contains(t, err.Error(), "already exists")
	b, _ := os.ReadFile(path)
	require.Equal(t, "one", string(b))

	if runtime.GOOS == "windows" {
		t.Skip("symlinks need privileges on windows")
	}
	// A symlink at the target name is not followed (not even a dangling one).
	victim := filepath.Join(t.TempDir(), "victim")
	require.NoError(t, os.WriteFile(victim, []byte("keep"), 0o600))
	d2 := t.TempDir()
	require.NoError(t, os.Symlink(victim, filepath.Join(d2, id+".mp4")))
	_, _, err = saveFile(d2, id, "video/mp4", strings.NewReader("pwned"))
	require.Error(t, err)
	b, _ = os.ReadFile(victim)
	require.Equal(t, "keep", string(b))
	d3 := t.TempDir()
	require.NoError(t, os.Symlink(filepath.Join(d3, "nowhere"), filepath.Join(d3, id+".webp")))
	_, _, err = saveFile(d3, id, "image/webp", strings.NewReader("x"))
	require.Error(t, err)
	require.NoFileExists(t, filepath.Join(d3, "nowhere"))

	// -o DIR that is itself a symlink is refused.
	real := t.TempDir()
	link := filepath.Join(t.TempDir(), "link")
	require.NoError(t, os.Symlink(real, link))
	_, _, err = saveFile(link, id, "image/png", strings.NewReader("x"))
	require.Error(t, err)
	require.Contains(t, err.Error(), "symbolic link")
	ents, _ := os.ReadDir(real)
	require.Empty(t, ents)

	// -o names a regular file, not a directory.
	f := filepath.Join(t.TempDir(), "afile")
	require.NoError(t, os.WriteFile(f, nil, 0o600))
	_, _, err = saveFile(f, id, "image/png", strings.NewReader("x"))
	require.Error(t, err)
}

func TestSaveFileNamesComeOnlyFromTheFileID(t *testing.T) {
	dir := t.TempDir()
	for _, bad := range []string{"../evil", "file_../x", "file_short", "", "/etc/passwd", "file_0123456789ABCDEFGHJKMNPQRSX", "file_0123456789abcdefghjkmnpqrs"} {
		_, _, err := saveFile(dir, bad, "image/png", strings.NewReader("x"))
		require.Error(t, err, bad)
	}
	ents, _ := os.ReadDir(dir)
	require.Empty(t, ents)

	// The extension is derived from the MIME only; unknown types are .bin.
	for mt, ext := range map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4",
		"text/html": ".bin", "image/png; charset=x": ".png", "../../x": ".bin", "": ".bin"} {
		p, _, err := saveFile(t.TempDir(), "file_0123456789ABCDEFGHJKMNPQRS", mt, strings.NewReader("x"))
		require.NoError(t, err, mt)
		require.Equal(t, ext, filepath.Ext(p), mt)
	}
}

func TestSaveFilePartialDownloadLeavesNothing(t *testing.T) {
	dir := t.TempDir()
	_, _, err := saveFile(dir, "file_0123456789ABCDEFGHJKMNPQRS", "video/mp4", io.MultiReader(strings.NewReader("part"), errReader{}))
	require.Error(t, err)
	ents, _ := os.ReadDir(dir)
	require.Empty(t, ents)
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestFileIDFromRelayURL(t *testing.T) {
	id, err := fileIDFromURL("/frapto/v1/files/file_0123456789ABCDEFGHJKMNPQRS")
	require.NoError(t, err)
	require.Equal(t, "file_0123456789ABCDEFGHJKMNPQRS", id)
	for _, bad := range []string{
		"https://evil.example/frapto/v1/files/file_0123456789ABCDEFGHJKMNPQRS",
		"//evil.example/frapto/v1/files/file_0123456789ABCDEFGHJKMNPQRS",
		"/frapto/v1/files/../../etc/passwd", "/frapto/v1/files/file_0123456789ABCDEFGHJKMNPQRS?x=1",
		"/frapto/v1/files/file_0123456789ABCDEFGHJKMNPQRS/extra", "", "file_0123456789ABCDEFGHJKMNPQRS",
	} {
		_, err := fileIDFromURL(bad)
		require.Error(t, err, bad)
	}
}

// A redirect from the relay must never carry the token to another host.
func TestDownloadDoesNotFollowRedirectsWithToken(t *testing.T) {
	var leaked atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		leaked.Add(1)
		_, _ = w.Write([]byte("stolen"))
	}))
	defer other.Close()
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/steal", http.StatusFound)
	}))
	defer relay.Close()
	c := newRelayClient(discovery.Info{BaseURL: relay.URL, Token: "frl_secret"})
	_, err := c.download(context.Background(), "file_0123456789ABCDEFGHJKMNPQRS", t.TempDir())
	require.Error(t, err)
	require.Zero(t, leaked.Load(), "the redirect target saw no request")
	require.NotContains(t, err.Error(), "frl_secret")
}

func TestToolErrorsNeverPrintTheToken(t *testing.T) {
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte("<html>proxy error</html>"))
	}))
	defer relay.Close()
	c := newRelayClient(discovery.Info{BaseURL: relay.URL, Token: "frl_secret"})
	err := c.doJSON(context.Background(), "POST", "/frapto/v1/search", map[string]string{"query": "my private query"}, nil)
	require.Error(t, err)
	require.NotContains(t, err.Error(), "frl_secret")
	require.NotContains(t, err.Error(), "my private query")
	require.NotContains(t, err.Error(), "proxy error", "a non-JSON body is not echoed")
}

func TestCleanTextStripsControlCharacters(t *testing.T) {
	require.Equal(t, "a[31mb c", cleanText("a\x1b[31mb\x00 c\u009b", 100), "control characters are dropped, printable ones kept")
	got := cleanText("title\x1b]0;pwn\x07\nnext", 100)
	require.Equal(t, "title]0;pwn next", got)
	require.NotContains(t, got, "\x1b")
	require.NotContains(t, got, "\x07")
	require.NotContains(t, got, "\n")
	require.Equal(t, "abc…", cleanText("abcdef", 3))
}

func TestVideoRequiresYesWhenNotTTY(t *testing.T) {
	_, info := toolsServe(t, toolsConfig)
	out, err := run(t, "", "video", "a cat")
	require.Error(t, err)
	require.Contains(t, err.Error(), "--yes")
	require.NotContains(t, out, "job_")
	require.Empty(t, jobsOnRelay(t, info), "no billing request was made")
	require.NotContains(t, err.Error(), "a cat")

	out, err = run(t, "y\n", "video", "a cat") // piping an answer does not make it interactive
	require.Error(t, err, out)
	require.Empty(t, jobsOnRelay(t, info))
}

func TestVideoSubmitsWithYesAndShowsEstimate(t *testing.T) {
	_, info := toolsServe(t, toolsConfig)
	out, err := run(t, "", "video", "--yes", "--duration", "5", "a cat")
	require.NoError(t, err, out)
	require.Contains(t, out, "estimated cost")
	require.Contains(t, out, "$0.6250")
	id := jobIDPat.FindString(out)
	require.NotEmpty(t, id, out)
	require.Len(t, jobsOnRelay(t, info), 1)
	require.NotContains(t, out, "a cat")
}

func TestVideoConfirmationPromptOnTTY(t *testing.T) {
	_, info := toolsServe(t, toolsConfig)
	old := stdinIsTerminal
	stdinIsTerminal = func(io.Reader) bool { return true }
	t.Cleanup(func() { stdinIsTerminal = old })

	out, err := run(t, "n\n", "video", "a cat")
	require.Error(t, err, out)
	require.Contains(t, out, "estimated cost")
	require.Empty(t, jobsOnRelay(t, info), "declined: nothing was submitted")

	out, err = run(t, "", "video", "a cat") // EOF is a no
	require.Error(t, err, out)
	require.Empty(t, jobsOnRelay(t, info))

	out, err = run(t, "y\n", "video", "a cat")
	require.NoError(t, err, out)
	require.Contains(t, out, "job_")
	require.Len(t, jobsOnRelay(t, info), 1)
}

func TestVideoDryRunBillsNothing(t *testing.T) {
	_, info := toolsServe(t, toolsConfig)
	out, err := run(t, "", "video", "--dry-run", "--duration", "7", "a cat")
	require.NoError(t, err, out)
	require.Contains(t, out, "$0.8750")
	require.Empty(t, jobsOnRelay(t, info))

	out, err = run(t, "", "--json", "video", "--dry-run", "a cat")
	require.NoError(t, err, out)
	var got struct {
		Estimate struct {
			EstCostUSD float64 `json:"est_cost_usd"`
			Known      bool    `json:"known"`
		} `json:"estimate"`
	}
	require.NoError(t, json.Unmarshal([]byte(out), &got), out)
	require.InDelta(t, 0.625, got.Estimate.EstCostUSD, 1e-9)
	require.True(t, got.Estimate.Known)
	require.Empty(t, jobsOnRelay(t, info))
}

func TestVideoRefusedByBudgetBeforeSubmit(t *testing.T) {
	cfg := strings.Replace(toolsConfig, "[defaults]", "[policy]\ndaily_budget_usd = 0.2\n\n[defaults]", 1)
	_, info := toolsServe(t, cfg)
	out, err := run(t, "", "video", "--yes", "a cat")
	require.Error(t, err, out)
	require.Contains(t, err.Error(), "daily_budget_exceeded")
	require.Empty(t, jobsOnRelay(t, info))
}

func TestVideoFlagValidation(t *testing.T) {
	toolsServe(t, toolsConfig)
	for name, args := range map[string][]string{
		"no prompt":        {"video", "--yes"},
		"zero duration":    {"video", "--yes", "--duration", "0", "p"},
		"bad aspect":       {"video", "--yes", "--aspect", "wide", "p"},
		"negative max":     {"video", "--yes", "--max-cost", "-1", "p"},
		"-o without wait":  {"video", "--yes", "-o", t.TempDir(), "p"},
		"max-cost refused": {"video", "--yes", "--max-cost", "0.01", "p"},
	} {
		_, err := run(t, "", args...)
		require.Error(t, err, name)
	}
}

func TestVideoWaitDownloads(t *testing.T) {
	fastPolling(t)
	toolsServe(t, toolsConfig)
	dir := filepath.Join(t.TempDir(), "vids")
	out, err := run(t, "", "video", "--yes", "--wait", "-o", dir, "a cat")
	require.NoError(t, err, out)
	id := fileIDRe.FindString(out)
	require.NotEmpty(t, id, out)
	b, err := os.ReadFile(filepath.Join(dir, id+".mp4"))
	require.NoError(t, err)
	require.Equal(t, "fake-mp4-body-16", string(b))
}

func TestJobWaitDownloads(t *testing.T) {
	fastPolling(t)
	toolsServe(t, toolsConfig)
	out, err := run(t, "", "--json", "video", "--yes", "a cat")
	require.NoError(t, err, out)
	var sub struct {
		JobID string `json:"job_id"`
	}
	require.NoError(t, json.Unmarshal([]byte(out), &sub), out)
	require.NotEmpty(t, sub.JobID)

	dir := t.TempDir()
	out, err = run(t, "", "job", "wait", sub.JobID, "-o", dir)
	require.NoError(t, err, out)
	id := fileIDRe.FindString(out)
	require.NotEmpty(t, id, out)
	b, err := os.ReadFile(filepath.Join(dir, id+".mp4"))
	require.NoError(t, err)
	require.Equal(t, "fake-mp4-body-16", string(b))

	// Waiting again re-downloads into the same directory: refused, not overwritten.
	_, err = run(t, "", "job", "wait", sub.JobID, "-o", dir)
	require.Error(t, err)
	require.Contains(t, err.Error(), "already exists")

	// --json: the final job plus the saved files.
	dir2 := t.TempDir()
	out, err = run(t, "", "--json", "job", "wait", sub.JobID, "-o", dir2)
	require.NoError(t, err, out)
	var got struct {
		Job struct {
			ID    string `json:"id"`
			State string `json:"state"`
		} `json:"job"`
		Files []struct {
			ID   string `json:"id"`
			Path string `json:"path"`
			MIME string `json:"mime"`
		} `json:"files"`
	}
	require.NoError(t, json.Unmarshal([]byte(out), &got), out)
	require.Equal(t, sub.JobID, got.Job.ID)
	require.Equal(t, "succeeded", got.Job.State)
	require.Len(t, got.Files, 1)
	require.Equal(t, "video/mp4", got.Files[0].MIME)
	require.FileExists(t, got.Files[0].Path)
}

func TestJobWaitFailedJobExitsNonZero(t *testing.T) {
	fastPolling(t)
	cfg := strings.Replace(toolsConfig, `poll_script = ["running:0.5", "succeeded"]`, `poll_script = ["running:0.5", "failed"]`, 1)
	toolsServe(t, cfg)
	out, err := run(t, "", "--json", "video", "--yes", "a cat")
	require.NoError(t, err, out)
	id := jobIDPat.FindString(out)
	out, err = run(t, "", "job", "wait", id)
	require.Error(t, err, out)
	require.Contains(t, err.Error(), "failed")

	out, err = run(t, "", "--json", "job", "wait", id)
	require.Error(t, err, out)
	require.True(t, IsSilent(err), "the JSON on stdout already says why")
	var got map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &got), out)
	require.Equal(t, "failed", got["job"].(map[string]any)["state"])
}

func TestJobGetListCancel(t *testing.T) {
	cfg := strings.Replace(toolsConfig, `poll_script = ["running:0.5", "succeeded"]`, `poll_script = ["running:0.5"]`, 1)
	toolsServe(t, cfg)
	var ids []string
	for i := 0; i < 2; i++ {
		out, err := run(t, "", "video", "--yes", "p")
		require.NoError(t, err, out)
		ids = append(ids, jobIDPat.FindString(out))
	}

	out, err := run(t, "", "job", "get", ids[0])
	require.NoError(t, err, out)
	require.Contains(t, out, ids[0])
	require.Contains(t, out, "v1/m")

	out, err = run(t, "", "--json", "job", "get", ids[0])
	require.NoError(t, err)
	var j map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &j), out)
	require.Equal(t, ids[0], j["id"])

	out, err = run(t, "", "job", "list")
	require.NoError(t, err, out)
	require.Contains(t, out, ids[0])
	require.Contains(t, out, ids[1])

	out, err = run(t, "", "job", "cancel", ids[0])
	require.NoError(t, err, out)
	require.Contains(t, out, "canceled")

	out, err = run(t, "", "--json", "job", "list", "--state", "canceled")
	require.NoError(t, err, out)
	var list []map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &list), out)
	require.Len(t, list, 1)
	require.Equal(t, ids[0], list[0]["id"])

	out, err = run(t, "", "job", "list", "--state", "failed")
	require.NoError(t, err, out)
	require.NotContains(t, out, ids[0])

	_, err = run(t, "", "job", "list", "--state", "bogus")
	require.Error(t, err)
	for _, args := range [][]string{{"job", "get", "bogus"}, {"job", "cancel", "../x"}, {"job", "wait", "job_x"}, {"job", "get", "job_01HZZZZZZZZZZZZZZZZZZZZZZZ"}} {
		_, err = run(t, "", args...)
		require.Error(t, err, args)
	}
}

func TestProviderAddToolTypes(t *testing.T) {
	d := home(t)
	want := map[string]struct{ category, baseURL string }{
		"tavily":       {"search", "https://api.tavily.com"},
		"brave":        {"search", "https://api.search.brave.com"},
		"serper":       {"search", "https://google.serper.dev"},
		"openai-image": {"image", "https://api.openai.com"},
		"bfl":          {"image", "https://api.bfl.ai"},
		"stability":    {"image", "https://api.stability.ai"},
		"imagen":       {"image", "https://generativelanguage.googleapis.com"},
		"luma":         {"video", "https://api.lumalabs.ai"},
		"veo":          {"video", "https://generativelanguage.googleapis.com"},
	}
	for typ := range want {
		out, err := run(t, "", "provider", "add", typ, "--key", typ+"-key")
		require.NoError(t, err, out)
	}
	c, err := config.Load(d.ConfigFile())
	require.NoError(t, err)
	for typ, w := range want {
		p, ok := c.Provider(typ)
		require.True(t, ok, typ)
		require.Equal(t, w.category, p.Category, typ)
		require.Equal(t, w.baseURL, p.BaseURL, typ)
		require.Equal(t, []string{"keychain:" + typ + "-key"}, p.Keys)
	}
	out, err := run(t, "", "--json", "provider", "list")
	require.NoError(t, err)
	require.Contains(t, out, `"category": "search"`)

	// A custom id and base URL are honoured.
	_, err = run(t, "", "provider", "add", "tavily", "--id", "tv2", "--base-url", "https://proxy.example/tavily")
	require.NoError(t, err)
	c, err = config.Load(d.ConfigFile())
	require.NoError(t, err)
	p, _ := c.Provider("tv2")
	require.Equal(t, "https://proxy.example/tavily", p.BaseURL)
}

func TestProviderAddFakeCategoryAndMismatch(t *testing.T) {
	d := home(t)
	_, err := run(t, "", "provider", "add", "fake", "--id", "fs", "--category", "search")
	require.NoError(t, err)
	c, err := config.Load(d.ConfigFile())
	require.NoError(t, err)
	p, _ := c.Provider("fs")
	require.Equal(t, "search", p.Category)

	// A category that contradicts the type is rejected and the config is untouched.
	before, _ := os.ReadFile(d.ConfigFile())
	_, err = run(t, "", "provider", "add", "tavily", "--category", "image")
	require.Error(t, err)
	after, _ := os.ReadFile(d.ConfigFile())
	require.Equal(t, string(before), string(after))
	_, err = run(t, "", "provider", "add", "tavily", "--category", "nonsense")
	require.Error(t, err)
}

func TestUsageIncludesTools(t *testing.T) {
	d := home(t)
	seedDB(t, d)
	db, err := openDB(d)
	require.NoError(t, err)
	require.NoError(t, db.AddToolUsage(context.Background(), time.Now().UTC(), "tavily", "tavily", 0.0125))
	require.NoError(t, db.AddToolUsage(context.Background(), time.Now().UTC(), "veo", "veo-3", 0.5))
	require.NoError(t, db.Close())

	// Without a relay: read from the database.
	out, err := run(t, "", "usage")
	require.NoError(t, err, out)
	require.Contains(t, out, "tools")
	require.Contains(t, out, "tavily")
	require.Contains(t, out, "veo/veo-3")
	require.Contains(t, out, "tool total  $0.5125")
	require.Contains(t, out, "total  in ", "the token section is still there")

	out, err = run(t, "", "--json", "usage")
	require.NoError(t, err)
	var rows []struct {
		Provider string  `json:"provider"`
		CostUSD  float64 `json:"cost_usd"`
		Tool     bool    `json:"tool"`
	}
	require.NoError(t, json.Unmarshal([]byte(out), &rows), out)
	var tools int
	for _, r := range rows {
		if r.Tool {
			tools++
			require.Contains(t, []string{"tavily", "veo"}, r.Provider)
		}
	}
	require.Equal(t, 2, tools)

	// With a relay running: same through the admin API.
	startServe(t, d)
	out, err = run(t, "", "usage")
	require.NoError(t, err, out)
	require.Contains(t, out, "tool total  $0.5125")
}

func TestDoctorChecksToolProviderKeysOnly(t *testing.T) {
	d := home(t)
	// An upstream call would hit this listener; there must be none.
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer upstream.Close()
	cfg := toolsConfig + `
[[providers]]
id = "tv"
type = "tavily"
base_url = "` + upstream.URL + `"
keys = ["env:FRAPTO_TEST_TAVILY_KEY"]

[[providers]]
id = "br"
type = "brave"
base_url = "` + upstream.URL + `"
keys = ["env:FRAPTO_TEST_MISSING_KEY"]

[[providers]]
id = "lu"
type = "luma"
base_url = "` + upstream.URL + `"
`
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(cfg), 0o600))
	t.Setenv("FRAPTO_TEST_TAVILY_KEY", "tvly-secret-value")
	t.Setenv("FRAPTO_TEST_MISSING_KEY", "")

	checks := runDoctor(context.Background(), d)
	byName := map[string]check{}
	for _, c := range checks {
		byName[c.Name] = c
	}
	require.Equal(t, checkOK, byName["provider tv"].Status, "%+v", byName["provider tv"])
	require.Equal(t, checkFail, byName["provider br"].Status)
	require.Contains(t, byName["provider br"].Detail, "FRAPTO_TEST_MISSING_KEY")
	require.Equal(t, checkWarn, byName["provider lu"].Status, "a real tool provider without a key is suspicious")
	require.Equal(t, checkOK, byName["provider s1"].Status, "a keyless fake tool provider is fine")
	for _, c := range checks {
		require.NotContains(t, c.Detail, "tvly-secret-value")
		require.NotContains(t, c.Detail, upstream.URL, "no upstream URL")
	}
	require.Zero(t, hits.Load())
}

func TestCleanTextDropsFormatCharacters(t *testing.T) {
	// U+202E (right-to-left override), U+200B (zero-width space), U+FEFF.
	got := cleanText("ab\u202ecd\u200bef\ufeffgh", 100)
	require.Equal(t, "abcdefgh", got)
}

// stubRelay serves a relay that answers /frapto/v1/videos:estimate with est and
// records whether a submit arrived.
func stubRelay(t *testing.T, est string, submits *atomic.Int32) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/admin/v1/health":
			_, _ = w.Write([]byte(`{}`))
		case "/frapto/v1/videos:estimate":
			_, _ = w.Write([]byte(est))
		case "/frapto/v1/videos":
			submits.Add(1)
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"job_id":"job_00000000000000000000000001","state":"queued","frapto":{"target":"x/m"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	home(t)
	t.Setenv("FRAPTO_RELAY_URL", srv.URL)
	t.Setenv("FRAPTO_RELAY_TOKEN", "frl_stub")
}

func TestVideoAllExcludedEstimateIsARefusal(t *testing.T) {
	var submits atomic.Int32
	stubRelay(t, `{"est_cost_usd":0,"known":true,"safety_margin":1.25,"targets":[{"target":"a/m","est_cost_usd":0.6,"known":true,"duration_sec":5,"excluded":"daily_budget_exceeded"}]}`, &submits)
	for _, args := range [][]string{{"video", "--yes", "p"}, {"video", "--dry-run", "p"}} {
		out, err := run(t, "", args...)
		require.Error(t, err, out)
		require.Contains(t, err.Error(), "daily_budget_exceeded")
		require.NotContains(t, out, "$0.0000")
	}
	stubRelay(t, `{"est_cost_usd":0,"known":true,"targets":[]}`, &submits)
	out, err := run(t, "", "video", "--yes", "p")
	require.Error(t, err, out)
	require.NotContains(t, out, "$0.0000")
	require.Zero(t, submits.Load(), "nothing was submitted")
}

func TestVideoWaitReportsJobIDOnStderrBeforeWaiting(t *testing.T) {
	var submits atomic.Int32
	// The stub never answers job polls with a final state: the wait is cut short.
	stubRelay(t, `{"est_cost_usd":0.6,"known":true,"safety_margin":1.25,"targets":[{"target":"x/m","est_cost_usd":0.6,"known":true,"duration_sec":5}]}`, &submits)
	for _, args := range [][]string{{"video", "--yes", "--wait", "p"}, {"--json", "video", "--yes", "--wait", "p"}} {
		var out, errOut bytes.Buffer
		cmd := NewRootCmd()
		cmd.SetOut(&out)
		cmd.SetErr(&errOut)
		cmd.SetIn(strings.NewReader(""))
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		cmd.SetArgs(args)
		_ = cmd.ExecuteContext(ctx) // job polls 404 until the context ends
		cancel()
		require.Contains(t, errOut.String(), "submitted job_00000000000000000000000001", args)
		require.NotContains(t, out.String(), "submitted", "stdout stays clean for --json")
	}
}
