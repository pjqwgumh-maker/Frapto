// SPDX-License-Identifier: Apache-2.0
package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestCORSPreflightAllowsPutAndIfMatch(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	for _, origin := range []string{"tauri://localhost", "http://tauri.localhost"} {
		// No Authorization header: a preflight carries none.
		req, err := http.NewRequest(http.MethodOptions, e.srv.URL+"/admin/v1/config", nil)
		require.NoError(t, err)
		req.Header.Set("Origin", origin)
		req.Header.Set("Access-Control-Request-Method", "PUT")
		req.Header.Set("Access-Control-Request-Headers", "authorization, content-type, if-match")
		resp, err := e.srv.Client().Do(req)
		require.NoError(t, err)
		_ = resp.Body.Close()
		require.Equal(t, http.StatusNoContent, resp.StatusCode)
		h := resp.Header
		require.Equal(t, origin, h.Get("Access-Control-Allow-Origin"))
		require.Contains(t, h.Values("Vary"), "Origin")
		for _, m := range []string{"GET", "POST", "PUT", "DELETE", "OPTIONS"} {
			require.Contains(t, h.Get("Access-Control-Allow-Methods"), m)
		}
		for _, name := range []string{"If-Match", "Authorization", "Content-Type"} {
			require.Contains(t, h.Get("Access-Control-Allow-Headers"), name)
		}
		require.Equal(t, "600", h.Get("Access-Control-Max-Age"))
	}
}

func TestCORSExposesETag(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, _ := e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Origin", "tauri://localhost"))
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, "tauri://localhost", resp.Header.Get("Access-Control-Allow-Origin"))
	exposed := resp.Header.Get("Access-Control-Expose-Headers")
	require.Contains(t, exposed, "ETag")
	require.Contains(t, exposed, "Location")
	require.Contains(t, exposed, "X-Frapto-Request-Id", "the earlier exposed headers stay")
	require.NotEmpty(t, resp.Header.Get("ETag"))
}

func TestAllowedOriginsFromConfig(t *testing.T) {
	const dev = "http://localhost:1420"
	e := newCfgEnv(t, baseTOML)
	resp, raw := e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Origin", dev))
	require.Equal(t, http.StatusForbidden, resp.StatusCode)
	typ, _ := errBody(t, raw)
	require.Equal(t, "forbidden_origin", typ)
	require.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))

	// Add it through the API: the reload takes effect at once.
	body, _, _ := e.getConfig(t, "")
	doc := body.Config
	doc["server"] = map[string]any{"allowed_origins": []any{dev}}
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", body.ETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	resp, _ = e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Origin", dev))
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, dev, resp.Header.Get("Access-Control-Allow-Origin"))

	// Exact match only.
	for _, o := range []string{"http://localhost:1421", "http://localhost", "https://localhost:1420", "http://localhost:1420/"} {
		resp, _ = e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Origin", o))
		require.Equal(t, http.StatusForbidden, resp.StatusCode, o)
	}

	// Removing it takes it away again.
	body, _, _ = e.getConfig(t, "")
	doc = body.Config
	delete(doc, "server")
	resp, raw = e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", body.ETag))
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	resp, _ = e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Origin", dev))
	require.Equal(t, http.StatusForbidden, resp.StatusCode)
}

// Every answer to a request that names an Origin varies on it, the refused
// ones too, and credentials are never allowed cross-origin.
func TestVaryOriginOnEveryCORSAnswer(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	for _, origin := range []string{"tauri://localhost", "https://evil.example"} {
		for _, path := range []string{"/admin/v1/config", "/admin/v1/health", "/v1/models"} {
			resp, _ := e.call(t, http.MethodGet, path, "", hdrs("Origin", origin))
			require.Contains(t, resp.Header.Values("Vary"), "Origin", "%s %s", origin, path)
			require.Empty(t, resp.Header.Get("Access-Control-Allow-Credentials"))
		}
	}
	req, err := http.NewRequest(http.MethodOptions, e.srv.URL+"/admin/v1/config", nil)
	require.NoError(t, err)
	req.Header.Set("Origin", "tauri://localhost")
	resp, err := e.srv.Client().Do(req)
	require.NoError(t, err)
	_ = resp.Body.Close()
	require.Contains(t, resp.Header.Values("Vary"), "Origin")
	require.Empty(t, resp.Header.Get("Access-Control-Allow-Credentials"))
}

func TestForeignOriginStillRejectedOnPut(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	doc, etag := editedDoc(t, e)
	for _, origin := range []string{"https://evil.example", "null", "http://tauri.localhost.evil.example"} {
		resp, raw := e.call(t, http.MethodPut, "/admin/v1/config", mustJSON(t, doc), hdrs("Content-Type", "application/json", "If-Match", etag, "Origin", origin))
		require.Equal(t, http.StatusForbidden, resp.StatusCode, origin)
		typ, _ := errBody(t, raw)
		require.Equal(t, "forbidden_origin", typ)
		require.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
	}
	require.Equal(t, baseTOML, string(e.disk(t)))
	_, hasBak := e.bak(t)
	require.False(t, hasBak)
}

func TestOptionsNeedsNoToken(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	opt := func(origin, path string) *http.Response {
		req, err := http.NewRequest(http.MethodOptions, e.srv.URL+path, nil)
		require.NoError(t, err)
		if origin != "" {
			req.Header.Set("Origin", origin)
			req.Header.Set("Access-Control-Request-Method", "PUT")
		}
		resp, err := e.srv.Client().Do(req)
		require.NoError(t, err)
		_ = resp.Body.Close()
		return resp
	}
	require.Equal(t, http.StatusNoContent, opt("tauri://localhost", "/admin/v1/config").StatusCode)
	require.Equal(t, http.StatusNoContent, opt("tauri://localhost", "/admin/v1/config:validate").StatusCode)
	// A foreign Origin's preflight is refused, with no CORS headers.
	resp := opt("https://evil.example", "/admin/v1/config")
	require.Equal(t, http.StatusForbidden, resp.StatusCode)
	require.Empty(t, resp.Header.Get("Access-Control-Allow-Origin"))
	// Without an Origin it is no CORS preflight: not a 204.
	require.NotEqual(t, http.StatusNoContent, opt("", "/admin/v1/config").StatusCode)
}

func TestForeignHostRejectedBeforeCORS(t *testing.T) {
	e := newCfgEnv(t, baseTOML)
	resp, _ := e.call(t, http.MethodGet, "/admin/v1/config", "", hdrs("Origin", "tauri://localhost", "Host", "evil.example:80"))
	require.Equal(t, http.StatusForbidden, resp.StatusCode)
}

func TestIfMatchOf(t *testing.T) {
	const tag = `"0123456789abcdef0123456789abcdef"`
	mk := func(vals ...string) *http.Request {
		r := httptest.NewRequest(http.MethodPut, "/x", nil)
		for _, v := range vals {
			r.Header.Add("If-Match", v)
		}
		return r
	}
	got, present, err := ifMatchOf(mk())
	require.NoError(t, err)
	require.False(t, present)
	require.Empty(t, got)

	got, present, err = ifMatchOf(mk(tag))
	require.NoError(t, err)
	require.True(t, present)
	require.Equal(t, tag, got)

	for _, bad := range []string{"*", "W/" + tag, tag + ", " + tag, strings.Trim(tag, `"`), "", `"`, `""`} {
		_, present, err = ifMatchOf(mk(bad))
		require.Error(t, err, bad)
		require.True(t, present, bad)
	}
	_, _, err = ifMatchOf(mk(tag, tag))
	require.Error(t, err, "two If-Match headers")
}

func TestScopeHelpers(t *testing.T) {
	p := Principal{Scopes: map[Scope]bool{ScopeAdmin: true}}
	require.True(t, p.Has(ScopeAdmin))
	require.False(t, p.Has(ScopeChat))
	require.False(t, Principal{}.Has(ScopeAdmin))
}
