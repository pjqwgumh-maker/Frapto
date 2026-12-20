// SPDX-License-Identifier: Apache-2.0

//go:build e2e

package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/require"
)

// adminSecret is the only key value the admin e2e tests use. It must never
// leave the test except through POST /admin/v1/keys.
const adminSecret = "sk-e2e-demo-VALUE-0123456789"

// adminStartConfig is what a user has before the first admin call: a server
// section and nothing else.
const adminStartConfig = `version = 1

[server]
listen = "127.0.0.1:0"
`

// wire records every byte the test received from the relay (HTTP bodies and
// headers, WebSocket frames) so a test can search them all.
type wire struct {
	mu   sync.Mutex
	seen [][]byte
}

func (w *wire) add(b []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.seen = append(w.seen, append([]byte(nil), b...))
}

func (w *wire) all() []byte {
	w.mu.Lock()
	defer w.mu.Unlock()
	return bytes.Join(w.seen, []byte("\n"))
}

// admin talks to a relay only through net/http and WebSocket: no CLI, no GUI.
type admin struct {
	r    *relay
	wire *wire
}

func newAdmin(r *relay) *admin { return &admin{r: r, wire: &wire{}} }

func (a *admin) url(path string) string { return strings.TrimRight(a.r.info.BaseURL, "/") + path }

// do sends one request with the Relay token. headers are "Name: value" pairs.
func (a *admin) do(t *testing.T, method, path, body string, headers ...string) (*http.Response, []byte) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, a.url(path), rd)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+a.r.info.Token)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, h := range headers {
		k, v, _ := strings.Cut(h, ": ")
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	hdr, _ := json.Marshal(resp.Header)
	a.wire.add(hdr)
	a.wire.add(b)
	return resp, b
}

func (a *admin) expect(t *testing.T, status int, method, path, body string, headers ...string) (*http.Response, map[string]any) {
	t.Helper()
	resp, b := a.do(t, method, path, body, headers...)
	require.Equal(t, status, resp.StatusCode, "%s %s: %s", method, path, b)
	if len(b) == 0 || !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/json") {
		return resp, nil
	}
	return resp, decode(t, b)
}

// socket is a WebSocket to /admin/v1/events with every frame recorded.
type socket struct {
	conn   *websocket.Conn
	mu     sync.Mutex
	frames []frame
	wake   chan struct{}
	closed chan websocket.CloseError
	cancel context.CancelFunc
}

type frame struct {
	Seq  uint64          `json:"seq"`
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

// dataMap decodes the frame's data member.
func (f frame) dataMap(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	require.NoError(t, json.Unmarshal(f.Data, &m), string(f.Data))
	return m
}

// connect opens the event stream the way a browser does: the token travels in
// the subprotocol, never in the URL.
func (a *admin) connect(t *testing.T) *socket {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	conn, resp, err := websocket.Dial(ctx, a.url("/admin/v1/events"), &websocket.DialOptions{
		Subprotocols: []string{"frapto.v1", "frapto.token." + a.r.info.Token},
	})
	require.NoError(t, err)
	require.Equal(t, "frapto.v1", conn.Subprotocol(), "the server must select frapto.v1 only")
	require.Equal(t, "frapto.v1", resp.Header.Get("Sec-WebSocket-Protocol"), "the token must not be echoed")
	conn.SetReadLimit(1 << 20)
	s := &socket{conn: conn, wake: make(chan struct{}, 1), closed: make(chan websocket.CloseError, 1), cancel: cancel}
	t.Cleanup(func() { cancel(); _ = conn.CloseNow() })
	go func() {
		for {
			_, b, err := conn.Read(ctx)
			if err != nil {
				var ce websocket.CloseError
				if errors.As(err, &ce) {
					s.closed <- ce
				}
				return
			}
			a.wire.add(b)
			var f frame
			if json.Unmarshal(b, &f) == nil {
				s.mu.Lock()
				s.frames = append(s.frames, f)
				s.mu.Unlock()
				select {
				case s.wake <- struct{}{}:
				default:
				}
			}
		}
	}()
	return s
}

// find waits for a frame of the given type that satisfies match (all frames
// received so far are searched, in order).
func (s *socket) find(t *testing.T, typ string, within time.Duration, match func(m map[string]any) bool) frame {
	t.Helper()
	deadline := time.After(within)
	for {
		for _, f := range s.snapshot() {
			if f.Type != typ {
				continue
			}
			if match == nil || match(f.dataMap(t)) {
				return f
			}
		}
		select {
		case <-s.wake:
		case <-deadline:
			t.Fatalf("no %s event within %s; got %v", typ, within, s.types())
			return frame{}
		}
	}
}

func (s *socket) snapshot() []frame {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]frame(nil), s.frames...)
}

func (s *socket) types() []string {
	var out []string
	for _, f := range s.snapshot() {
		out = append(out, f.Type)
	}
	return out
}

func (s *socket) count(t *testing.T, typ string, match func(m map[string]any) bool) int {
	t.Helper()
	n := 0
	for _, f := range s.snapshot() {
		if f.Type == typ && (match == nil || match(f.dataMap(t))) {
			n++
		}
	}
	return n
}

const chatBody = `{"model":"main","messages":[{"role":"user","content":"hi"}]}`

// flow is what runAdminFlow learned, for tests that look further than the flow.
type flow struct {
	keyID     string
	requestID string
	sock      *socket
}

// runAdminFlow is spec §13 Phase 2 done without a terminal or a GUI: register a
// key, create two providers and a route, send a test chat and watch the
// fallback, all through the admin API.
func runAdminFlow(t *testing.T, a *admin) flow {
	t.Helper()

	// (1) The relay starts with a server section only; watch its events.
	_, cfg := a.expect(t, 200, "GET", "/admin/v1/config", "")
	require.Empty(t, cfg["config"].(map[string]any)["providers"])
	sock := a.connect(t)
	sock.find(t, "hello", 5*time.Second, nil)

	// (2) Store the key. The value is accepted once and never comes back.
	resp, key := a.expect(t, 201, "POST", "/admin/v1/keys", `{"name":"demo","value":"`+adminSecret+`"}`)
	keyID := key["id"].(string)
	require.Equal(t, "/admin/v1/keys/"+keyID, resp.Header.Get("Location"))
	require.Equal(t, "keychain:demo", key["ref"])
	require.Equal(t, "…6789", key["masked"])
	require.Equal(t, "file", key["backend"], "FRAPTO_SECRETS_BACKEND=file keeps the key in secrets.toml")

	// (3) Two providers that share the key. "bad" answers 429, "good" succeeds.
	a.expect(t, 201, "POST", "/admin/v1/providers",
		`{"id":"bad","type":"fake","keys":["keychain:demo"],"fake":{"script":["429"],"models":["m"]}}`)
	a.expect(t, 201, "POST", "/admin/v1/providers",
		`{"id":"good","type":"fake","keys":["keychain:demo"],"fake":{"script":["ok"],"models":["m"]}}`)

	// (4) Test the provider: the key is resolved and the provider is called.
	_, probe := a.expect(t, 200, "POST", "/admin/v1/providers/good:test", "")
	require.Equal(t, true, probe["ok"], probe)

	// (5) A route that tries bad/m first, then good/m.
	a.expect(t, 201, "POST", "/admin/v1/routes", `{"name":"main","targets":[{"model":"bad/m"},{"model":"good/m"}]}`)

	// (6) Make it the default chat route with a whole-document PUT. A stale
	// ETag is refused (412) and a missing If-Match is refused (428).
	resp, cfg = a.expect(t, 200, "GET", "/admin/v1/config", "")
	etag := resp.Header.Get("ETag")
	require.NotEmpty(t, etag)
	doc := cfg["config"].(map[string]any)
	doc["defaults"] = map[string]any{"chat": "main"}
	body, err := json.Marshal(doc)
	require.NoError(t, err)
	resp, put := a.expect(t, 200, "PUT", "/admin/v1/config", string(body), "If-Match: "+etag)
	require.NotEqual(t, etag, resp.Header.Get("ETag"))
	require.Equal(t, true, put["changed"])
	a.expect(t, 412, "PUT", "/admin/v1/config", string(body), "If-Match: "+etag)
	a.expect(t, 428, "PUT", "/admin/v1/config", string(body))

	// (7) The test chat falls back from bad/m to good/m.
	resp, b := a.do(t, "POST", "/v1/chat/completions", chatBody)
	require.Equal(t, 200, resp.StatusCode, string(b))
	rid := resp.Header.Get("X-Frapto-Request-Id")
	require.NotEmpty(t, rid)
	require.Equal(t, "bad:rate_limited", resp.Header.Get("X-Frapto-Fallback-Reason"))
	require.Equal(t, "good/m", resp.Header.Get("X-Frapto-Target"))

	// (8) The event stream announces the request; the log shows both attempts.
	sock.find(t, "request.completed", 5*time.Second, func(m map[string]any) bool { return m["id"] == rid })
	_, entry := a.expect(t, 200, "GET", "/admin/v1/logs/"+rid, "")
	attempts := entry["attempts"].([]any)
	require.Len(t, attempts, 2, entry)
	first, second := attempts[0].(map[string]any), attempts[1].(map[string]any)
	require.Equal(t, "bad/m", first["target"])
	require.Equal(t, "rate_limited", first["class"])
	require.Equal(t, "demo", first["key_name"])
	require.Equal(t, "good/m", second["target"])
	require.Empty(t, second["class"], "the second attempt succeeded")
	require.Equal(t, "demo", second["key_name"])

	// (9) The 429 put bad's copy of the key into cooldown; the monitor says so
	// within a few seconds.
	sock.find(t, "key.state_changed", 3*time.Second, func(m map[string]any) bool {
		return m["provider_id"] == "bad" && m["name"] == "demo" && m["to"] == "cooling"
	})

	// (10) Disable the key: it is not used at all (it is the only key, so the
	// request fails and the log says why). Enable it and the chat works again.
	a.expect(t, 200, "POST", "/admin/v1/keys/"+keyID+":disable", "")
	resp, b = a.do(t, "POST", "/v1/chat/completions", chatBody)
	require.Equal(t, 503, resp.StatusCode, string(b))
	rid2 := resp.Header.Get("X-Frapto-Request-Id")
	require.NotEmpty(t, rid2)
	sock.find(t, "request.completed", 5*time.Second, func(m map[string]any) bool { return m["id"] == rid2 })
	_, entry = a.expect(t, 200, "GET", "/admin/v1/logs/"+rid2, "")
	attempts = entry["attempts"].([]any)
	require.Len(t, attempts, 2, entry)
	for _, at := range attempts {
		require.Equal(t, "key_disabled", at.(map[string]any)["class"])
	}
	sock.find(t, "key.state_changed", 3*time.Second, func(m map[string]any) bool {
		return m["provider_id"] == "good" && m["to"] == "disabled"
	})
	a.expect(t, 200, "POST", "/admin/v1/keys/"+keyID+":enable", "")
	resp, b = a.do(t, "POST", "/v1/chat/completions", chatBody)
	require.Equal(t, 200, resp.StatusCode, string(b))

	// (11) Deep health: good is fine, bad has no usable key.
	_, health := a.expect(t, 200, "GET", "/admin/v1/health?deep=true", "")
	status := map[string]any{}
	for _, p := range health["providers"].([]any) {
		pm := p.(map[string]any)
		status[pm["id"].(string)] = pm["status"]
	}
	require.Equal(t, map[string]any{"good": "ok", "bad": "down"}, status, health)
	require.EqualValues(t, 1, health["events"].(map[string]any)["subscribers"])
	require.Equal(t, true, health["config"].(map[string]any)["in_sync"])

	return flow{keyID: keyID, requestID: rid, sock: sock}
}

func TestE2EAdminOnlyFlow(t *testing.T) {
	r := startRelay(t, adminStartConfig, "FRAPTO_SECRETS_BACKEND=file")
	runAdminFlow(t, newAdmin(r))
}

// TestE2ENoKeyValueAnywhere: the key value goes in once and then appears in no
// response, frame, output, database or config file.
func TestE2ENoKeyValueAnywhere(t *testing.T) {
	r := startRelay(t, adminStartConfig, "FRAPTO_SECRETS_BACKEND=file")
	a := newAdmin(r)
	runAdminFlow(t, a)
	// A few more reads that could carry it.
	for _, p := range []string{"/admin/v1/keys", "/admin/v1/providers", "/admin/v1/config?view=assistant", "/admin/v1/logs", "/admin/v1/usage"} {
		a.expect(t, 200, "GET", p, "")
	}
	a.expect(t, 200, "POST", "/admin/v1/config:validate", `{"patch":[{"op":"add","path":"/defaults/chat","value":"main"}]}`)
	a.expect(t, 200, "POST", "/admin/v1/config:diff", `{"patch":[{"op":"add","path":"/defaults/chat","value":"main"}]}`)

	// Stop the relay so the database is flushed and checkpointed.
	require.NoError(t, r.cmd.Process.Signal(syscall.SIGTERM))
	select {
	case <-r.exited:
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not exit")
	}

	secret := []byte(adminSecret)
	require.NotContains(t, string(a.wire.all()), adminSecret, "an HTTP response or WebSocket frame")
	require.NotContains(t, r.out.String(), adminSecret, "relay stdout/stderr")
	files := 0
	var stored bool
	require.NoError(t, filepath.Walk(r.home, func(p string, info os.FileInfo, err error) error {
		require.NoError(t, err)
		if info.IsDir() {
			return nil
		}
		b, err := os.ReadFile(p)
		require.NoError(t, err)
		if filepath.Base(p) == "secrets.toml" {
			// FRAPTO_SECRETS_BACKEND=file keeps the value here by design.
			if runtime.GOOS != "windows" {
				require.Equal(t, os.FileMode(0o600), info.Mode().Perm(), "secrets.toml must be 0600")
			}
			stored = bytes.Contains(b, secret)
			return nil
		}
		files++
		require.False(t, bytes.Contains(b, secret), "%s contains the key value", p)
		return nil
	}))
	require.True(t, stored, "the value should be in secrets.toml")
	require.Greater(t, files, 3, "config.toml, config.toml.bak, relay.db and more should have been scanned")
	for _, name := range []string{"config.toml", "config.toml.bak", "relay.db"} {
		var found bool
		_ = filepath.Walk(r.home, func(p string, info os.FileInfo, err error) error {
			if err == nil && filepath.Base(p) == name {
				found = true
			}
			return nil
		})
		require.True(t, found, "%s was not scanned", name)
	}
}

// TestE2EConfigWriteTriggersSingleReload: one API write is one reload (the
// file watcher that fires afterwards is a no-op), and a bad hand edit is one
// failed reload that leaves the old config running.
func TestE2EConfigWriteTriggersSingleReload(t *testing.T) {
	r := startRelay(t, config)
	a := newAdmin(r)
	sock := a.connect(t)
	sock.find(t, "hello", 5*time.Second, nil)

	resp, cfg := a.expect(t, 200, "GET", "/admin/v1/config", "")
	doc := cfg["config"].(map[string]any)
	doc["routes"] = append(doc["routes"].([]any), map[string]any{"name": "extra", "targets": []any{map[string]any{"model": "b/m"}}})
	body, err := json.Marshal(doc)
	require.NoError(t, err)
	a.expect(t, 200, "PUT", "/admin/v1/config", string(body), "If-Match: "+resp.Header.Get("ETag"))

	isAPI := func(m map[string]any) bool { return m["source"] == "api" }
	ev := sock.find(t, "config.reloaded", 5*time.Second, isAPI)
	require.Equal(t, true, ev.dataMap(t)["ok"])
	time.Sleep(2 * time.Second) // let the file watcher fire; it must not reload again
	require.Equal(t, 1, sock.count(t, "config.reloaded", nil), sock.types())
	_, routes := a.expect(t, 200, "GET", "/admin/v1/routes/extra", "")
	require.NotNil(t, routes["route"])

	// A hand edit that is not valid TOML: one failed reload, old config kept.
	path := filepath.Join(r.home, "config", "config.toml")
	require.NoError(t, os.WriteFile(path, []byte("version = 1\n[[providers\n"), 0o600))
	bad := sock.find(t, "config.reloaded", 5*time.Second, func(m map[string]any) bool { return m["ok"] == false })
	require.Equal(t, "file", bad.dataMap(t)["source"])
	time.Sleep(2 * time.Second)
	require.Equal(t, 1, sock.count(t, "config.reloaded", func(m map[string]any) bool { return m["ok"] == false }), "the same bad file must be announced once")
	resp2, b := a.do(t, "POST", "/v1/chat/completions", `{"model":"extra","messages":[{"role":"user","content":"hi"}]}`)
	require.Equal(t, 200, resp2.StatusCode, "the old config keeps running: %s", b)
}

func TestE2EForeignOriginAndTauriOrigin(t *testing.T) {
	r := startRelay(t, config)
	a := newAdmin(r)

	for _, origin := range []string{"tauri://localhost", "http://tauri.localhost"} {
		resp, _ := a.expect(t, 200, "GET", "/admin/v1/config", "", "Origin: "+origin)
		require.Equal(t, origin, resp.Header.Get("Access-Control-Allow-Origin"))
		require.Contains(t, resp.Header.Get("Access-Control-Expose-Headers"), "ETag")
	}
	// The browser's preflight for PUT with If-Match carries no token.
	req, err := http.NewRequest(http.MethodOptions, a.url("/admin/v1/config"), nil)
	require.NoError(t, err)
	req.Header.Set("Origin", "tauri://localhost")
	req.Header.Set("Access-Control-Request-Method", "PUT")
	req.Header.Set("Access-Control-Request-Headers", "if-match, content-type, authorization")
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	_ = resp.Body.Close()
	require.Less(t, resp.StatusCode, 300)
	require.Contains(t, resp.Header.Get("Access-Control-Allow-Headers"), "If-Match")
	require.Contains(t, resp.Header.Get("Access-Control-Allow-Methods"), "PUT")

	// Any other origin is refused, with or without a token, on REST and on the
	// WebSocket.
	_, b := a.expect(t, 403, "GET", "/admin/v1/config", "", "Origin: https://evil.example")
	require.Equal(t, "forbidden_origin", b["error"].(map[string]any)["type"])
	_, wresp, err := websocket.Dial(context.Background(), a.url("/admin/v1/events"), &websocket.DialOptions{
		Subprotocols: []string{"frapto.v1", "frapto.token." + r.info.Token},
		HTTPHeader:   http.Header{"Origin": {"https://evil.example"}},
	})
	require.Error(t, err)
	require.NotNil(t, wresp)
	require.Equal(t, 403, wresp.StatusCode)

	// The Tauri origin may open the stream.
	conn, _, err := websocket.Dial(context.Background(), a.url("/admin/v1/events"), &websocket.DialOptions{
		Subprotocols: []string{"frapto.v1", "frapto.token." + r.info.Token},
		HTTPHeader:   http.Header{"Origin": {"tauri://localhost"}},
	})
	require.NoError(t, err)
	_ = conn.CloseNow()
}

func TestE2EWebSocketTokenNotAcceptedInQuery(t *testing.T) {
	r := startRelay(t, config)
	a := newAdmin(r)
	_, resp, err := websocket.Dial(context.Background(), a.url("/admin/v1/events?token="+r.info.Token), nil)
	require.Error(t, err)
	require.NotNil(t, resp)
	require.Equal(t, 401, resp.StatusCode)
	_, resp, err = websocket.Dial(context.Background(), a.url("/admin/v1/events?token="+r.info.Token),
		&websocket.DialOptions{Subprotocols: []string{"frapto.v1"}})
	require.Error(t, err)
	require.NotNil(t, resp)
	require.Equal(t, 401, resp.StatusCode)
	// The Authorization header works for clients that can send it.
	conn, _, err := websocket.Dial(context.Background(), a.url("/admin/v1/events"), &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + r.info.Token}}, Subprotocols: []string{"frapto.v1"},
	})
	require.NoError(t, err)
	_ = conn.CloseNow()
}

func TestE2ETokenRotationClosesWebSocket(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the running relay cannot reload its token on Windows")
	}
	r := startRelay(t, config)
	a := newAdmin(r)
	sock := a.connect(t)
	sock.find(t, "hello", 5*time.Second, nil)
	oldToken := r.info.Token

	cmd := exec.Command(r.bin, "token", "rotate")
	cmd.Env = append(os.Environ(), "FRAPTO_HOME="+r.home)
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, string(out))

	select {
	case ce := <-sock.closed:
		require.Equal(t, websocket.StatusPolicyViolation, ce.Code)
		require.Contains(t, ce.Reason, "token rotated")
	case <-time.After(5 * time.Second):
		t.Fatal("the socket was not closed after the token rotated")
	}
	req, err := http.NewRequest("GET", a.url("/admin/v1/config"), nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+oldToken)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	_ = resp.Body.Close()
	require.Equal(t, 401, resp.StatusCode, "the old token must stop working")
}

// adminDocsPath is docs/admin-api.md seen from relay/test/e2e.
const adminDocsPath = "../../../docs/admin-api.md"

// TestE2EAdminDocsCurlFlow runs the bash blocks of docs/admin-api.md, verbatim
// and in order, against the fake config the document ships.
func TestE2EAdminDocsCurlFlow(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the documented flow is a bash script")
	}
	for _, tool := range []string{"bash", "curl", "jq"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}
	doc, err := os.ReadFile(adminDocsPath)
	require.NoError(t, err)
	m := docsConfigRe.FindSubmatch(doc)
	require.NotNil(t, m, "docs/admin-api.md has no <!-- e2e:config --> toml block")
	blocks := docsBashRe.FindAllSubmatch(doc, -1)
	require.NotEmpty(t, blocks, "docs/admin-api.md has no bash blocks")

	var script bytes.Buffer
	script.WriteString("set -euo pipefail\n")
	for _, b := range blocks {
		script.Write(b[1])
		script.WriteString("\n")
	}

	r := startRelay(t, string(m[1]), "FRAPTO_SECRETS_BACKEND=file")
	runDir := filepath.Dir(r.json) // the examples read ./relay.json
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "bash", "-c", script.String())
	cmd.WaitDelay = 2 * time.Second
	cmd.Dir = runDir
	cmd.Env = append(os.Environ(), "FRAPTO_HOME="+r.home,
		"NO_PROXY=127.0.0.1,localhost", "no_proxy=127.0.0.1,localhost",
		"http_proxy=", "HTTP_PROXY=", "https_proxy=", "HTTPS_PROXY=", "all_proxy=", "ALL_PROXY=")
	out, err := cmd.CombinedOutput()
	require.NoError(t, ctx.Err(), "the documented flow did not finish in 90s\n%s", out)
	require.NoError(t, err, "the documented curl flow failed:\n%s", out)
	require.NotContains(t, string(out), r.info.Token, "the token must not be echoed by the examples")
	require.NotRegexp(t, regexp.MustCompile(`sk-[A-Za-z0-9]{12,}`), string(out))
}

const commentedConfig = `# my hand-written config: comments and all
version = 1

[server]
listen = "127.0.0.1:0"  # any free port

# the provider I started with
[[providers]]
id = "a"
type = "fake"
[providers.fake]
script = ["ok"]
`

// TestE2EHandEditedConfigStillWorksWithCLI: a user who edits config.toml by
// hand keeps working: serve starts on it, `provider add` and `route set` (now on
// config.EditFile) change it, and the running relay picks the change up. Those
// CLI edits re-encode the file, so they drop the comments; they say so and keep
// the previous file as config.toml.bak.
func TestE2EHandEditedConfigStillWorksWithCLI(t *testing.T) {
	r := startRelay(t, commentedConfig)
	run := func(args ...string) string {
		cmd := exec.Command(r.bin, args...)
		cmd.Env = append(os.Environ(), "FRAPTO_HOME="+r.home)
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, string(out))
		return string(out)
	}
	out := run("provider", "add", "fake", "--id", "b")
	require.Contains(t, out, "comments in config.toml are not preserved", "the CLI must warn that it drops comments")
	path := filepath.Join(r.home, "config", "config.toml")
	bak, err := os.ReadFile(path + ".bak")
	require.NoError(t, err)
	require.Contains(t, string(bak), "# my hand-written config", "the previous version is kept in .bak (one generation)")
	run("route", "set", "fast", "a/m", "b/m")
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	require.Contains(t, string(b), `name = "fast"`)
	require.NotContains(t, string(b), "# my hand-written config", "a CLI edit re-encodes the file")

	// The running relay picks the edit up through its file watcher.
	chat := func() (int, string) {
		req, err := http.NewRequest("POST", r.info.BaseURL+"/v1/chat/completions",
			strings.NewReader(`{"model":"fast","messages":[{"role":"user","content":"hi"}]}`))
		if err != nil {
			return 0, err.Error()
		}
		req.Header.Set("Authorization", "Bearer "+r.info.Token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, err.Error()
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(body)
	}
	var status int
	var body string
	require.Eventually(t, func() bool { status, body = chat(); return status == 200 }, 5*time.Second, 100*time.Millisecond,
		"the running relay did not pick up the CLI edit")
	require.Equal(t, 200, status, body)

	// The API sees the CLI's provider too, and an API write on top still works.
	a := newAdmin(r)
	_, cfg := a.expect(t, 200, "GET", "/admin/v1/providers/b", "")
	require.NotNil(t, cfg["provider"])
	a.expect(t, 201, "POST", "/admin/v1/routes", `{"name":"second","targets":[{"model":"b/m"}]}`)
}
