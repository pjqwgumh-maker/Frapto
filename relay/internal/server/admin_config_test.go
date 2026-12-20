// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/gofrs/flock"
	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const chatOnlyToken = "frl_chatonly"

// baseTOML is a hand-written config with comments (which JSON writes lose).
const baseTOML = `# hand-written relay config
version = 1

[[providers]]
id = "a"
type = "fake"
keys = ["env:KA1"]

[[routes]]
name = "fast"
targets = [{ model = "a/m" }]

[defaults]
chat = "fast"
`

// syncBuffer is a log sink that is safe for concurrent use.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

type cfgEnv struct {
	srv     *httptest.Server
	handler http.Handler
	path    string
	dir     string
	mgr     *config.Manager
	store   *config.Store
	logs    *syncBuffer
}

// newCfgEnv serves the admin API over a real config file holding doc.
func newCfgEnv(t *testing.T, doc string, opts ...func(*Options)) *cfgEnv {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "config.toml")
	require.NoError(t, os.WriteFile(path, []byte(doc), 0o600))
	c, etag, err := config.LoadWithETag(path)
	require.NoError(t, err)
	logs := &syncBuffer{}
	log := slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	cs := config.NewStore(c)
	mgr := config.NewManager(path, cs, etag, log)
	res := &secrets.Resolver{Env: func(string) string { return "v" }}
	rt := router.New(cs, builtin.NewRegistry(c.Policy), res, health.NewTracker(c.Policy, nil), log, nil)
	srv := httptest.NewUnstartedServer(nil)
	o := Options{Token: testToken, Port: srv.Listener.Addr().(*net.TCPAddr).Port, Store: cs, Router: rt, Log: log, Config: mgr}
	for _, f := range opts {
		f(&o)
	}
	h := New(o)
	srv.Config.Handler = h
	srv.Start()
	t.Cleanup(srv.Close)
	return &cfgEnv{srv: srv, handler: h, path: path, dir: dir, mgr: mgr, store: cs, logs: logs}
}

// withScopes makes testToken an all-scopes token and chatOnlyToken a token
// without the admin scope.
func withScopes(o *Options) {
	o.Authenticate = func(tok string) (Principal, bool) {
		switch tok {
		case testToken:
			return Principal{Scopes: map[Scope]bool{ScopeAdmin: true, ScopeChat: true, ScopeTools: true}}, true
		case chatOnlyToken:
			return Principal{Scopes: map[Scope]bool{ScopeChat: true}}, true
		}
		return Principal{}, false
	}
}

// call sends a request with the admin token and returns the response and body.
func (e *cfgEnv) call(t *testing.T, method, path, body string, hdr map[string]string) (*http.Response, []byte) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, e.srv.URL+path, rd)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+testToken)
	for k, v := range hdr {
		if k == "Host" {
			req.Host = v
			continue
		}
		if v == "" {
			req.Header.Del(k)
			continue
		}
		req.Header.Set(k, v)
	}
	resp, err := e.srv.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	return resp, b
}

var jsonCT = map[string]string{"Content-Type": "application/json"}

func hdrs(extra ...string) map[string]string {
	h := map[string]string{}
	for i := 0; i+1 < len(extra); i += 2 {
		h[extra[i]] = extra[i+1]
	}
	return h
}

type getConfigBody struct {
	ETag       string           `json:"etag"`
	ActiveETag string           `json:"active_etag"`
	Config     map[string]any   `json:"config"`
	Valid      bool             `json:"valid"`
	Problems   []config.Problem `json:"problems"`
	Warnings   []config.Problem `json:"warnings"`
}

func (e *cfgEnv) getConfig(t *testing.T, query string) (getConfigBody, string, *http.Response) {
	t.Helper()
	resp, raw := e.call(t, http.MethodGet, "/admin/v1/config"+query, "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out getConfigBody
	require.NoError(t, json.Unmarshal(raw, &out), string(raw))
	return out, string(raw), resp
}

func (e *cfgEnv) disk(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile(e.path)
	require.NoError(t, err)
	return b
}

func (e *cfgEnv) bak(t *testing.T) ([]byte, bool) {
	t.Helper()
	b, err := os.ReadFile(e.path + ".bak")
	if os.IsNotExist(err) {
		return nil, false
	}
	require.NoError(t, err)
	return b, true
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return string(b)
}

func errBody(t *testing.T, raw []byte) (typ string, problems []config.Problem) {
	t.Helper()
	var b struct {
		Error struct {
			Type     string           `json:"type"`
			Problems []config.Problem `json:"problems"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(raw, &b), string(raw))
	return b.Error.Type, b.Error.Problems
}

// ---- scope and token -------------------------------------------------------

type walked struct{ method, path string }

func adminRoutesOf(t *testing.T, h http.Handler) []walked {
	t.Helper()
	rs, ok := h.(chi.Routes)
	require.True(t, ok)
	var out []walked
	require.NoError(t, chi.Walk(rs, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		if strings.HasPrefix(route, "/admin/v1") {
			p := route
			for {
				i := strings.Index(p, "{")
				if i < 0 {
					break
				}
				j := strings.Index(p[i:], "}")
				p = p[:i] + "x" + p[i+j+1:]
			}
			out = append(out, walked{method, p})
		}
		return nil
	}))
	return out
}

func (e *cfgEnv) walkReq(t *testing.T, w walked, token string) (*http.Response, []byte) {
	t.Helper()
	var body io.Reader
	if w.method == http.MethodPost || w.method == http.MethodPut {
		body = strings.NewReader("{}")
	}
	req, err := http.NewRequest(w.method, e.srv.URL+w.path, body)
	require.NoError(t, err)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := e.srv.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp, b
}

// Every /admin/v1 route must sit behind adminGroup. A route registered outside
// it lets a principal without the admin scope through, and fails this test.
func TestAdminRoutesRequireAdminScope(t *testing.T) {
	e := newCfgEnv(t, baseTOML, withScopes)
	routes := adminRoutesOf(t, e.handler)
	require.GreaterOrEqual(t, len(routes), 11, "the walk must see the admin routes: %v", routes)
	for _, w := range routes {
		if w.method == http.MethodGet && w.path == "/admin/v1/health" {
			resp, _ := e.walkReq(t, w, chatOnlyToken)
			require.Equal(t, http.StatusOK, resp.StatusCode, "shallow health stays open")
			continue
		}
		resp, raw := e.walkReq(t, w, chatOnlyToken)
		require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
		typ, _ := errBody(t, raw)
		require.Equal(t, "insufficient_scope", typ, "%s %s", w.method, w.path)

		resp, raw = e.walkReq(t, w, testToken)
		require.NotContains(t, []int{http.StatusUnauthorized, http.StatusForbidden}, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
	}
	// The deep form of /health needs the admin scope too.
	resp, _ := e.walkReq(t, walked{http.MethodGet, "/admin/v1/health?deep=true"}, chatOnlyToken)
	require.Equal(t, http.StatusForbidden, resp.StatusCode)
	// A token the Authenticate hook does not know is a 401, not a 403.
	resp, _ = e.walkReq(t, walked{http.MethodGet, "/admin/v1/config"}, "frl_unknown")
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)
}

func TestAdminRoutesRequireToken(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	for _, w := range adminRoutesOf(t, e.handler) {
		resp, raw := e.walkReq(t, w, "")
		if w.method == http.MethodGet && w.path == "/admin/v1/health" {
			require.Equal(t, http.StatusOK, resp.StatusCode)
			continue
		}
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
		resp, _ = e.walkReq(t, w, "frl_wrong")
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s %s", w.method, w.path)
	}
	resp, _ := e.walkReq(t, walked{http.MethodGet, "/admin/v1/health?deep=true"}, "")
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)
}

func TestConfigEndpointsNotAvailableWithoutManager(t *testing.T) {
	e := newCfgEnv(t, baseTOML, func(o *Options) { o.Config = nil })
	for _, w := range []walked{
		{http.MethodGet, "/admin/v1/config"}, {http.MethodPut, "/admin/v1/config"},
		{http.MethodPost, "/admin/v1/config:validate"}, {http.MethodPost, "/admin/v1/config:diff"},
	} {
		resp, raw := e.walkReq(t, w, testToken)
		require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, "%s %s", w.method, w.path)
		typ, _ := errBody(t, raw)
		require.Equal(t, "not_available", typ)
	}
}

// ---- GET /config -----------------------------------------------------------

func TestGetConfigHasETagAndNoDefaults(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	body, raw, resp := e.getConfig(t, "")
	require.Equal(t, config.ETagOf([]byte(baseTOML)), body.ETag)
	require.Equal(t, body.ETag, resp.Header.Get("ETag"))
	require.Equal(t, body.ETag, body.ActiveETag)
	require.True(t, body.Valid)
	require.Empty(t, body.Problems)
	require.NotNil(t, body.Problems, "problems is [] not null")
	require.NotNil(t, body.Warnings)
	require.Equal(t, float64(1), body.Config["version"])
	// The document holds what the file holds: no defaults.
	require.NotContains(t, body.Config, "policy")
	require.NotContains(t, body.Config, "server")
	require.NotContains(t, raw, "cooldown")
	prov := body.Config["providers"].([]any)[0].(map[string]any)
	require.NotContains(t, prov, "category", "no defaulted category in the document")
}

func TestGetConfigEffectiveView(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	body, _, _ := e.getConfig(t, "?view=effective")
	require.Contains(t, body.Config, "policy", "the effective view has the defaults applied")
	require.Contains(t, body.Config["policy"], "cooldown_max")
	prov := body.Config["providers"].([]any)[0].(map[string]any)
	require.Equal(t, "chat", prov["category"])

	resp, raw := e.call(t, http.MethodGet, "/admin/v1/config?view=bogus", "", nil)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode)
	typ, _ := errBody(t, raw)
	require.Equal(t, "invalid_request", typ)
}

func TestGetConfigTOMLAccept(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Accept", "application/toml"))
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, baseTOML, string(raw), "the raw file, comments included")
	require.Contains(t, resp.Header.Get("Content-Type"), "application/toml")
	require.Equal(t, config.ETagOf([]byte(baseTOML)), resp.Header.Get("ETag"))

	// No TOML in the assistant view: it is the raw file.
	resp, raw = e.call(t, http.MethodGet, "/admin/v1/config?view=assistant", "", hdrs("Accept", "application/toml"))
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, string(raw))
}

func TestGetConfigBrokenFileIsReported(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	broken := "version = 1\n[[providers\nid = \"sk-live-NOTAREALKEY0123456789\"\n"
	require.NoError(t, os.WriteFile(e.path, []byte(broken), 0o600))
	body, raw, resp := e.getConfig(t, "")
	require.Nil(t, body.Config)
	require.False(t, body.Valid)
	require.NotEmpty(t, body.Problems)
	require.Equal(t, config.ETagOf([]byte(broken)), body.ETag, "the GUI can still PUT with this ETag")
	require.Equal(t, body.ETag, resp.Header.Get("ETag"))
	require.NotEqual(t, body.ETag, body.ActiveETag, "the active config is the one that last loaded")
	require.NotContains(t, raw, "NOTAREALKEY", "a parse problem never repeats document text")
}

// ---- PUT /config -----------------------------------------------------------

// editedDoc returns the GET document with a route added.
func editedDoc(t *testing.T, e *cfgEnv) (doc map[string]any, etag string) {
	t.Helper()
	body, _, _ := e.getConfig(t, "")
	doc = body.Config
	routes := doc["routes"].([]any)
	doc["routes"] = append(routes, map[string]any{"name": "slow", "targets": []any{map[string]any{"model": "a/m"}}})
	return doc, body.ETag
}

func TestPutConfigRequiresIfMatch428(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, _ := editedDoc(t, e)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), jsonCT)
	require.Equal(t, http.StatusPreconditionRequired, resp.StatusCode)
	typ, _ := errBody(t, raw)
	require.Equal(t, "precondition_required", typ)
	require.Equal(t, baseTOML, string(e.disk(t)))
	_, hasBak := e.bak(t)
	require.False(t, hasBak)
}

func TestPutConfigWildcardIfMatchRejected(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, _ := editedDoc(t, e)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", "*"))
	require.Equal(t, http.StatusPreconditionRequired, resp.StatusCode)
	typ, _ := errBody(t, raw)
	require.Equal(t, "precondition_required", typ)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestPutConfigWeakETagRejected(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	resp, _ := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", "W/"+etag))
	require.Equal(t, http.StatusPreconditionRequired, resp.StatusCode)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestPutConfigStaleIfMatch412NoWrite(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	// Someone edits the file by hand after the GUI read it.
	handEdited := baseTOML + "\n# edited by hand\n"
	require.NoError(t, os.WriteFile(e.path, []byte(handEdited), 0o600))

	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusPreconditionFailed, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "precondition_failed", typ)
	require.Equal(t, handEdited, string(e.disk(t)), "not one byte written")
	_, hasBak := e.bak(t)
	require.False(t, hasBak, ".bak untouched")

	// The TOML path obeys the same rule.
	resp, _ = e.call(t, http.MethodPut, "/admin/v1/config", baseTOML, hdrs("Content-Type", "application/toml", "If-Match", etag))
	require.Equal(t, http.StatusPreconditionFailed, resp.StatusCode)
	require.Equal(t, handEdited, string(e.disk(t)))
}

func TestPutConfigSwapsActiveConfig(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		ETag     string           `json:"etag"`
		Changed  bool             `json:"changed"`
		Warnings []config.Problem `json:"warnings"`
	}
	require.NoError(t, json.Unmarshal(raw, &out))
	require.True(t, out.Changed)
	require.NotNil(t, out.Warnings)
	require.Equal(t, config.ETagOf(e.disk(t)), out.ETag)
	require.Equal(t, out.ETag, resp.Header.Get("ETag"))
	require.NotEqual(t, etag, out.ETag)
	// Applied from the written bytes, with no watcher running.
	_, ok := e.store.Current().Route("slow")
	require.True(t, ok, "the active config has the new route")
	require.Equal(t, out.ETag, e.mgr.ActiveETag())
	body, _, _ := e.getConfig(t, "")
	require.Equal(t, out.ETag, body.ActiveETag)

	// The old ETag is now stale.
	resp, _ = e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusPreconditionFailed, resp.StatusCode)
}

func TestPutConfigWritesBakAnd0600(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	bak, ok := e.bak(t)
	require.True(t, ok)
	require.Equal(t, baseTOML, string(bak), "the version before the write")
	for _, p := range []string{e.path, e.path + ".bak"} {
		st, err := os.Stat(p)
		require.NoError(t, err)
		require.Equal(t, os.FileMode(0o600), st.Mode().Perm(), p)
	}
	require.NotContains(t, string(e.disk(t)), "hand-written", "JSON writes lose comments (documented)")
}

func TestPutConfigInvalid422FileUnchanged(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	doc["defaults"] = map[string]any{"chat": "nope"}
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	typ, problems := errBody(t, raw)
	require.Equal(t, "invalid_config", typ)
	require.NotEmpty(t, problems)
	require.Equal(t, "defaults.chat", problems[0].Path)
	require.Equal(t, baseTOML, string(e.disk(t)))
	_, hasBak := e.bak(t)
	require.False(t, hasBak)
	require.Equal(t, etag, e.mgr.ActiveETag())
}

func TestPutConfigUnknownFieldRejected(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	doc["bogus_section"] = map[string]any{"x": 1}
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	typ, problems := errBody(t, raw)
	require.Equal(t, "invalid_config", typ)
	require.NotEmpty(t, problems)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestPutConfigDiskUnknownKeysIs409(t *testing.T) {
	withUnknown := baseTOML + "\n[future_section]\nx = 1\n"
	e := newCfgEnv(t, baseTOML)
	require.NoError(t, os.WriteFile(e.path, []byte(withUnknown), 0o600))
	body, _, _ := e.getConfig(t, "")
	doc := body.Config
	doc["defaults"] = map[string]any{"chat": "fast", "search": ""}
	doc["aliases"] = map[string]any{"x": "fast"}
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", body.ETag))
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "config_has_unknown_keys", typ)
	require.Equal(t, withUnknown, string(e.disk(t)))

	// A raw TOML replacement is how that file gets fixed.
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", baseTOML, hdrs("Content-Type", "application/toml", "If-Match", body.ETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestPutConfigUnreadableDiskJSONRefusedTOMLReplaces(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	broken := "version = 1\n[[providers\n"
	require.NoError(t, os.WriteFile(e.path, []byte(broken), 0o600))
	etag := config.ETagOf([]byte(broken))
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", `{"version":1}`, hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	require.Equal(t, broken, string(e.disk(t)))

	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", baseTOML, hdrs("Content-Type", "application/toml", "If-Match", etag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, baseTOML, string(e.disk(t)))
	require.Equal(t, config.ETagOf([]byte(baseTOML)), e.mgr.ActiveETag())
}

func TestPutConfigNoopKeepsCommentsAndETag(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	body, _, _ := e.getConfig(t, "")
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, body.Config), hdrs("Content-Type", "application/json", "If-Match", body.ETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		ETag    string `json:"etag"`
		Changed bool   `json:"changed"`
	}
	require.NoError(t, json.Unmarshal(raw, &out))
	require.False(t, out.Changed)
	require.Equal(t, body.ETag, out.ETag)
	require.Equal(t, body.ETag, resp.Header.Get("ETag"))
	require.Equal(t, baseTOML, string(e.disk(t)), "comments survive a PUT that changes nothing")
	_, hasBak := e.bak(t)
	require.False(t, hasBak)
}

func TestPutConfigTOMLKeepsComments(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	body, _, _ := e.getConfig(t, "")
	next := strings.Replace(baseTOML, "# hand-written relay config", "# edited through the API, still a comment", 1) +
		"\n[[routes]]\nname = \"slow\"\ntargets = [{ model = \"a/m\" }]\n"
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", next, hdrs("Content-Type", "application/toml; charset=utf-8", "If-Match", body.ETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, next, string(e.disk(t)), "the bytes as sent, comments included")
	bak, ok := e.bak(t)
	require.True(t, ok)
	require.Equal(t, baseTOML, string(bak))
	_, found := e.store.Current().Route("slow")
	require.True(t, found)

	// Invalid TOML config: 422, nothing written.
	cur := config.ETagOf(e.disk(t))
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", "version = 1\n[defaults]\nchat = \"missing\"\n", hdrs("Content-Type", "application/toml", "If-Match", cur))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	typ, problems := errBody(t, raw)
	require.Equal(t, "invalid_config", typ)
	require.NotEmpty(t, problems)
	require.Equal(t, next, string(e.disk(t)))

	// Broken TOML syntax: 422 as well.
	resp, _ = e.call(t, http.MethodPut, "/admin/v1/config", "version = [", hdrs("Content-Type", "application/toml", "If-Match", cur))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode)
	require.Equal(t, next, string(e.disk(t)))
}

func TestPutConfigUnsupportedMediaType415(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	etag := config.ETagOf([]byte(baseTOML))
	for _, ct := range []string{"text/plain", "application/x-www-form-urlencoded", "application/yaml", ""} {
		resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", "x", hdrs("Content-Type", ct, "If-Match", etag))
		require.Equal(t, http.StatusUnsupportedMediaType, resp.StatusCode, "%q: %s", ct, raw)
		typ, _ := errBody(t, raw)
		require.Equal(t, "unsupported_media_type", typ)
	}
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestPutConfigTooLarge413(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	etag := config.ETagOf([]byte(baseTOML))
	big := `{"version":1,"aliases":{"a":"` + strings.Repeat("x", (1<<20)+10) + `"}}`
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", big, hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusRequestEntityTooLarge, resp.StatusCode, string(raw[:min(len(raw), 200)]))
	typ, _ := errBody(t, raw)
	require.Equal(t, "request_too_large", typ)
	resp, _ = e.call(t, http.MethodPut, "/admin/v1/config", "# "+strings.Repeat("x", (1<<20)+10), hdrs("Content-Type", "application/toml", "If-Match", etag))
	require.Equal(t, http.StatusRequestEntityTooLarge, resp.StatusCode)
	resp, _ = e.call(t, http.MethodPost, "/admin/v1/config:validate", big, jsonCT)
	require.Equal(t, http.StatusRequestEntityTooLarge, resp.StatusCode)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestConfigLockedReturns409(t *testing.T) {
	old := config.LockWait
	config.LockWait = 150 * time.Millisecond
	t.Cleanup(func() { config.LockWait = old })
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)

	fl := flock.New(filepath.Join(e.dir, "config.lock"))
	ok, err := fl.TryLock()
	require.NoError(t, err)
	require.True(t, ok)
	defer func() { _ = fl.Unlock() }()

	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "config_locked", typ)
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", baseTOML+"\n# x\n", hdrs("Content-Type", "application/toml", "If-Match", etag))
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	require.Equal(t, baseTOML, string(e.disk(t)))
}

// Two PUTs with the same If-Match: exactly one wins, the other gets 412. The
// If-Match is checked again inside the Manager's write under the file lock,
// so the check cannot be raced.
func TestPutConfigConcurrentOnlyOneWins(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	_, etag := editedDoc(t, e)
	mk := func(name string) string {
		body, _, _ := e.getConfig(t, "")
		doc := body.Config
		doc["routes"] = append(doc["routes"].([]any), map[string]any{"name": name, "targets": []any{map[string]any{"model": "a/m"}}})
		return mustJSON(t, doc)
	}
	bodies := []string{mk("r1"), mk("r2"), mk("r3"), mk("r4")}
	codes := make([]int, len(bodies))
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range bodies {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			resp, _ := e.call(t, http.MethodPut, "/admin/v1/config", bodies[i], hdrs("Content-Type", "application/json", "If-Match", etag))
			codes[i] = resp.StatusCode
		}()
	}
	close(start)
	wg.Wait()
	ok, stale := 0, 0
	for _, c := range codes {
		switch c {
		case http.StatusOK:
			ok++
		case http.StatusPreconditionFailed:
			stale++
		}
	}
	require.Equal(t, 1, ok, "codes: %v", codes)
	require.Equal(t, len(bodies)-1, stale, "codes: %v", codes)
	// The file is exactly one of the proposals, never a mix.
	cur, err := config.Parse(e.disk(t))
	require.NoError(t, err)
	require.Len(t, cur.Routes, 2)
}

func TestPutConfigNewCredentialLiteralRejected(t *testing.T) {
	const lit = "sk-LITERALHEADERVALUE0123456789"
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	doc["providers"].([]any)[0].(map[string]any)["headers"] = map[string]any{"X-Api-Token": lit}
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	require.NotContains(t, string(raw), lit)
	require.Equal(t, baseTOML, string(e.disk(t)))

	// The same value through raw TOML is refused as well, and not echoed.
	toml := strings.Replace(baseTOML, `keys = ["env:KA1"]`, "keys = [\"env:KA1\"]\nheaders = { X-Api-Token = \""+lit+"\" }", 1)
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", toml, hdrs("Content-Type", "application/toml", "If-Match", etag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	require.NotContains(t, string(raw), lit)
	require.Equal(t, baseTOML, string(e.disk(t)))
	require.NotContains(t, e.logs.String(), lit)
}

func TestPutConfigNewNameMustMeetNamingRule(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	doc["routes"].([]any)[1].(map[string]any)["name"] = "has space"
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	_, problems := errBody(t, raw)
	require.Equal(t, "routes[1].name", problems[0].Path)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

// A name that was already on disk (hand-written) stays a warning, so an
// unrelated edit is not blocked by it.
func TestPutConfigLegacyNameIsAWarning(t *testing.T) {
	legacy := strings.Replace(baseTOML, `name = "fast"`, `name = "my fast route"`, 1)
	legacy = strings.Replace(legacy, `chat = "fast"`, `chat = "my fast route"`, 1)
	e := newCfgEnv(t, legacy)
	body, _, _ := e.getConfig(t, "")
	require.True(t, body.Valid)
	require.NotEmpty(t, body.Warnings)
	doc := body.Config
	doc["aliases"] = map[string]any{"quick": "my fast route"}
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", body.ETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		Warnings []config.Problem `json:"warnings"`
	}
	require.NoError(t, json.Unmarshal(raw, &out))
	require.NotEmpty(t, out.Warnings)
}

func TestPutConfigBadBodyIs400(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	etag := config.ETagOf([]byte(baseTOML))
	for _, b := range []string{"null", "", "{", `{"version":`} {
		resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", b, hdrs("Content-Type", "application/json", "If-Match", etag))
		require.Equal(t, http.StatusBadRequest, resp.StatusCode, "%q: %s", b, raw)
	}
	for _, b := range []string{"[]", `"x"`} {
		resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", b, hdrs("Content-Type", "application/json", "If-Match", etag))
		require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, "%q: %s", b, raw)
	}
	require.Equal(t, baseTOML, string(e.disk(t)))
}

// ---- :validate and :diff ---------------------------------------------------

func TestConfigValidateEndpointPatch(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	patch := `{"patch":[{"op":"add","path":"/routes/-","value":{"name":"slow","targets":[{"model":"a/m"}]}}]}`
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/config:validate", patch, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		Valid    bool             `json:"valid"`
		Problems []config.Problem `json:"problems"`
		Warnings []config.Problem `json:"warnings"`
		BaseETag string           `json:"base_etag"`
	}
	require.NoError(t, json.Unmarshal(raw, &out))
	require.True(t, out.Valid)
	require.NotNil(t, out.Problems)
	require.NotNil(t, out.Warnings)
	require.Equal(t, config.ETagOf([]byte(baseTOML)), out.BaseETag)
	require.Equal(t, baseTOML, string(e.disk(t)), "validate saves nothing")
	require.NotContains(t, string(raw), `"config"`)
	require.NotContains(t, string(raw), `"patch"`)

	// The full-config form works too.
	body, _, _ := e.getConfig(t, "")
	resp, raw = e.call(t, http.MethodPost, "/admin/v1/config:validate", `{"config":`+mustJSON(t, body.Config)+`}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &out))
	require.True(t, out.Valid)
}

func TestConfigValidateInvalidIs200WithProblems(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	patch := `{"patch":[{"op":"replace","path":"/defaults/chat","value":"nope"},{"op":"add","path":"/routes/-","value":{"name":"bad name","targets":[]}}]}`
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/config:validate", patch, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		Valid    bool             `json:"valid"`
		Problems []config.Problem `json:"problems"`
	}
	require.NoError(t, json.Unmarshal(raw, &out))
	require.False(t, out.Valid)
	require.NotEmpty(t, out.Problems)

	// A patch that does not apply is a problem located at the operation.
	resp, raw = e.call(t, http.MethodPost, "/admin/v1/config:validate", `{"patch":[{"op":"remove","path":"/nope/0"}]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &out))
	require.False(t, out.Valid)
	require.Equal(t, "patch[0]", out.Problems[0].Path)
}

func TestConfigDiffEndpoint(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	patch := `{"patch":[{"op":"add","path":"/routes/-","value":{"name":"slow","targets":[{"model":"a/m"}]}},{"op":"add","path":"/aliases","value":{"quick":"fast"}}]}`
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/config:diff", patch, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		Valid    bool             `json:"valid"`
		Problems []config.Problem `json:"problems"`
		Warnings []config.Problem `json:"warnings"`
		BaseETag string           `json:"base_etag"`
		Patch    []map[string]any `json:"patch"`
		Changes  []config.Change  `json:"changes"`
		Config   map[string]any   `json:"config"`
	}
	require.NoError(t, json.Unmarshal(raw, &out))
	require.True(t, out.Valid)
	require.NotEmpty(t, out.Patch)
	require.NotEmpty(t, out.Changes)
	var paths []string
	for _, c := range out.Changes {
		paths = append(paths, c.Path)
	}
	require.Contains(t, paths, "routes[name=slow]")
	require.Equal(t, baseTOML, string(e.disk(t)), "diff saves nothing")

	// The returned config is what the GUI PUTs; the file ends up as changes says.
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, out.Config), hdrs("Content-Type", "application/json", "If-Match", out.BaseETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	cur, err := config.Parse(e.disk(t))
	require.NoError(t, err)
	_, ok := cur.Route("slow")
	require.True(t, ok)
	require.Equal(t, "fast", cur.Aliases["quick"])
	require.Len(t, cur.Routes, 2)
}

func TestConfigProposalBadShape400(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	for _, ep := range []string{"config:validate", "config:diff"} {
		for name, b := range map[string]string{
			"both":          `{"config":{"version":1},"patch":[]}`,
			"both-nonempty": `{"config":{"version":1},"patch":[{"op":"remove","path":"/defaults"}]}`,
			"neither":       `{}`,
			"null config":   `{"config":null}`,
			"bad op":        `{"patch":[{"op":"bogus","path":"/x"}]}`,
			"extra member":  `{"config":{"version":1},"extra":1}`,
			"not json":      `{`,
			"array":         `[]`,
			"trailing":      `{"patch":[]} {}`,
		} {
			resp, raw := e.call(t, http.MethodPost, "/admin/v1/"+ep, b, jsonCT)
			require.Equal(t, http.StatusBadRequest, resp.StatusCode, "%s %s: %s", ep, name, raw)
			typ, _ := errBody(t, raw)
			require.Equal(t, "invalid_request", typ, "%s %s", ep, name)
		}
		resp, _ := e.call(t, http.MethodPost, "/admin/v1/"+ep, `{"patch":[]}`, hdrs("Content-Type", "text/plain"))
		require.Equal(t, http.StatusUnsupportedMediaType, resp.StatusCode)
	}
}

// ---- secrets ---------------------------------------------------------------

// The secret is live in this process: the config references it as env:, and a
// Resolver resolves it. No /config endpoint may ever show the value, whether
// the request succeeds or fails, in the response or in a log line.
func TestConfigNeverContainsSecretValues(t *testing.T) {
	const secret = "sk-live-ENVSECRET0123456789abcdef"
	const typed = "sk-live-TYPEDINBYCLIENT0123456789"
	t.Setenv("FRAPTO_T3_KEY", secret)
	res := &secrets.Resolver{}
	ref, err := secrets.ParseRef("env:FRAPTO_T3_KEY")
	require.NoError(t, err)
	got, err := res.Resolve(ref)
	require.NoError(t, err)
	require.Equal(t, secret, got.Value, "the env secret really resolves")

	doc := strings.Replace(baseTOML, `keys = ["env:KA1"]`, `keys = ["env:FRAPTO_T3_KEY"]`+"\n"+`headers = { X-Api-Token = "env:FRAPTO_T3_KEY" }`, 1)
	e := newCfgEnv(t, doc)
	etag := config.ETagOf([]byte(doc))
	var all []string
	record := func(resp *http.Response, raw []byte) {
		all = append(all, string(raw))
		for _, vs := range resp.Header {
			all = append(all, strings.Join(vs, ","))
		}
	}
	do := func(method, path, body string, h map[string]string) {
		resp, raw := e.call(t, method, path, body, h)
		record(resp, raw)
	}
	for _, q := range []string{"", "?view=effective", "?view=assistant"} {
		do(http.MethodGet, "/admin/v1/config"+q, "", nil)
	}
	do(http.MethodGet, "/admin/v1/config", "", hdrs("Accept", "application/toml"))
	for _, ep := range []string{"config:validate", "config:diff"} {
		for _, q := range []string{"", "?view=assistant"} {
			// Valid change, then ones that put the secret in as a literal.
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"patch":[{"op":"add","path":"/aliases","value":{"x":"fast"}}]}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"patch":[{"op":"add","path":"/providers/0/keys/-","value":"`+typed+`"}]}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"patch":[{"op":"add","path":"/providers/0/headers/X-Other-Token","value":"`+typed+`"}]}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"patch":[{"op":"add","path":"/providers/0/headers/`+typed+`","value":"x"}]}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"patch":[{"op":"add","path":"/aliases","value":{"`+typed+`":"fast","y":"`+typed+`"}}]}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"config":{"version":1,"providers":[{"id":"a","type":"`+typed+`"}]}}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"patch":[{"op":"add","path":"/providers/0/base_url","value":"https://h.example/v1?api_key=`+typed+`"}]}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"config":{"version":1,"providers":[{"id":"p","type":"openai-compat","base_url":"https://u:`+typed+`@h.example/v1","keys":["`+typed+`"]}]}}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"config":{"version":1,"`+typed+`":1}}`, jsonCT)
			do(http.MethodPost, "/admin/v1/"+ep+q, `{"patch":[{"op":"test","path":"/version","value":"`+typed+`"}]}`, jsonCT)
		}
	}
	for _, body := range []string{
		`{"version":1,"providers":[{"id":"a","type":"fake","keys":["` + typed + `"]}]}`,
		`{"version":1,"providers":[{"id":"a","type":"fake","keys":["env:FRAPTO_T3_KEY"],"headers":{"X-Api-Token":"` + typed + `"}}]}`,
		`{"version":1,"` + typed + `":{}}`,
		`{"version":1,"providers":[{"id":"a","type":"fake","keys":["env:FRAPTO_T3_KEY"],"headers":{"` + typed + `":"x"}}]}`,
		`{"version":1,"providers":[{"id":"a","type":"fake","base_url":"https://h.example/v1?token=` + typed + `"}]}`,
		`{"version":1,"aliases":"` + typed + `"}`,
	} {
		do(http.MethodPut, "/admin/v1/config", body, hdrs("Content-Type", "application/json", "If-Match", etag))
	}
	for _, body := range []string{
		"version = 1\n[[providers]]\nid = \"a\"\ntype = \"fake\"\nkeys = [\"" + typed + "\"]\n",
		"version = 1\nkey = \"" + typed + "\"\n",
		"version = 1\n[[providers]]\nid = \"" + typed + "\n",
	} {
		do(http.MethodPut, "/admin/v1/config", body, hdrs("Content-Type", "application/toml", "If-Match", etag))
	}
	// Malformed bodies: the decode errors must not echo the body.
	do(http.MethodPost, "/admin/v1/config:validate", `{"patch":"`+typed+`"}`, jsonCT)
	do(http.MethodPost, "/admin/v1/config:validate", `{"patch":[{"op":"`+typed+`","path":"/x"}]}`, jsonCT)
	do(http.MethodPost, "/admin/v1/config:validate", typed, jsonCT)

	require.Equal(t, doc, string(e.disk(t)), "every rejected write left the file alone")
	joined := strings.Join(all, "\n")
	require.NotEmpty(t, joined)
	for _, s := range []string{secret, typed, "ENVSECRET", "TYPEDINBYCLIENT"} {
		require.NotContains(t, joined, s)
		require.NotContains(t, e.logs.String(), s)
	}
	// The references themselves are fine to show.
	require.Contains(t, joined, "env:FRAPTO_T3_KEY")
}

// The assistant views never contain a credential literal, not even one that is
// already on disk. The GUI view of the document does contain it, once, at the
// place it lives: the GUI saves with PUT /config and a PUT replaces the whole
// document, so a redacted document would either lose the header or be refused
// (the redaction marker cannot be saved). The GUI's own :validate and :diff
// answers carry it only inside `config` for the same reason, never in problems
// or warnings.
func TestAssistantViewNeverContainsCredentialLiterals(t *testing.T) {
	const header = "tok-LITERALHEADER-abc123"
	const userinfo = "hunter2pw"
	const query = "QUERYSECRET0123456789"
	doc := `version = 1

[[providers]]
id = "p"
type = "openai-compat"
base_url = "https://bob:` + userinfo + `@api.example.com/v1?api_key=` + query + `"
keys = ["env:KP"]
headers = { X-Api-Token = "` + header + `" }

[[routes]]
name = "fast"
targets = [{ model = "p/m" }]
`
	e := newCfgEnv(t, doc)

	// GUI view: the exact document, literal included, exactly once each.
	gui, raw, _ := e.getConfig(t, "")
	require.True(t, gui.Valid, "a literal already on disk is only a warning")
	require.Equal(t, 1, strings.Count(raw, header), "once, in config.providers[0].headers")
	require.Equal(t, 1, strings.Count(raw, userinfo), "once, in config.providers[0].base_url")
	require.Equal(t, 1, strings.Count(raw, query), "once, in config.providers[0].base_url")
	prov := gui.Config["providers"].([]any)[0].(map[string]any)
	require.Equal(t, header, prov["headers"].(map[string]any)["X-Api-Token"])
	for _, w := range gui.Warnings {
		require.NotContains(t, w.Message, header)
		require.NotContains(t, w.Message, userinfo)
	}
	require.NotEmpty(t, gui.Warnings, "the literal is flagged")
	// So the GUI can save it back unchanged.
	resp, praw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, gui.Config), hdrs("Content-Type", "application/json", "If-Match", gui.ETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(praw))
	require.Equal(t, doc, string(e.disk(t)), "a no-op PUT of the GUI view changes nothing")

	// Assistant view: redacted.
	ast, araw, _ := e.getConfig(t, "?view=assistant")
	require.NotContains(t, araw, header)
	require.NotContains(t, araw, userinfo)
	require.NotContains(t, araw, query)
	require.Contains(t, araw, config.Redacted)
	// The effective view is display only and redacted the same way.
	_, eraw, _ := e.getConfig(t, "?view=effective")
	for _, lit := range []string{header, userinfo, query} {
		require.NotContains(t, eraw, lit)
	}
	require.Equal(t, gui.ETag, ast.ETag)
	require.NotEmpty(t, ast.Warnings)
	require.True(t, ast.Valid)

	// Validate / diff for the assistant: no `config`, nothing credential-like.
	change := `{"patch":[{"op":"add","path":"/providers/0/headers/X-Extra","value":"env:EXTRA"},{"op":"replace","path":"/providers/0/headers/X-Api-Token","value":"` + header + `-2"},{"op":"add","path":"/aliases","value":{"x":"fast"}}]}`
	for _, ep := range []string{"config:validate", "config:diff"} {
		resp, raw := e.call(t, http.MethodPost, "/admin/v1/"+ep+"?view=assistant", change, jsonCT)
		require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
		require.NotContains(t, string(raw), header)
		require.NotContains(t, string(raw), userinfo)
		require.NotContains(t, string(raw), query)
		var m map[string]any
		require.NoError(t, json.Unmarshal(raw, &m))
		require.NotContains(t, m, "config", "the assistant never receives the document")
	}
	// A diff that keeps the literal untouched but changes something else.
	resp, raw2 := e.call(t, http.MethodPost, "/admin/v1/config:diff?view=assistant", `{"patch":[{"op":"replace","path":"/providers/0/base_url","value":"https://api.example.com/v2"}]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw2))
	require.NotContains(t, string(raw2), userinfo)
	require.NotContains(t, string(raw2), query)
	require.NotContains(t, string(raw2), header)

	// GUI diff: the document is returned so the GUI can PUT it; the
	// credential values appear in it and nowhere else in the answer.
	resp, graw := e.call(t, http.MethodPost, "/admin/v1/config:diff", `{"patch":[{"op":"add","path":"/aliases","value":{"x":"fast"}}]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(graw))
	var gd struct {
		Config   map[string]any   `json:"config"`
		Problems []config.Problem `json:"problems"`
		Warnings []config.Problem `json:"warnings"`
		Changes  []config.Change  `json:"changes"`
		Patch    []map[string]any `json:"patch"`
	}
	require.NoError(t, json.Unmarshal(graw, &gd))
	require.NotNil(t, gd.Config)
	require.Equal(t, 1, strings.Count(string(graw), header), "only inside config")
	require.Equal(t, 1, strings.Count(string(graw), userinfo))
	require.Equal(t, 1, strings.Count(string(graw), query))
	for _, p := range append(gd.Problems, gd.Warnings...) {
		require.NotContains(t, p.Message, header)
	}
	require.NotContains(t, mustJSON(t, gd.Changes), header)
	require.NotContains(t, mustJSON(t, gd.Patch), header)
}

// A hand-written file can hold a plaintext key (the relay would not load it,
// but the file can be read). The GUI outputs show the marker, never the key;
// the raw TOML form is the one exception and says so.
func TestPlaintextKeyOnDiskNeverInGUIOutputs(t *testing.T) {
	const plain = "sk-live-PLAINTEXTONDISK0123456789"
	e := newCfgEnv(t, baseTOML)
	bad := strings.Replace(baseTOML, `keys = ["env:KA1"]`, `keys = ["env:KA1", "`+plain+`"]`, 1)
	require.NoError(t, os.WriteFile(e.path, []byte(bad), 0o600))

	for _, q := range []string{"", "?view=assistant", "?view=effective"} {
		body, raw, _ := e.getConfig(t, q)
		require.NotContains(t, raw, plain, "GET %s", q)
		require.NotContains(t, e.logs.String(), plain)
		if q == "?view=effective" {
			continue // the config in force is the old, valid one
		}
		require.False(t, body.Valid)
		keys := body.Config["providers"].([]any)[0].(map[string]any)["keys"].([]any)
		require.Equal(t, []any{"env:KA1", config.Redacted}, keys)
		require.Equal(t, "providers[0].keys[1]", body.Problems[0].Path)
	}
	body, _, _ := e.getConfig(t, "")

	// GUI :validate and :diff, including a change that replaces the key.
	change := `{"patch":[{"op":"replace","path":"/providers/0/keys/1","value":"env:KA2"}]}`
	for _, ep := range []string{"config:validate", "config:diff"} {
		for _, b := range []string{change, `{"patch":[{"op":"add","path":"/aliases","value":{"x":"fast"}}]}`, `{"patch":[{"op":"remove","path":"/providers/0/keys/1"}]}`} {
			resp, raw := e.call(t, http.MethodPost, "/admin/v1/"+ep, b, jsonCT)
			require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
			require.NotContains(t, string(raw), plain, "%s %s", ep, b)
			resp, raw = e.call(t, http.MethodPost, "/admin/v1/"+ep+"?view=assistant", b, jsonCT)
			require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
			require.NotContains(t, string(raw), plain)
		}
	}
	// The diff of the replacement still says what changes, without the value.
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/config:diff", change, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Contains(t, string(raw), "env:KA2")
	require.Contains(t, string(raw), config.Redacted)

	// Putting the GUI document back is refused: the marker cannot be saved.
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, body.Config), hdrs("Content-Type", "application/json", "If-Match", body.ETag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	require.NotContains(t, string(raw), plain)
	require.Equal(t, bad, string(e.disk(t)))

	// The raw file is the exception: it is the file. It carries a warning.
	resp, raw = e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Accept", "application/toml"))
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Contains(t, string(raw), plain)
	require.NotEmpty(t, resp.Header.Get("X-Frapto-Warning"))
	resp, _ = e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Accept", "application/toml"))
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.NoError(t, os.WriteFile(e.path, []byte(baseTOML), 0o600))
	resp, _ = e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Accept", "application/toml"))
	require.Empty(t, resp.Header.Get("X-Frapto-Warning"), "a clean file carries no warning")
}

func TestPutConfigWithoutVersionKeepsVersion(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	delete(doc, "version")
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Contains(t, string(e.disk(t)), "version = 1")
}

func TestConfigResponsesAreNotCacheable(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	etag := config.ETagOf([]byte(baseTOML))
	for _, c := range []struct{ method, path, body string }{
		{http.MethodGet, "/admin/v1/config", ""},
		{http.MethodPost, "/admin/v1/config:validate", `{"patch":[]}`},
		{http.MethodPost, "/admin/v1/config:diff", `{"patch":[]}`},
		{http.MethodPut, "/admin/v1/config", `{"version":1}`},
		{http.MethodPut, "/admin/v1/config", ""},
	} {
		resp, _ := e.call(t, c.method, c.path, c.body, hdrs("Content-Type", "application/json", "If-Match", etag))
		require.Equal(t, "no-store", resp.Header.Get("Cache-Control"), "%s %s", c.method, c.path)
	}
}

// A pasted credential that ends up as a key name in an invalid TOML document
// must not come back in the 422.
func TestPutConfigTOMLUnknownKeyNamedLikeACredentialIsScrubbed(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	body, _, _ := e.getConfig(t, "")
	const cred = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", "version = 1\n"+cred+" = 1\n",
		hdrs("Content-Type", "application/toml", "If-Match", body.ETag))
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	require.NotContains(t, string(raw), cred)
}
