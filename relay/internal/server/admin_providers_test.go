// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// withProbe gives the server a Prober over the builtin adapters and res.
func withProbe(res *secrets.Resolver) func(*Options) {
	return func(o *Options) {
		o.Secrets = res
		o.Probe = probe.NewProber(builtin.NewRegistry(o.Store.Current().Policy), res)
	}
}

// envSecrets resolves only the named environment variables.
func envSecrets(set ...string) *secrets.Resolver {
	m := map[string]bool{}
	for _, s := range set {
		m[s] = true
	}
	return &secrets.Resolver{Env: func(k string) string {
		if m[k] {
			return "value-of-" + k
		}
		return ""
	}}
}

type providerResp struct {
	Provider map[string]any   `json:"provider"`
	ETag     string           `json:"etag"`
	Warnings []config.Problem `json:"warnings"`
}

func decodeProviderResp(t *testing.T, raw []byte) providerResp {
	t.Helper()
	var out providerResp
	require.NoError(t, json.Unmarshal(raw, &out), string(raw))
	return out
}

const newProvider = `{"id":"b","type":"fake","keys":["env:KB1"],"fake":{"models":["m1","m2"],"script":["ok"]}}`

func TestProvidersListHasNoSecrets(t *testing.T) {
	const plain = "sk-live-PLAINTEXTONDISK0123456789"
	t.Setenv("FRAPTO_T4_SECRET", "env-secret-value-must-not-appear")
	doc := strings.Replace(baseTOML, `keys = ["env:KA1"]`, `keys = ["env:FRAPTO_T4_SECRET"]`, 1)
	e := newCfgEnv(t, doc, withProbe(envSecrets("FRAPTO_T4_SECRET")))
	resp, raw := e.call(t, http.MethodGet, "/admin/v1/providers", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, config.ETagOf([]byte(doc)), resp.Header.Get("ETag"))
	require.NotContains(t, string(raw), "env-secret-value-must-not-appear")
	var list struct {
		Providers []map[string]any `json:"providers"`
	}
	require.NoError(t, json.Unmarshal(raw, &list))
	require.Len(t, list.Providers, 1)
	require.Equal(t, "a", list.Providers[0]["id"])
	require.Equal(t, []any{"env:FRAPTO_T4_SECRET"}, list.Providers[0]["keys"], "references stay references")
	require.Equal(t, map[string]any{"category": "chat", "base_url": ""}, list.Providers[0]["effective"])

	// A hand-written plaintext key never comes back, in any provider response.
	bad := strings.Replace(doc, `keys = ["env:FRAPTO_T4_SECRET"]`, `keys = ["env:FRAPTO_T4_SECRET", "`+plain+`"]`, 1)
	require.NoError(t, os.WriteFile(e.path, []byte(bad), 0o600))
	for _, p := range []string{"/admin/v1/providers", "/admin/v1/providers/a"} {
		resp, raw = e.call(t, http.MethodGet, p, "", nil)
		require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
		require.NotContains(t, string(raw), plain, p)
		require.Contains(t, string(raw), config.Redacted)
	}
	require.NotContains(t, e.logs.String(), plain)
}

func TestToolProviderEffectiveDefaults(t *testing.T) {
	doc := baseTOML + "\n[[providers]]\nid = \"tv\"\ntype = \"tavily\"\nkeys = [\"env:T\"]\n"
	e := newCfgEnv(t, doc)
	resp, raw := e.call(t, http.MethodGet, "/admin/v1/providers/tv", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	got := decodeProviderResp(t, raw)
	require.Equal(t, map[string]any{"category": "search", "base_url": "https://api.tavily.com"}, got.Provider["effective"])
	_, hasBase := got.Provider["base_url"]
	require.False(t, hasBase, "the document's own value is not defaulted")
}

func TestCreateProviderThenGet(t *testing.T) {
	e := newCfgEnv(t, baseTOML, withProbe(envSecrets("KB1")))
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", newProvider, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	require.Equal(t, "/admin/v1/providers/b", resp.Header.Get("Location"))
	got := decodeProviderResp(t, raw)
	require.Equal(t, "b", got.Provider["id"])
	require.Equal(t, got.ETag, resp.Header.Get("ETag"))
	require.Equal(t, config.ETagOf(e.disk(t)), got.ETag)
	require.NotNil(t, got.Warnings)
	require.Empty(t, got.Warnings)

	resp, raw = e.call(t, http.MethodGet, "/admin/v1/providers/b", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, got.ETag, resp.Header.Get("ETag"))
	require.Equal(t, "b", decodeProviderResp(t, raw).Provider["id"])

	// it is in the file and in force, once
	require.Contains(t, string(e.disk(t)), `id = "b"`)
	_, ok := e.store.Current().Provider("b")
	require.True(t, ok)
	require.Equal(t, got.ETag, e.mgr.ActiveETag())
	bak, ok := e.bak(t)
	require.True(t, ok)
	require.Equal(t, baseTOML, string(bak))
}

func TestCreateProviderDuplicate409(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", `{"id":"a","type":"fake"}`, jsonCT)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "already_exists", typ)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestCreateProviderInvalid422Problems(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	for name, body := range map[string]string{
		"unknown type":                   `{"id":"x","type":"nope"}`,
		"no id":                          `{"type":"fake"}`,
		"openai-compat without base_url": `{"id":"x","type":"openai-compat"}`,
		"bad key ref":                    `{"id":"x","type":"fake","keys":["groq"]}`,
		"slash in id":                    `{"id":"x/y","type":"fake"}`,
	} {
		resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", body, jsonCT)
		require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, "%s: %s", name, raw)
		typ, problems := errBody(t, raw)
		require.Equal(t, "invalid_config", typ, name)
		require.NotEmpty(t, problems, name)
	}
	require.Equal(t, baseTOML, string(e.disk(t)), "an invalid provider writes nothing")
	_, hasBak := e.bak(t)
	require.False(t, hasBak)
	// bad bodies are 400/413/415, not 422
	for body, want := range map[string]int{`{`: 400, `[]`: 400, `{"id":"x","type":"fake","nope":1}`: 400} {
		resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", body, jsonCT)
		require.Equal(t, want, resp.StatusCode, "%s: %s", body, raw)
	}
	resp, _ := e.call(t, http.MethodPost, "/admin/v1/providers", newProvider, map[string]string{"Content-Type": "text/plain"})
	require.Equal(t, http.StatusUnsupportedMediaType, resp.StatusCode)
	big := `{"id":"x","type":"fake","fake":{"script":["` + strings.Repeat("a", 70<<10) + `"]}}`
	resp, _ = e.call(t, http.MethodPost, "/admin/v1/providers", big, jsonCT)
	require.Equal(t, http.StatusRequestEntityTooLarge, resp.StatusCode)
}

func TestCreateProviderPlaintextKeyRejected(t *testing.T) {
	const plain = "sk-live-TYPEDINTOTHEBODY0123456789"
	e := newCfgEnv(t, baseTOML)
	for name, body := range map[string]string{
		"key":            `{"id":"x","type":"fake","keys":["` + plain + `"]}`,
		"header literal": `{"id":"x","type":"fake","headers":{"Authorization":"Bearer ` + plain + `"}}`,
		"x-custom value": `{"id":"x","type":"fake","headers":{"X-Token":"` + plain + `"}}`,
		"userinfo":       `{"id":"x","type":"openai-compat","base_url":"https://user:` + plain + `@api.example.com/v1"}`,
		"query secret":   `{"id":"x","type":"openai-compat","base_url":"https://api.example.com/v1?api_key=` + plain + `"}`,
		"secret as id":   `{"id":"` + plain + `","type":"fake"}`,
	} {
		resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", body, jsonCT)
		require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, "%s: %s", name, raw)
		require.NotContains(t, string(raw), plain, name)
		require.NotContains(t, strings.ToLower(string(raw)), "typedintothebody", name)
	}
	require.Equal(t, baseTOML, string(e.disk(t)))
	require.NotContains(t, e.logs.String(), plain)
}

func TestCreateProviderWarnsUnresolvedKeyRef(t *testing.T) {
	e := newCfgEnv(t, baseTOML, withProbe(envSecrets("KA1")))
	body := `{"id":"b","type":"fake","keys":["env:KB_MISSING","env:KA1"],"headers":{"X-Org":"env:ORG_MISSING"}}`
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", body, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	got := decodeProviderResp(t, raw)
	var paths []string
	for _, w := range got.Warnings {
		require.Equal(t, config.SeverityWarning, w.Severity)
		paths = append(paths, w.Path)
	}
	require.Contains(t, paths, "keys[0]")
	require.NotContains(t, paths, "keys[1]", "a reference that resolves is not a warning")
	require.Contains(t, paths, "headers")
	require.NotContains(t, mustJSON(t, got.Warnings), "KB_MISSING", "a warning does not repeat the reference")
}

func TestProviderCreateWithoutResolverHasNoUnresolvedWarnings(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", `{"id":"b","type":"fake","keys":["env:X_MISSING"]}`, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	require.Empty(t, decodeProviderResp(t, raw).Warnings)
}

func TestUpdateProviderReplacesIt(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/providers/a", `{"id":"a","type":"fake","keys":["env:KA2"],"fake":{"models":["z"]}}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	got := decodeProviderResp(t, raw)
	require.Equal(t, []any{"env:KA2"}, got.Provider["keys"])
	require.Equal(t, got.ETag, resp.Header.Get("ETag"))
	p, _ := e.store.Current().Provider("a")
	require.Equal(t, []string{"env:KA2"}, p.Keys)
	// the route that uses it is untouched
	r, ok := e.store.Current().Route("fast")
	require.True(t, ok)
	require.Equal(t, "a/m", r.Targets[0].Model)
}

func TestUpdateProviderOmittedIDMeansThePathID(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/providers/a", `{"type":"fake","keys":["env:KA9"]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, "a", decodeProviderResp(t, raw).Provider["id"])
}

func TestUpdateProviderIDChange400(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/providers/a", `{"id":"renamed","type":"fake"}`, jsonCT)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "invalid_request", typ)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestUpdateUnknownProvider404(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/providers/nope", `{"id":"nope","type":"fake"}`, jsonCT)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "not_found", typ)
	resp, _ = e.call(t, http.MethodGet, "/admin/v1/providers/nope", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
	resp, _ = e.call(t, http.MethodDelete, "/admin/v1/providers/nope", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestUpdateProviderInvalid422(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	// the route's target is a chat model: the provider cannot become a search one
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/providers/a", `{"id":"a","type":"fake","category":"search"}`, jsonCT)
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestDeleteProviderInUse409(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodDelete, "/admin/v1/providers/a", "", nil)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	var body struct {
		Error struct {
			Type   string   `json:"type"`
			Routes []string `json:"routes"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(raw, &body))
	require.Equal(t, "in_use", body.Error.Type)
	require.Equal(t, []string{"fast"}, body.Error.Routes)
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestDeleteProviderInUseByProviderTarget(t *testing.T) {
	doc := baseTOML + "\n[[providers]]\nid = \"tv\"\ntype = \"fake\"\ncategory = \"search\"\n\n[[routes]]\nname = \"web\"\ncategory = \"search\"\ntargets = [{ provider = \"tv\" }]\n"
	e := newCfgEnv(t, doc)
	resp, raw := e.call(t, http.MethodDelete, "/admin/v1/providers/tv", "", nil)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	require.Contains(t, string(raw), `"web"`)
}

func TestDeleteProviderRemovesIt(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", newProvider, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	resp, raw = e.call(t, http.MethodDelete, "/admin/v1/providers/b", "", nil)
	require.Equal(t, http.StatusNoContent, resp.StatusCode, string(raw))
	require.Equal(t, config.ETagOf(e.disk(t)), resp.Header.Get("ETag"))
	require.Empty(t, raw)
	_, ok := e.store.Current().Provider("b")
	require.False(t, ok)
	require.NotContains(t, string(e.disk(t)), `id = "b"`)
	resp, _ = e.call(t, http.MethodGet, "/admin/v1/providers/b", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestProviderMutationIfMatchOptional(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", newProvider, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))

	// with the current tag it works too
	tag := config.ETagOf(e.disk(t))
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/providers/b", `{"id":"b","type":"fake","keys":["env:KB2"]}`,
		hdrs("Content-Type", "application/json", "If-Match", tag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
}

func TestProviderMutationStaleIfMatch412(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	stale := config.ETagOf(e.disk(t))
	require.NoError(t, os.WriteFile(e.path, []byte(baseTOML+"\n# edited by hand\n"), 0o600))
	after := e.disk(t)
	for _, c := range []struct{ method, path, body string }{
		{http.MethodPost, "/admin/v1/providers", newProvider},
		{http.MethodPut, "/admin/v1/providers/a", `{"id":"a","type":"fake"}`},
		{http.MethodDelete, "/admin/v1/providers/a", ""},
	} {
		resp, raw := e.call(t, c.method, c.path, c.body, hdrs("Content-Type", "application/json", "If-Match", stale))
		require.Equal(t, http.StatusPreconditionFailed, resp.StatusCode, "%s %s: %s", c.method, c.path, raw)
		typ, _ := errBody(t, raw)
		require.Equal(t, "precondition_failed", typ)
	}
	require.Equal(t, string(after), string(e.disk(t)), "not one byte written")
	_, hasBak := e.bak(t)
	require.False(t, hasBak)
}

func TestProviderMutationBadIfMatchIs428(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	for _, v := range []string{"*", `W/"abc"`, `"a", "b"`, "abc"} {
		resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", newProvider, hdrs("Content-Type", "application/json", "If-Match", v))
		require.Equal(t, http.StatusPreconditionRequired, resp.StatusCode, "%q: %s", v, raw)
	}
	require.Equal(t, baseTOML, string(e.disk(t)))
}

func TestProviderCreateConcurrentAllLand(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	const n = 12
	var wg sync.WaitGroup
	codes := make([]int, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			body := `{"id":"p` + strconv.Itoa(i) + `","type":"fake"}`
			resp, _ := e.callQuiet(t, http.MethodPost, "/admin/v1/providers", body, jsonCT)
			codes[i] = resp.StatusCode
		}()
	}
	wg.Wait()
	for _, c := range codes {
		require.Equal(t, http.StatusCreated, c)
	}
	require.Len(t, e.store.Current().Providers, n+1, "a read-modify-write under the lock loses nothing")
}

func TestProviderIDCharsetEnforcedOnCreateOnly(t *testing.T) {
	doc := strings.Replace(baseTOML, `id = "a"`, `id = "legacy é"`, 1)
	doc = strings.Replace(doc, `model = "a/m"`, `model = "legacy é/m"`, 1)
	e := newCfgEnv(t, doc)

	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", `{"id":"bad id!","type":"fake"}`, jsonCT)
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	_, problems := errBody(t, raw)
	require.NotEmpty(t, problems)
	require.NotContains(t, string(raw), "bad id!")
	require.Equal(t, doc, string(e.disk(t)))
	for _, id := range []string{strings.Repeat("a", 65), "-lead", ".dot"} {
		resp, _ = e.call(t, http.MethodPost, "/admin/v1/providers", `{"id":"`+id+`","type":"fake"}`, jsonCT)
		require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, id)
	}
	for _, id := range []string{"ok", "A1", "a.b_c-d", strings.Repeat("a", 64)} {
		resp, raw = e.call(t, http.MethodPost, "/admin/v1/providers", `{"id":"`+id+`","type":"fake"}`, jsonCT)
		require.Equal(t, http.StatusCreated, resp.StatusCode, "%s: %s", id, raw)
	}

	// The provider that was already there keeps working, with a warning.
	resp, raw = e.call(t, http.MethodGet, "/admin/v1/providers/legacy%20%C3%A9", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/providers/legacy%20%C3%A9", `{"id":"legacy é","type":"fake","keys":["env:KA2"]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	got := decodeProviderResp(t, raw)
	require.NotEmpty(t, got.Warnings)
	require.Contains(t, got.Warnings[0].Message, "naming rule")
}

func TestProviderEndpointsNotAvailableWithoutManager(t *testing.T) {
	e := newCfgEnv(t, baseTOML, func(o *Options) { o.Config = nil })
	for _, w := range []walked{
		{http.MethodGet, "/admin/v1/providers"}, {http.MethodPost, "/admin/v1/providers"},
		{http.MethodGet, "/admin/v1/providers/x"}, {http.MethodPut, "/admin/v1/providers/x"},
		{http.MethodDelete, "/admin/v1/providers/x"}, {http.MethodPost, "/admin/v1/providers/x:test"},
	} {
		resp, raw := e.walkReq(t, w, testToken)
		require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
	}
}

func TestProviderRoutesAreInTheAdminGroup(t *testing.T) {
	e := newCfgEnv(t, baseTOML, withScopes)
	got := map[walked]bool{}
	for _, w := range adminRoutesOf(t, e.handler) {
		got[w] = true
	}
	for _, w := range []walked{
		{http.MethodGet, "/admin/v1/providers"}, {http.MethodPost, "/admin/v1/providers"},
		{http.MethodGet, "/admin/v1/providers/x"}, {http.MethodPut, "/admin/v1/providers/x"},
		{http.MethodDelete, "/admin/v1/providers/x"}, {http.MethodPost, "/admin/v1/providers/x:test"},
	} {
		require.True(t, got[w], "the route walk must see %s %s", w.method, w.path)
		resp, raw := e.walkReq(t, w, chatOnlyToken)
		require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
		resp, raw = e.walkReq(t, w, "")
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
	}
}

// ---- :test -----------------------------------------------------------------

func TestProviderTestEndpoint(t *testing.T) {
	e := newCfgEnv(t, baseTOML, withProbe(envSecrets("KB1", "KB2")))
	body := `{"id":"b","type":"fake","keys":["env:KB1","env:KB2","env:KB_GONE"],"fake":{"models":["m1","m2"]}}`
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", body, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))

	resp, raw = e.call(t, http.MethodPost, "/admin/v1/providers/b:test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var r probe.Result
	require.NoError(t, json.Unmarshal(raw, &r), string(raw))
	require.False(t, r.OK, "one key does not resolve")
	require.Equal(t, probe.KindListModels, r.Kind)
	require.Equal(t, 2, r.Models)
	require.Len(t, r.Keys, 3)
	require.True(t, r.Keys[0].OK)
	require.Equal(t, probe.ClassKeyUnavailable, r.Keys[2].Class)
	require.NotContains(t, string(raw), "value-of-KB1", "never a key value")

	resp, raw = e.call(t, http.MethodPost, "/admin/v1/providers/a:test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, "no-store", resp.Header.Get("Cache-Control"))
}

func TestProviderTestUnknown404(t *testing.T) {
	e := newCfgEnv(t, baseTOML, withProbe(envSecrets()))
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers/ghost:test", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "not_found", typ)
}

func TestProviderTestNotAvailableWithoutProbe(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers/a:test", "", nil)
	require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, string(raw))
}

// A tool provider is billed per call: testing it only resolves its keys.
func TestProviderTestToolProviderMakesNoUpstreamCall(t *testing.T) {
	var hits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer up.Close()
	doc := baseTOML + "\n[[providers]]\nid = \"tv\"\ntype = \"tavily\"\nbase_url = \"" + up.URL + "\"\nkeys = [\"env:TV\"]\n"
	e := newCfgEnv(t, doc, withProbe(envSecrets("TV")))
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers/tv:test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var r probe.Result
	require.NoError(t, json.Unmarshal(raw, &r))
	require.True(t, r.OK)
	require.Equal(t, probe.KindResolveOnly, r.Kind)
	require.Zero(t, hits.Load())
	require.NotContains(t, string(raw), up.URL)
}

// An upstream failure comes back as a class and a status, with none of what
// the upstream said and none of the URL.
func TestProviderTestUpstreamErrorNeverEchoed(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":{"message":"Incorrect API key provided: sk-UPSTREAMECHO123"}}`))
	}))
	defer up.Close()
	doc := baseTOML + "\n[[providers]]\nid = \"oc\"\ntype = \"openai-compat\"\nbase_url = \"" + up.URL + "/v1\"\nkeys = [\"env:OC\"]\n"
	e := newCfgEnv(t, doc, withProbe(envSecrets("OC")))
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers/oc:test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var r probe.Result
	require.NoError(t, json.Unmarshal(raw, &r))
	require.False(t, r.OK)
	require.Equal(t, "auth", r.Class)
	require.Equal(t, 401, r.Keys[0].Status)
	for _, bad := range []string{"UPSTREAMECHO", "Incorrect", up.URL, "value-of-OC"} {
		require.NotContains(t, string(raw), bad)
	}
	require.NotContains(t, e.logs.String(), "UPSTREAMECHO")
}

// blockingAdapter lists models only when released.
type blockingAdapter struct {
	started chan string
	release chan struct{}
}

func (b *blockingAdapter) Chat(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (*ir.ChatResponse, error) {
	return nil, nil
}

func (b *blockingAdapter) ChatStream(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (ir.ChunkStream, error) {
	return nil, nil
}

func (b *blockingAdapter) ListModels(ctx context.Context, p *config.Provider, _ secrets.Secret) ([]string, error) {
	b.started <- p.ID
	select {
	case <-b.release:
		return []string{"m"}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestProviderTestBusyIs429(t *testing.T) {
	b := &blockingAdapter{started: make(chan string, 8), release: make(chan struct{})}
	doc := "version = 1\n"
	for i := 1; i <= 5; i++ {
		doc += "[[providers]]\nid = \"p" + strconv.Itoa(i) + "\"\ntype = \"fake\"\n"
	}
	e := newCfgEnv(t, doc, func(o *Options) {
		reg := chat.NewRegistry()
		reg.Register("fake", b)
		o.Probe = probe.NewProber(reg, envSecrets())
	})
	var wg sync.WaitGroup
	for i := 1; i <= probe.MaxConcurrent; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resp, raw := e.callQuiet(t, http.MethodPost, "/admin/v1/providers/p"+strconv.Itoa(i)+":test", "", nil)
			assert.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
		}()
	}
	for i := 0; i < probe.MaxConcurrent; i++ {
		select {
		case <-b.started:
		case <-time.After(10 * time.Second):
			t.Fatal("probes did not start")
		}
	}
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers/p5:test", "", nil)
	require.Equal(t, http.StatusTooManyRequests, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "busy", typ)
	close(b.release)
	wg.Wait()
	resp, raw = e.call(t, http.MethodPost, "/admin/v1/providers/p5:test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
}

// callQuiet is call for goroutines other than the test's: it fails with assert
// (which may be called there), and returns a zero response on error.
func (e *cfgEnv) callQuiet(t *testing.T, method, path, body string, hdr map[string]string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequest(method, e.srv.URL+path, strings.NewReader(body))
	if !assert.NoError(t, err) {
		return &http.Response{}, nil
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := e.srv.Client().Do(req)
	if !assert.NoError(t, err) {
		return &http.Response{}, nil
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp, b
}

func TestDeleteProviderInUseByAlias(t *testing.T) {
	doc := baseTOML + `
[[providers]]
id = "b"
type = "fake"

[aliases]
gpt = "b/m"
fast2 = "fast"
auto = "frapto/auto"
viaroute = "route:fast"
other = "bb/m"
`
	e := newCfgEnv(t, doc)
	resp, raw := e.call(t, http.MethodDelete, "/admin/v1/providers/b", "", nil)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	var body struct {
		Error struct {
			Type    string   `json:"type"`
			Routes  []string `json:"routes"`
			Aliases []string `json:"aliases"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(raw, &body))
	require.Equal(t, "in_use", body.Error.Type)
	require.Equal(t, []string{}, body.Error.Routes, "routes is always a list")
	require.Equal(t, []string{"gpt"}, body.Error.Aliases, "only an alias that names the provider: not a route, route: or frapto/auto, not bb/")
	require.Equal(t, doc, string(e.disk(t)))
}

func TestDeleteProviderInUseListsEveryRoute(t *testing.T) {
	doc := baseTOML + `
[[providers]]
id = "b"
type = "fake"

[[routes]]
name = "r1"
targets = [{ model = "a/m" }, { model = "b/m" }]

[[routes]]
name = "r2"
targets = [{ model = "a/m" }]

[[routes]]
name = "r3"
targets = [{ model = "b/m" }]
`
	e := newCfgEnv(t, doc)
	resp, raw := e.call(t, http.MethodDelete, "/admin/v1/providers/b", "", nil)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	var body struct {
		Error struct {
			Routes  []string `json:"routes"`
			Aliases []string `json:"aliases"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(raw, &body))
	require.Equal(t, []string{"r1", "r3"}, body.Error.Routes)
	require.Equal(t, []string{}, body.Error.Aliases)
	require.Equal(t, doc, string(e.disk(t)))
}

func TestGetProviderWarningsIsAList(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	_, raw := e.call(t, http.MethodGet, "/admin/v1/providers/a", "", nil)
	require.Contains(t, string(raw), `"warnings":[]`)
}

// A reference check that hangs (here: the environment hook) must not hang the
// response: the warning is dropped.
func TestProviderWarningsAreBoundedInTime(t *testing.T) {
	old := warnTimeout
	warnTimeout = 30 * time.Millisecond
	t.Cleanup(func() { warnTimeout = old })
	block := make(chan struct{})
	t.Cleanup(func() { close(block) })
	res := &secrets.Resolver{Env: func(string) string { <-block; return "" }}
	e := newCfgEnv(t, baseTOML, withProbe(res))
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers", `{"id":"b","type":"fake","keys":["env:HANGS"]}`, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	require.Empty(t, decodeProviderResp(t, raw).Warnings)
}

// A key reference that never resolves (a locked keychain, a FIFO behind file:)
// is a 504 keychain_timeout after the handler's time, and the Relay goes on.
func TestProviderTestKeychainTimeout504(t *testing.T) {
	old := keychainTimeout
	keychainTimeout = 50 * time.Millisecond
	t.Cleanup(func() { keychainTimeout = old })
	block := make(chan struct{})
	t.Cleanup(func() { close(block) })
	res := &secrets.Resolver{Env: func(k string) string {
		if k == "HANGS" {
			<-block
		}
		return "v"
	}}
	e := newCfgEnv(t, baseTOML+"\n[[providers]]\nid = \"h\"\ntype = \"fake\"\nkeys = [\"env:HANGS\"]\n", withProbe(res))
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/providers/h:test", "", nil)
	require.Equal(t, http.StatusGatewayTimeout, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "keychain_timeout", typ)
	// other providers are still testable
	resp, raw = e.call(t, http.MethodPost, "/admin/v1/providers/a:test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
}
