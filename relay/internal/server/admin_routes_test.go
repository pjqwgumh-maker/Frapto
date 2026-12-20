// SPDX-License-Identifier: Apache-2.0
package server

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// routesDoc has two chat providers, one search provider and the routes "fast"
// (the default chat route) and "other".
const routesDoc = baseTOML + `
[[providers]]
id = "b"
type = "fake"
keys = ["env:KB1"]

[[providers]]
id = "tv"
type = "fake"
category = "search"

[[routes]]
name = "other"
targets = [{ model = "b/m" }]
`

type routeResp struct {
	Route    map[string]any   `json:"route"`
	ETag     string           `json:"etag"`
	Warnings []config.Problem `json:"warnings"`
}

func decodeRouteResp(t *testing.T, raw []byte) routeResp {
	t.Helper()
	var out routeResp
	require.NoError(t, json.Unmarshal(raw, &out), string(raw))
	return out
}

func simulateModels(t *testing.T, e *cfgEnv, name string) []string {
	t.Helper()
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes/"+name+":simulate", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		Attempts []struct {
			Target string `json:"target"`
		} `json:"attempts"`
	}
	require.NoError(t, json.Unmarshal(raw, &out), string(raw))
	var ms []string
	for _, a := range out.Attempts {
		ms = append(ms, a.Target)
	}
	return ms
}

func TestRoutesListAndGet(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodGet, "/admin/v1/routes", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, config.ETagOf([]byte(routesDoc)), resp.Header.Get("ETag"))
	var list struct {
		Routes []config.Route `json:"routes"`
		ETag   string         `json:"etag"`
	}
	require.NoError(t, json.Unmarshal(raw, &list))
	require.Len(t, list.Routes, 2)
	require.Equal(t, "fast", list.Routes[0].Name)
	require.Equal(t, resp.Header.Get("ETag"), list.ETag)

	resp, raw = e.call(t, http.MethodGet, "/admin/v1/routes/other", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	got := decodeRouteResp(t, raw)
	require.Equal(t, "other", got.Route["name"])
	require.Equal(t, resp.Header.Get("ETag"), got.ETag)
	require.NotNil(t, got.Warnings)

	resp, _ = e.call(t, http.MethodGet, "/admin/v1/routes/nope", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestCreateRouteThenSimulate(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes",
		`{"name":"mine","targets":[{"model":"b/m"},{"model":"a/m"}]}`, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	require.Equal(t, "/admin/v1/routes/mine", resp.Header.Get("Location"))
	got := decodeRouteResp(t, raw)
	require.Equal(t, "mine", got.Route["name"])
	require.Equal(t, resp.Header.Get("ETag"), got.ETag)
	require.Equal(t, config.ETagOf(e.disk(t)), got.ETag)
	require.NotNil(t, got.Warnings)
	require.Contains(t, string(e.disk(t)), `name = "mine"`)
	_, ok := e.store.Current().Route("mine")
	require.True(t, ok)
	require.Equal(t, []string{"b/m", "a/m"}, simulateModels(t, e, "mine"))
}

func TestCreateRouteDuplicate409(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes", `{"name":"fast","targets":[{"model":"a/m"}]}`, jsonCT)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "already_exists", typ)
	require.Equal(t, routesDoc, string(e.disk(t)))
}

func TestCreateRouteInvalidTargetProvider422(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes", `{"name":"x","targets":[{"model":"ghost/m"}]}`, jsonCT)
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	typ, problems := errBody(t, raw)
	require.Equal(t, "invalid_config", typ)
	require.NotEmpty(t, problems)
	resp, raw = e.call(t, http.MethodPost, "/admin/v1/routes", `{"name":"x","targets":[{"provider":"ghost"}]}`, jsonCT)
	require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, string(raw))
	require.Equal(t, routesDoc, string(e.disk(t)))
}

func TestCreateRouteCategoryMismatch422(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	// a search route pointing at a chat provider, and a chat route at a search one
	for _, body := range []string{
		`{"name":"x","category":"search","targets":[{"model":"a/m"}]}`,
		`{"name":"x","category":"chat","targets":[{"provider":"tv"}]}`,
	} {
		resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes", body, jsonCT)
		require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, "%s: %s", body, raw)
		_, problems := errBody(t, raw)
		require.NotEmpty(t, problems)
	}
	require.Equal(t, routesDoc, string(e.disk(t)))
}

func TestRouteNameWithColonRejected(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	for _, name := range []string{"a:simulate", "a/b", "a b", ""} {
		body := mustJSON(t, map[string]any{"name": name, "targets": []map[string]string{{"model": "a/m"}}})
		resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes", body, jsonCT)
		require.Equal(t, http.StatusUnprocessableEntity, resp.StatusCode, "%q: %s", name, raw)
	}
	require.Equal(t, routesDoc, string(e.disk(t)))
}

func TestUpdateRouteReorderTargets(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes", `{"name":"mine","targets":[{"model":"a/m"},{"model":"b/m"}]}`, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	require.Equal(t, []string{"a/m", "b/m"}, simulateModels(t, e, "mine"))

	resp, raw = e.call(t, http.MethodPut, "/admin/v1/routes/mine", `{"name":"mine","targets":[{"model":"b/m"},{"model":"a/m"}]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, config.ETagOf(e.disk(t)), decodeRouteResp(t, raw).ETag)
	require.Equal(t, []string{"b/m", "a/m"}, simulateModels(t, e, "mine"))

	// an omitted name means the path's
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/routes/mine", `{"targets":[{"model":"a/m"}]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, []string{"a/m"}, simulateModels(t, e, "mine"))

	resp, _ = e.call(t, http.MethodPut, "/admin/v1/routes/ghost", `{"targets":[{"model":"a/m"}]}`, jsonCT)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestUpdateRouteRenameRejected400(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/routes/other", `{"name":"renamed","targets":[{"model":"b/m"}]}`, jsonCT)
	require.Equal(t, http.StatusBadRequest, resp.StatusCode, string(raw))
	require.Equal(t, routesDoc, string(e.disk(t)))
}

func TestUpdateRouteChatMaxDailyUSDWarns(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodPut, "/admin/v1/routes/other", `{"name":"other","targets":[{"model":"b/m","max_daily_usd":5}]}`, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	got := decodeRouteResp(t, raw)
	var found bool
	for _, w := range got.Warnings {
		if w.Message == config.ChatDailyCapWarning {
			found = true
		}
	}
	require.True(t, found, "warnings: %+v", got.Warnings)
	require.Contains(t, string(e.disk(t)), "max_daily_usd")
}

func TestDeleteRouteInUseByDefaults409(t *testing.T) {
	doc := routesDoc + "\n[aliases]\nsmart = \"route:other\"\nplain = \"other\"\n"
	e := newCfgEnv(t, doc)
	resp, raw := e.call(t, http.MethodDelete, "/admin/v1/routes/fast", "", nil)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	var body struct {
		Error struct {
			Type       string              `json:"type"`
			References map[string][]string `json:"references"`
		} `json:"error"`
	}
	require.NoError(t, json.Unmarshal(raw, &body))
	require.Equal(t, "in_use", body.Error.Type)
	require.Equal(t, []string{"chat"}, body.Error.References["defaults"])
	require.Empty(t, body.Error.References["aliases"])

	resp, raw = e.call(t, http.MethodDelete, "/admin/v1/routes/other", "", nil)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &body))
	require.Equal(t, []string{"plain", "smart"}, body.Error.References["aliases"])
	require.Empty(t, body.Error.References["defaults"])
	require.Equal(t, doc, string(e.disk(t)))
}

func TestDeleteRoute204(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodDelete, "/admin/v1/routes/other", "", nil)
	require.Equal(t, http.StatusNoContent, resp.StatusCode, string(raw))
	require.Equal(t, config.ETagOf(e.disk(t)), resp.Header.Get("ETag"))
	require.Empty(t, raw)
	_, ok := e.store.Current().Route("other")
	require.False(t, ok)
	resp, _ = e.call(t, http.MethodGet, "/admin/v1/routes/other", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
	resp, _ = e.call(t, http.MethodDelete, "/admin/v1/routes/other", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode)
}

func TestRouteMutationStaleIfMatch412(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	stale := config.ETagOf(e.disk(t))
	require.NoError(t, os.WriteFile(e.path, []byte(routesDoc+"\n# edited by hand\n"), 0o600))
	after := e.disk(t)
	for _, c := range []struct{ method, path, body string }{
		{http.MethodPost, "/admin/v1/routes", `{"name":"x","targets":[{"model":"a/m"}]}`},
		{http.MethodPut, "/admin/v1/routes/other", `{"name":"other","targets":[{"model":"a/m"}]}`},
		{http.MethodDelete, "/admin/v1/routes/other", ""},
	} {
		resp, raw := e.call(t, c.method, c.path, c.body, hdrs("Content-Type", "application/json", "If-Match", stale))
		require.Equal(t, http.StatusPreconditionFailed, resp.StatusCode, "%s %s: %s", c.method, c.path, raw)
	}
	require.Equal(t, string(after), string(e.disk(t)))
	for _, v := range []string{"*", `W/"abc"`} {
		resp, _ := e.call(t, http.MethodDelete, "/admin/v1/routes/other", "", hdrs("If-Match", v))
		require.Equal(t, http.StatusPreconditionRequired, resp.StatusCode, v)
	}
}

// chi must route "{name}:simulate" and "{name}" apart, in both orders of use.
func TestSimulateStillWorksWithCRUDRoutes(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	require.Equal(t, []string{"a/m"}, simulateModels(t, e, "fast"))
	resp, raw := e.call(t, http.MethodGet, "/admin/v1/routes/fast", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, "fast", decodeRouteResp(t, raw).Route["name"])
	// simulate is POST only, the CRUD path is not simulate
	resp, _ = e.call(t, http.MethodGet, "/admin/v1/routes/fast:simulate", "", nil)
	require.NotEqual(t, http.StatusOK, resp.StatusCode)
	resp, raw = e.call(t, http.MethodPost, "/admin/v1/routes/ghost:simulate", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, string(raw))
	// a route created through the API is simulated too
	resp, raw = e.call(t, http.MethodPost, "/admin/v1/routes", `{"name":"simulate","targets":[{"model":"b/m"}]}`, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	require.Equal(t, []string{"b/m"}, simulateModels(t, e, "simulate"))
	resp, raw = e.call(t, http.MethodGet, "/admin/v1/routes/simulate", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
}

func TestRoutesRequireAdminScope(t *testing.T) {
	e := newCfgEnv(t, routesDoc, withScopes)
	got := map[walked]bool{}
	for _, w := range adminRoutesOf(t, e.handler) {
		got[w] = true
	}
	for _, w := range []walked{
		{http.MethodGet, "/admin/v1/routes"}, {http.MethodPost, "/admin/v1/routes"},
		{http.MethodGet, "/admin/v1/routes/x"}, {http.MethodPut, "/admin/v1/routes/x"},
		{http.MethodDelete, "/admin/v1/routes/x"}, {http.MethodPost, "/admin/v1/routes/x:simulate"},
	} {
		require.True(t, got[w], "the route walk must see %s %s", w.method, w.path)
		resp, raw := e.walkReq(t, w, chatOnlyToken)
		require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
		resp, raw = e.walkReq(t, w, "")
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
	}
}

func TestRouteEndpointsNotAvailableWithoutManager(t *testing.T) {
	e := newCfgEnv(t, routesDoc, func(o *Options) { o.Config = nil })
	for _, w := range []walked{
		{http.MethodGet, "/admin/v1/routes"}, {http.MethodPost, "/admin/v1/routes"},
		{http.MethodGet, "/admin/v1/routes/x"}, {http.MethodPut, "/admin/v1/routes/x"},
		{http.MethodDelete, "/admin/v1/routes/x"},
	} {
		resp, raw := e.walkReq(t, w, testToken)
		require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
	}
}

// A hand-written file can hold route names the API would not create. They are
// listed, and reachable through escaped path segments.
func TestLegacyRouteNamesViaEscapedPaths(t *testing.T) {
	doc := baseTOML + `
[[routes]]
name = "a b"
targets = [{ model = "a/m" }]

[[routes]]
name = "a:simulate"
targets = [{ model = "a/m" }]

[[routes]]
name = "a/b"
targets = [{ model = "a/m" }]
`
	for _, c := range []struct{ name, esc string }{
		{"a b", "a%20b"}, {"a:simulate", "a%3Asimulate"}, {"a/b", "a%2Fb"},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newCfgEnv(t, doc)
			resp, raw := e.call(t, http.MethodGet, "/admin/v1/routes/"+c.esc, "", nil)
			require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
			require.Equal(t, c.name, decodeRouteResp(t, raw).Route["name"])

			// unchanged legacy name passes the strict naming rule
			body := mustJSON(t, map[string]any{"name": c.name, "targets": []map[string]string{{"model": "a/m"}, {"model": "a/m"}}})
			resp, raw = e.call(t, http.MethodPut, "/admin/v1/routes/"+c.esc, body, jsonCT)
			require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
			require.Equal(t, c.name, decodeRouteResp(t, raw).Route["name"])
			require.Len(t, decodeRouteResp(t, raw).Route["targets"], 2)

			resp, raw = e.call(t, http.MethodDelete, "/admin/v1/routes/"+c.esc, "", nil)
			require.Equal(t, http.StatusNoContent, resp.StatusCode, string(raw))
			_, ok := e.store.Current().Route(c.name)
			require.False(t, ok)
		})
	}
}

func TestDeleteRouteInUseByOtherDefaults(t *testing.T) {
	doc := routesDoc + `
[[providers]]
id = "im"
type = "fake"
category = "image"

[[providers]]
id = "vd"
type = "fake"
category = "video"

[[routes]]
name = "web"
category = "search"
targets = [{ provider = "tv" }]

[[routes]]
name = "pics"
category = "image"
targets = [{ provider = "im" }]

[[routes]]
name = "clips"
category = "video"
targets = [{ provider = "vd" }]
`
	doc = replaceDefaults(doc, "search = \"web\"\nimage = \"pics\"\nvideo = \"clips\"\n")
	for name, key := range map[string]string{"web": "search", "pics": "image", "clips": "video"} {
		e := newCfgEnv(t, doc)
		resp, raw := e.call(t, http.MethodDelete, "/admin/v1/routes/"+name, "", nil)
		require.Equal(t, http.StatusConflict, resp.StatusCode, "%s: %s", name, raw)
		var body struct {
			Error struct {
				References map[string][]string `json:"references"`
			} `json:"error"`
		}
		require.NoError(t, json.Unmarshal(raw, &body))
		require.Equal(t, []string{key}, body.Error.References["defaults"], name)
	}
}

// replaceDefaults appends keys to the [defaults] table of doc (which ends in it).
func replaceDefaults(doc, extra string) string {
	i := strings.Index(doc, "[defaults]\nchat = \"fast\"\n")
	return doc[:i] + "[defaults]\nchat = \"fast\"\n" + extra + doc[i+len("[defaults]\nchat = \"fast\"\n"):]
}

func TestNonChatRouteMaxDailyUSDDoesNotWarn(t *testing.T) {
	e := newCfgEnv(t, routesDoc)
	resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes",
		`{"name":"web","category":"search","targets":[{"provider":"tv","max_daily_usd":5}]}`, jsonCT)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	for _, w := range decodeRouteResp(t, raw).Warnings {
		require.NotEqual(t, config.ChatDailyCapWarning, w.Message)
	}
	require.Contains(t, string(e.disk(t)), "max_daily_usd")
}

func TestSimulateLegacyRouteNameViaEscapedPath(t *testing.T) {
	doc := baseTOML + `
[[routes]]
name = "a b"
targets = [{ model = "a/m" }]

[[routes]]
name = "a/b"
targets = [{ model = "a/m" }]
`
	for _, c := range []struct{ name, esc string }{{"a b", "a%20b"}, {"a/b", "a%2Fb"}} {
		t.Run(c.name, func(t *testing.T) {
			e := newCfgEnv(t, doc)
			resp, raw := e.call(t, http.MethodPost, "/admin/v1/routes/"+c.esc+":simulate", "{}", jsonCT)
			require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
			require.Contains(t, string(raw), `"route":"`+c.name+`"`)
		})
	}
}
