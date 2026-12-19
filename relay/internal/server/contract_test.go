// SPDX-License-Identifier: Apache-2.0
package server

// Contract tests for spec/admin-api.openapi.yaml. The YAML is hand-written;
// these tests keep it honest in four ways:
//
//   - the set of "METHOD path" in the YAML equals what chi serves (both ways);
//   - the scope each operation needs is in the YAML and is what the server
//     really enforces (a 403 for a token without the admin scope);
//   - every error type and status the handlers' source can produce is in the
//     YAML, and the other way round (found by parsing the Go files);
//   - every example decodes strictly into the Go struct the handler writes,
//     every example fits its schema, and real responses from a running server
//     fit the schemas too (a small JSON Schema subset checker below; no
//     OpenAPI library).
//
// CI runs them with `go test ./...`; nothing else is needed.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"
	"go.yaml.in/yaml/v3"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const (
	specFile         = "../../../spec/admin-api.openapi.yaml"
	configSchemaFile = "../../../spec/config.schema.json"
)

// ---- loading the documents -------------------------------------------------

type specDoc struct {
	root map[string]any
	cfg  any // spec/config.schema.json
}

// normYAML turns what yaml decodes into plain JSON-like values (string keys).
func normYAML(v any) any {
	switch x := v.(type) {
	case map[string]any:
		for k, vv := range x {
			x[k] = normYAML(vv)
		}
		return x
	case map[any]any:
		m := make(map[string]any, len(x))
		for k, vv := range x {
			m[fmt.Sprint(k)] = normYAML(vv)
		}
		return m
	case []any:
		for i := range x {
			x[i] = normYAML(x[i])
		}
		return x
	}
	return v
}

func loadSpec(t *testing.T) *specDoc {
	t.Helper()
	raw, err := os.ReadFile(specFile)
	require.NoError(t, err, "spec/admin-api.openapi.yaml must exist")
	var doc any
	require.NoError(t, yaml.Unmarshal(raw, &doc))
	root, ok := normYAML(doc).(map[string]any)
	require.True(t, ok, "the OpenAPI document must be a mapping")
	cfgRaw, err := os.ReadFile(configSchemaFile)
	require.NoError(t, err)
	var cfg any
	require.NoError(t, json.Unmarshal(cfgRaw, &cfg))
	return &specDoc{root: root, cfg: cfg}
}

// at follows keys through nested mappings; nil when anything is missing.
func at(v any, keys ...string) any {
	for _, k := range keys {
		m, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = m[k]
	}
	return v
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func asList(v any) []any {
	l, _ := v.([]any)
	return l
}

func sortedKeysOf(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func stringsOf(v any) []string {
	var out []string
	for _, x := range asList(v) {
		out = append(out, fmt.Sprint(x))
	}
	return out
}

type operation struct {
	method string // upper case
	path   string
	id     string
	node   map[string]any
}

func (o operation) key() string { return o.method + " " + o.path }

var httpMethods = map[string]bool{"get": true, "put": true, "post": true, "delete": true, "patch": true, "head": true, "options": true, "trace": true}

func (s *specDoc) operations(t *testing.T) []operation {
	t.Helper()
	var out []operation
	paths := asMap(at(s.root, "paths"))
	require.NotEmpty(t, paths, "paths")
	for _, p := range sortedKeysOf(paths) {
		item := asMap(paths[p])
		for _, m := range sortedKeysOf(item) {
			if m == "parameters" || m == "summary" || m == "description" || strings.HasPrefix(m, "x-") {
				continue
			}
			require.True(t, httpMethods[m], "%s: %q is not an HTTP method", p, m)
			node := asMap(item[m])
			out = append(out, operation{method: strings.ToUpper(m), path: p, id: fmt.Sprint(node["operationId"]), node: node})
		}
	}
	return out
}

func (s *specDoc) opByID(t *testing.T, id string) operation {
	t.Helper()
	for _, o := range s.operations(t) {
		if o.id == id {
			return o
		}
	}
	t.Fatalf("no operation %q in the OpenAPI document", id)
	return operation{}
}

// ---- the routes the server really has --------------------------------------

// outOfContract are the routes the Relay serves that this document does not
// describe (the OpenAI/Anthropic-compatible data plane and the tool APIs).
// A new route that is in neither place fails TestOpenAPIPathsMatchRouter.
var outOfContract = map[string]bool{
	"POST /v1/chat/completions":       true,
	"GET /v1/models":                  true,
	"POST /v1/messages":               true,
	"POST /v1/images/generations":     true,
	"POST /frapto/v1/search":          true,
	"GET /frapto/v1/files/{id}":       true,
	"POST /frapto/v1/videos":          true,
	"POST /frapto/v1/videos:estimate": true,
}

func inContract(path string) bool {
	return strings.HasPrefix(path, "/admin/v1/") || path == "/frapto/v1/jobs" || strings.HasPrefix(path, "/frapto/v1/jobs/")
}

func chiRoutes(t *testing.T, h http.Handler) map[string]bool {
	t.Helper()
	rs, ok := h.(chi.Routes)
	require.True(t, ok)
	out := map[string]bool{}
	require.NoError(t, chi.Walk(rs, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		out[method+" "+route] = true
		return nil
	}))
	return out
}

func TestOpenAPIPathsMatchRouter(t *testing.T) {
	s := loadSpec(t)
	e := newCfgEnv(t, baseTOML)
	served := map[string]bool{}
	for k := range chiRoutes(t, e.handler) {
		_, path, _ := strings.Cut(k, " ")
		if inContract(path) {
			served[k] = true
			continue
		}
		require.True(t, outOfContract[k], "route %q is served but neither in the OpenAPI document nor listed in outOfContract", k)
	}
	documented := map[string]bool{}
	for _, o := range s.operations(t) {
		documented[o.key()] = true
		require.True(t, inContract(o.path), "%s: the document must only describe /admin/v1 and /frapto/v1/jobs", o.key())
	}
	var missing, extra []string
	for k := range served {
		if !documented[k] {
			missing = append(missing, k)
		}
	}
	for k := range documented {
		if !served[k] {
			extra = append(extra, k)
		}
	}
	sort.Strings(missing)
	sort.Strings(extra)
	require.Empty(t, missing, "served but not in the OpenAPI document")
	require.Empty(t, extra, "in the OpenAPI document but not served")
	for k := range outOfContract {
		require.True(t, chiRoutes(t, e.handler)[k], "outOfContract lists %q, which the server no longer serves", k)
	}
}

func TestOpenAPIDocumentBasics(t *testing.T) {
	s := loadSpec(t)
	require.True(t, strings.HasPrefix(fmt.Sprint(s.root["openapi"]), "3.1"), "OpenAPI 3.1")
	servers := asList(s.root["servers"])
	require.NotEmpty(t, servers)
	require.Equal(t, "http://127.0.0.1:4141", fmt.Sprint(asMap(servers[0])["url"]))
	bearer := asMap(at(s.root, "components", "securitySchemes", "bearer"))
	require.Equal(t, "http", bearer["type"])
	require.Equal(t, "bearer", bearer["scheme"])
}

func TestOpenAPIOperationIDsUnique(t *testing.T) {
	s := loadSpec(t)
	seen := map[string]string{}
	re := regexp.MustCompile(`^[a-z][A-Za-z0-9]*$`)
	for _, o := range s.operations(t) {
		require.Regexp(t, re, o.id, "%s: operationId", o.key())
		prev, dup := seen[o.id]
		require.False(t, dup, "operationId %q is used by %s and %s", o.id, prev, o.key())
		seen[o.id] = o.key()
	}
}

func TestOpenAPIPathParametersDeclared(t *testing.T) {
	s := loadSpec(t)
	re := regexp.MustCompile(`\{([^}]+)\}`)
	for _, o := range s.operations(t) {
		declared := map[string]bool{}
		params := append(asList(at(s.root, "paths", o.path, "parameters")), asList(o.node["parameters"])...)
		for _, p := range params {
			_, p = s.deref("spec", p)
			pm := asMap(p)
			if pm["in"] == "path" {
				declared[fmt.Sprint(pm["name"])] = true
				require.Equal(t, true, pm["required"], "%s: path parameter %v must be required", o.key(), pm["name"])
			}
		}
		for _, m := range re.FindAllStringSubmatch(o.path, -1) {
			require.True(t, declared[m[1]], "%s: path parameter %q is not declared", o.key(), m[1])
		}
		require.Len(t, declared, len(re.FindAllStringSubmatch(o.path, -1)), "%s: a declared path parameter is not in the path", o.key())
	}
}

// ---- scope -----------------------------------------------------------------

func securityOf(v any) [][2]string {
	var out [][2]string
	for _, req := range asList(v) {
		for name, scopes := range asMap(req) {
			out = append(out, [2]string{name, strings.Join(stringsOf(scopes), ",")})
		}
	}
	return out
}

// concretePath fills the parameters of a path template.
func concretePath(p string) string {
	return regexp.MustCompile(`\{[^}]+\}`).ReplaceAllString(p, "x")
}

func TestEveryOperationRequiresAdminScope(t *testing.T) {
	s := loadSpec(t)
	e := newCfgEnv(t, baseTOML, withScopes)
	for _, o := range s.operations(t) {
		sec := securityOf(o.node["security"])
		_, hasSecurity := o.node["security"]
		require.True(t, hasSecurity, "%s: every operation states its security (an empty list for none)", o.key())
		path := concretePath(o.path)

		switch {
		case o.id == "getHealth":
			// The shallow form is open; ?deep=true is the admin one.
			require.Empty(t, sec, "getHealth: shallow health needs no token")
			require.Equal(t, [][2]string{{"bearer", "admin"}}, securityOf(o.node["x-deep-security"]), "getHealth: ?deep=true needs the admin scope")
			resp, _ := e.walkReq(t, walked{http.MethodGet, path}, "")
			require.Equal(t, http.StatusOK, resp.StatusCode)
			resp, raw := e.walkReq(t, walked{http.MethodGet, path + "?deep=true"}, chatOnlyToken)
			require.Equal(t, http.StatusForbidden, resp.StatusCode, string(raw))
			continue
		case strings.HasPrefix(o.path, "/admin/v1/"):
			require.Equal(t, [][2]string{{"bearer", "admin"}}, sec, "%s: the admin scope", o.key())
		default: // the job endpoints take any valid token
			require.Equal(t, [][2]string{{"bearer", ""}}, sec, "%s: any bearer token", o.key())
			resp, raw := e.walkReq(t, walked{o.method, path}, chatOnlyToken)
			require.NotContains(t, []int{http.StatusUnauthorized, http.StatusForbidden}, resp.StatusCode, "%s: %s", o.key(), raw)
		}
		w := walked{o.method, path}
		resp, raw := e.walkReq(t, w, "")
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s: no token: %s", o.key(), raw)
		if strings.HasPrefix(o.path, "/admin/v1/") {
			resp, raw = e.walkReq(t, w, chatOnlyToken)
			require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s: %s", o.key(), raw)
			typ, _ := errBody(t, raw)
			require.Equal(t, "insufficient_scope", typ, "%s", o.key())
			require.Contains(t, responseStatuses(o), "403", "%s documents 403", o.key())
		}
		require.Contains(t, responseStatuses(o), "401", "%s documents 401", o.key())
		resp, raw = e.walkReq(t, w, testToken)
		require.NotContains(t, []int{http.StatusUnauthorized, http.StatusForbidden}, resp.StatusCode, "%s: %s", o.key(), raw)
	}
}

func responseStatuses(o operation) []string {
	return sortedKeysOf(asMap(o.node["responses"]))
}

// ---- error types and statuses ----------------------------------------------

var statusNames = map[string]int{
	"StatusBadRequest": 400, "StatusUnauthorized": 401, "StatusForbidden": 403, "StatusNotFound": 404,
	"StatusConflict": 409, "StatusPreconditionFailed": 412, "StatusRequestEntityTooLarge": 413,
	"StatusUnsupportedMediaType": 415, "StatusUnprocessableEntity": 422, "StatusPreconditionRequired": 428,
	"StatusTooManyRequests": 429, "StatusInternalServerError": 500, "StatusServiceUnavailable": 503,
	"StatusGatewayTimeout": 504,
}

// codeErrorPairs parses the handlers' source and returns every "status type"
// pair that is written as a literal: a call with an http.StatusXxx argument
// whose arguments hold Type: "x" / "type": "x" (or, for writeProblems, the
// type as its third argument).
func codeErrorPairs(t *testing.T) map[string]bool {
	t.Helper()
	files, err := filepath.Glob("*.go")
	require.NoError(t, err)
	out := map[string]bool{}
	fset := token.NewFileSet()
	for _, f := range files {
		base := filepath.Base(f)
		if strings.HasSuffix(base, "_test.go") {
			continue
		}
		// The admin handlers, the middleware, the health check and the job
		// endpoints; the data-plane handlers have their own error types.
		if !strings.HasPrefix(base, "admin") && base != "middleware.go" && base != "health.go" && base != "jobs.go" {
			continue
		}
		file, err := parser.ParseFile(fset, f, nil, 0)
		require.NoError(t, err)
		ast.Inspect(file, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			status := 0
			for _, a := range call.Args {
				if sel, ok := a.(*ast.SelectorExpr); ok {
					if id, ok := sel.X.(*ast.Ident); ok && id.Name == "http" && strings.HasPrefix(sel.Sel.Name, "Status") {
						code, known := statusNames[sel.Sel.Name]
						if !known && sel.Sel.Name != "StatusOK" && sel.Sel.Name != "StatusCreated" && sel.Sel.Name != "StatusNoContent" {
							t.Fatalf("%s: add %s to statusNames", base, sel.Sel.Name)
						}
						status = code
					}
				}
			}
			if status == 0 {
				return true
			}
			var types []string
			for _, a := range call.Args {
				ast.Inspect(a, func(n ast.Node) bool {
					kv, ok := n.(*ast.KeyValueExpr)
					if !ok {
						return true
					}
					key := ""
					switch k := kv.Key.(type) {
					case *ast.Ident:
						key = k.Name
					case *ast.BasicLit:
						key, _ = strconv.Unquote(k.Value)
					}
					if lit, ok := kv.Value.(*ast.BasicLit); ok && lit.Kind == token.STRING && (key == "Type" || key == "type") {
						v, _ := strconv.Unquote(lit.Value)
						types = append(types, v)
					}
					return true
				})
			}
			if id, ok := call.Fun.(*ast.Ident); ok && id.Name == "writeProblems" && len(call.Args) >= 3 {
				if lit, ok := call.Args[2].(*ast.BasicLit); ok && lit.Kind == token.STRING {
					v, _ := strconv.Unquote(lit.Value)
					types = append(types, v)
				}
			}
			for _, ty := range types {
				out[fmt.Sprintf("%d %s", status, ty)] = true
			}
			return true
		})
	}
	return out
}

// yamlErrorPairs reads components.schemas.ErrorType.x-statuses.
func (s *specDoc) yamlErrorPairs(t *testing.T) (pairs map[string]bool, types map[string]bool) {
	t.Helper()
	et := asMap(at(s.root, "components", "schemas", "ErrorType"))
	require.NotEmpty(t, et, "components.schemas.ErrorType")
	pairs, types = map[string]bool{}, map[string]bool{}
	st := asMap(et["x-statuses"])
	for _, ty := range sortedKeysOf(st) {
		types[ty] = true
		for _, code := range stringsOf(st[ty]) {
			pairs[code+" "+ty] = true
		}
	}
	require.ElementsMatch(t, stringsOf(et["enum"]), sortedKeysOf(st), "ErrorType.enum and x-statuses must list the same types")
	return pairs, types
}

func TestOpenAPIStatusCodesDocumented(t *testing.T) {
	s := loadSpec(t)
	code := codeErrorPairs(t)
	require.NotEmpty(t, code)
	doc, _ := s.yamlErrorPairs(t)
	var missing, stale []string
	for p := range code {
		if !doc[p] {
			missing = append(missing, p)
		}
	}
	for p := range doc {
		if !code[p] {
			stale = append(stale, p)
		}
	}
	sort.Strings(missing)
	sort.Strings(stale)
	require.Empty(t, missing, "the handlers can answer these (status type) but ErrorType.x-statuses lacks them")
	require.Empty(t, stale, "ErrorType.x-statuses lists these but no handler writes them")

	// The table of the plan (Global Constraints) must be there.
	want := []string{
		"400 invalid_request", "401 unauthorized", "403 insufficient_scope", "403 forbidden_origin", "403 forbidden_host",
		"404 not_found", "409 already_exists", "409 in_use", "409 config_locked", "409 config_has_unknown_keys",
		"412 precondition_failed", "413 request_too_large", "415 unsupported_media_type", "422 invalid_config",
		"428 precondition_required", "429 busy", "503 not_available", "504 keychain_timeout",
	}
	for _, w := range want {
		require.True(t, doc[w], "%s must be documented", w)
	}

	// Every error status an operation documents carries a type that status can have.
	for _, o := range s.operations(t) {
		for status := range asMap(o.node["responses"]) {
			n, err := strconv.Atoi(status)
			if err != nil || n < 400 {
				continue
			}
			_, resp := s.deref("spec", asMap(o.node["responses"])[status])
			for _, ex := range s.examplesOf(asMap(at(resp, "content", "application/json"))) {
				ty := fmt.Sprint(at(ex.value, "error", "type"))
				require.True(t, doc[status+" "+ty], "%s %s: example error type %q is not a %s type", o.key(), status, ty, status)
			}
		}
	}
}

// ---- $ref, examples --------------------------------------------------------

// deref follows $ref until a node that is not one; doc names where the node
// lives ("spec" or "cfg").
func (s *specDoc) deref(doc string, node any) (string, any) {
	for i := 0; i < 20; i++ {
		m, ok := node.(map[string]any)
		if !ok {
			return doc, node
		}
		ref, ok := m["$ref"].(string)
		if !ok {
			return doc, node
		}
		var err error
		doc, node, err = s.resolve(doc, ref)
		if err != nil {
			panic(err)
		}
	}
	panic("$ref loop")
}

func (s *specDoc) resolve(cur, ref string) (string, any, error) {
	file, frag, _ := strings.Cut(ref, "#")
	doc := cur
	switch file {
	case "":
	case "./config.schema.json":
		doc = "cfg"
	default:
		return "", nil, fmt.Errorf("unsupported $ref %q", ref)
	}
	var node any = s.root
	if doc == "cfg" {
		node = s.cfg
	}
	for _, seg := range strings.Split(strings.TrimPrefix(frag, "/"), "/") {
		if seg == "" {
			continue
		}
		seg = strings.ReplaceAll(strings.ReplaceAll(seg, "~1", "/"), "~0", "~")
		m, ok := node.(map[string]any)
		if !ok {
			return "", nil, fmt.Errorf("$ref %q: %q is not in a mapping", ref, seg)
		}
		node, ok = m[seg]
		if !ok {
			return "", nil, fmt.Errorf("$ref %q: no %q", ref, seg)
		}
	}
	return doc, node, nil
}

type example struct {
	name  string
	value any
}

// examplesOf returns the examples of a media type object: "example" (name "")
// and each of "examples" (by name).
func (s *specDoc) examplesOf(media map[string]any) []example {
	var out []example
	if v, ok := media["example"]; ok {
		out = append(out, example{"", v})
	}
	ex := asMap(media["examples"])
	for _, n := range sortedKeysOf(ex) {
		out = append(out, example{n, asMap(ex[n])["value"]})
	}
	return out
}

// jsonOf renders an example as JSON (yaml scalars such as timestamps become
// their JSON form).
func jsonOf(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return b
}

func strictDecode(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return fmt.Errorf("content after the JSON value")
	}
	return nil
}

func TestOpenAPIConfigRefResolves(t *testing.T) {
	s := loadSpec(t)
	_, err := os.Stat(configSchemaFile)
	require.NoError(t, err)
	defs := asMap(at(s.cfg, "$defs"))
	require.Contains(t, defs, "Config", "config.schema.json must define Config")
	n := 0
	walkSpec(s.root, func(path string, v any) {
		m, ok := v.(map[string]any)
		if !ok {
			return
		}
		ref, ok := m["$ref"].(string)
		if !ok {
			return
		}
		if _, _, err := s.resolve("spec", ref); err != nil {
			t.Errorf("%s: %v", path, err)
		}
		if strings.HasPrefix(ref, "./config.schema.json") {
			n++
		}
	})
	require.Greater(t, n, 3, "the config document and its parts must be $ref'd from config.schema.json, not copied")
	require.Equal(t, "./config.schema.json", at(s.root, "components", "schemas", "Config", "$ref"))
}

func walkSpec(v any, fn func(path string, v any)) {
	var rec func(path string, v any)
	rec = func(path string, v any) {
		fn(path, v)
		switch x := v.(type) {
		case map[string]any:
			for _, k := range sortedKeysOf(x) {
				rec(path+"/"+k, x[k])
			}
		case []any:
			for i, e := range x {
				rec(path+"/"+strconv.Itoa(i), e)
			}
		}
	}
	rec("", v)
}

var secretLike = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\b(sk|gsk|frl|frk|tvly|xai|rk|pk|ghp|gho|ghs|glpat|hf|r8|fc)[-_][A-Za-z0-9_-]{8,}`),
	regexp.MustCompile(`AIza[0-9A-Za-z_-]{20,}`),
	regexp.MustCompile(`eyJ[A-Za-z0-9_-]{10,}\.`),
	regexp.MustCompile(`[A-Za-z0-9_-]{40,}`),
	regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9._-]{12,}`),
	regexp.MustCompile(`://[^/\s:@]+:[^/\s@]+@`),
}

func TestOpenAPIHasNoSecretLikeExamples(t *testing.T) {
	s := loadSpec(t)
	checked := 0
	var scan func(path string, v any)
	scan = func(path string, v any) {
		switch x := v.(type) {
		case string:
			checked++
			for _, re := range secretLike {
				if re.MatchString(x) {
					t.Errorf("%s: %q looks like a secret", path, x)
				}
			}
		case map[string]any:
			for k, vv := range x {
				scan(path+"/"+k, vv)
			}
		case []any:
			for i, vv := range x {
				scan(path+"/"+strconv.Itoa(i), vv)
			}
		}
	}
	walkSpec(s.root, func(path string, v any) {
		m, ok := v.(map[string]any)
		if !ok {
			return
		}
		for _, k := range []string{"example", "examples", "default"} {
			if ev, ok := m[k]; ok {
				scan(path+"/"+k, ev)
			}
		}
	})
	require.Greater(t, checked, 100, "the document must have examples")
}

// ---- strict decoding of examples -------------------------------------------

// contractErrorBody is every member an admin error body can have. The
// differences between the three "in use" answers are real (see the YAML).
type contractErrorBody struct {
	Error struct {
		Type       string           `json:"type"`
		Message    string           `json:"message,omitempty"`
		Problems   []config.Problem `json:"problems,omitempty"`
		Attempts   []attemptInfo    `json:"attempts,omitempty"`
		Routes     []string         `json:"routes,omitempty"`
		Aliases    []string         `json:"aliases,omitempty"`
		Providers  []string         `json:"providers,omitempty"`
		References *struct {
			Defaults []string `json:"defaults"`
			Aliases  []string `json:"aliases"`
		} `json:"references,omitempty"`
	} `json:"error"`
}

// responseStructs maps "operationId:status[:exampleName]" to the Go struct the
// handler writes. A response with a JSON example and no entry fails the test,
// so a new response cannot go undecoded.
var responseStructs = map[string]func() any{
	"getHealth:200:shallow": func() any { return &map[string]string{} },
	"getHealth:200:deep":    func() any { return &healthDeep{} },
	"getConfig:200":         func() any { return &configResponse{} },
	"putConfig:200":         func() any { return &putConfigResponse{} },
	"validateConfig:200":    func() any { return &validateResponse{} },
	"diffConfig:200":        func() any { return &diffResponse{} },
	"listProviders:200": func() any {
		return &struct {
			Providers []providerView `json:"providers"`
			ETag      string         `json:"etag"`
		}{}
	},
	"createProvider:201": func() any { return &providerResponse{} },
	"getProvider:200":    func() any { return &providerResponse{} },
	"updateProvider:200": func() any { return &providerResponse{} },
	"testProvider:200":   func() any { return &probe.Result{} },
	"listKeys:200": func() any {
		return &struct {
			Keys []keyJSON `json:"keys"`
		}{}
	},
	"createKey:201":  func() any { return &keyJSON{} },
	"createKey:200":  func() any { return &keyJSON{} },
	"disableKey:200": func() any { return &keyJSON{} },
	"enableKey:200":  func() any { return &keyJSON{} },
	"testKey:200":    func() any { return &probe.Result{} },
	"listRoutes:200": func() any {
		return &struct {
			Routes []config.Route `json:"routes"`
			ETag   string         `json:"etag"`
		}{}
	},
	"createRoute:201": func() any { return &routeResponse{} },
	"getRoute:200":    func() any { return &routeResponse{} },
	"updateRoute:200": func() any { return &routeResponse{} },
	"simulateRoute:200": func() any {
		return &struct {
			Route    string                  `json:"route"`
			Attempts []router.PlannedAttempt `json:"attempts"`
		}{}
	},
	"listLogs:200": func() any {
		return &struct {
			Requests []requestJSON `json:"requests"`
		}{}
	},
	"getLog:200": func() any { return &requestJSON{} },
	"getUsage:200": func() any {
		return &struct {
			Usage []usageJSON `json:"usage"`
		}{}
	},
	"listModels:200": func() any {
		return &struct {
			Models []adminModelJSON `json:"models"`
		}{}
	},
	"syncModels:200": func() any {
		return &struct {
			Models []adminModelJSON `json:"models"`
		}{}
	},
	"listJobs:200": func() any {
		return &struct {
			Jobs []jobJSON `json:"jobs"`
		}{}
	},
	"getJob:200":    func() any { return &jobJSON{} },
	"cancelJob:200": func() any { return &jobJSON{} },
}

// requestStructs maps an operationId to the struct its JSON request is read into.
var requestStructs = map[string]func() any{
	"putConfig":      func() any { return &config.Config{} },
	"validateConfig": func() any { return &config.Proposal{} },
	"diffConfig":     func() any { return &config.Proposal{} },
	"createProvider": func() any { return &providerBody{} },
	"updateProvider": func() any { return &providerBody{} },
	"createRoute":    func() any { return &config.Route{} },
	"updateRoute":    func() any { return &config.Route{} },
	"createKey":      func() any { return &keyBody{} },
}

func TestOpenAPIExamplesDecodeStrictly(t *testing.T) {
	s := loadSpec(t)
	pairs, _ := s.yamlErrorPairs(t)
	decoded := map[string]bool{}
	for _, o := range s.operations(t) {
		// Request bodies.
		for mt, media := range asMap(at(o.node, "requestBody", "content")) {
			for _, ex := range s.examplesOf(asMap(media)) {
				label := fmt.Sprintf("%s request %s %s", o.id, mt, ex.name)
				switch mt {
				case "application/json":
					mk, ok := requestStructs[o.id]
					require.True(t, ok, "%s: add %q to requestStructs", label, o.id)
					require.NoError(t, strictDecode(jsonOf(t, ex.value), mk()), label)
					decoded["req:"+o.id] = true
				case "application/toml":
					doc, unknown, err := config.DecodeDocument([]byte(fmt.Sprint(ex.value)))
					require.NoError(t, err, label)
					require.Empty(t, unknown, label)
					require.NotNil(t, doc)
				default:
					t.Fatalf("%s: unexpected media type", label)
				}
			}
		}
		// Responses.
		for status, r := range asMap(o.node["responses"]) {
			_, resp := s.deref("spec", r)
			for mt, media := range asMap(at(resp, "content")) {
				for _, ex := range s.examplesOf(asMap(media)) {
					label := fmt.Sprintf("%s %s %s %s", o.id, status, mt, ex.name)
					code, err := strconv.Atoi(status)
					require.NoError(t, err, label)
					switch {
					case mt == "application/toml":
						doc, unknown, err := config.DecodeDocument([]byte(fmt.Sprint(ex.value)))
						require.NoError(t, err, label)
						require.Empty(t, unknown, label)
						require.NotNil(t, doc)
					case code >= 400:
						var body contractErrorBody
						require.NoError(t, strictDecode(jsonOf(t, ex.value), &body), label)
						require.True(t, pairs[fmt.Sprintf("%d %s", code, body.Error.Type)], "%s: %q is not a %d type", label, body.Error.Type, code)
					default:
						key := o.id + ":" + status
						mk, ok := responseStructs[key+":"+ex.name]
						if !ok {
							mk, ok = responseStructs[key]
						}
						require.True(t, ok, "%s: add %q to responseStructs", label, key)
						require.NoError(t, strictDecode(jsonOf(t, ex.value), mk()), label)
						decoded[key] = true
					}
				}
			}
		}
	}
	for k := range responseStructs {
		base := strings.Join(strings.SplitN(k, ":", 3)[:2], ":")
		require.True(t, decoded[base], "responseStructs has %q but no example of it was decoded (stale entry, or the YAML lacks the example)", k)
	}
	for id := range requestStructs {
		require.True(t, decoded["req:"+id], "requestStructs has %q but the YAML has no request example for it", id)
	}
}

// eventStructs maps an event schema name to the struct of its data.
var eventStructs = map[string]func() any{
	"EventHello": func() any {
		return &struct {
			RelayVersion string    `json:"relay_version"`
			ServerTime   time.Time `json:"server_time"`
		}{}
	},
	"EventRequestCompleted": func() any { return &requestJSON{} },
	"EventKeyStateChanged":  func() any { return &keyStateData{} },
	"EventBreakerChanged":   func() any { return &breakerData{} },
	"EventConfigReloaded":   func() any { return &configReloadedData{} },
	"EventJobUpdated":       func() any { return &jobJSON{} },
}

var eventTypeOf = map[string]string{
	"EventHello": "hello", "EventRequestCompleted": "request.completed", "EventKeyStateChanged": "key.state_changed",
	"EventBreakerChanged": "breaker.changed", "EventConfigReloaded": "config.reloaded", "EventJobUpdated": "job.updated",
}

func TestOpenAPIEventExamplesDecodeStrictly(t *testing.T) {
	s := loadSpec(t)
	for name, mk := range eventStructs {
		schema := asMap(at(s.root, "components", "schemas", name))
		require.NotEmpty(t, schema, "components.schemas.%s", name)
		ex, ok := schema["example"]
		require.True(t, ok, "%s needs an example", name)
		var env events.Event
		require.NoError(t, strictDecode(jsonOf(t, ex), &env), name)
		require.Equal(t, eventTypeOf[name], string(env.Type), name)
		if env.Type != "hello" {
			require.True(t, env.Type.Valid(), name)
		}
		require.NoError(t, strictDecode(env.Data, mk()), "%s data", name)
	}
	// The document lists exactly the events the hub can send, plus hello.
	ws := asMap(at(s.opByID(t, "subscribeEvents").node, "x-websocket"))
	require.NotEmpty(t, ws, "subscribeEvents needs x-websocket")
	var want []string
	for _, ty := range []events.Type{events.RequestCompleted, events.KeyStateChanged, events.BreakerChanged, events.ConfigReloaded, events.JobUpdated} {
		require.True(t, ty.Valid())
		want = append(want, string(ty))
	}
	require.ElementsMatch(t, append(want, "hello"), sortedKeysOf(asMap(ws["messages"])))
	require.ElementsMatch(t, want, stringsOf(at(s.root, "components", "schemas", "EventType", "enum")))
	require.Equal(t, []string{"frapto.v1", "frapto.token.<token>"}, stringsOf(ws["subprotocols"]))
	require.Equal(t, "frapto.v1", ws["selected_subprotocol"])
	require.Equal(t, false, ws["token_in_query"], "the token is never taken from the URL")
	require.ElementsMatch(t, []string{"1013", "1008", "1001"}, sortedKeysOf(asMap(ws["close_codes"])))
	// Each message is a $ref to a schema that is in the table above.
	for ty, ref := range asMap(ws["messages"]) {
		_, schema := s.deref("spec", ref)
		require.NotNil(t, schema, ty)
		name := strings.TrimPrefix(fmt.Sprint(asMap(ref)["$ref"]), "#/components/schemas/")
		require.Equal(t, ty, eventTypeOf[name], "message %s points at %s", ty, name)
	}
}

// ---- enums against the Go constants ----------------------------------------

func TestOpenAPIEnumsMatchGo(t *testing.T) {
	s := loadSpec(t)
	enum := func(name string) []string {
		return stringsOf(at(s.root, "components", "schemas", name, "enum"))
	}
	known := func(name string) []string {
		return stringsOf(at(s.root, "components", "schemas", name, "x-known-values"))
	}
	require.ElementsMatch(t, []string{string(health.StateOK), string(health.StateCooling), string(health.StateInvalid), string(health.StateDisabled)}, enum("KeyState"))
	require.ElementsMatch(t, []string{string(health.BreakerClosed), string(health.BreakerOpen), string(health.BreakerHalfOpen)}, enum("BreakerState"))
	require.ElementsMatch(t, []string{tool.StateQueued, tool.StateRunning, tool.StateSucceeded, tool.StateFailed, "canceled"}, enum("JobState"))
	require.ElementsMatch(t, []string{"ok", "degraded", "down"}, enum("ProviderStatus"))
	require.ElementsMatch(t, []string{"keychain", "env", "file"}, enum("KeyScheme"))
	require.ElementsMatch(t, []string{string(secrets.BackendKeychain), string(secrets.BackendFile)}, enum("KeyBackend"))

	// Classes are open sets (an upstream adapter may add one), so the document
	// lists the ones that exist and must at least have all the constants.
	attempt := []string{
		string(chat.ClassRateLimited), string(chat.ClassAuth), string(chat.ClassServer), string(chat.ClassTimeout),
		string(chat.ClassContextLength), string(chat.ClassBadRequest), string(chat.ClassQuotaExhausted), string(chat.ClassContentFilter),
		string(router.ClassKeyUnavailable), string(router.ClassNoAdapter), string(router.ClassKeyDisabled),
	}
	require.Subset(t, known("AttemptClass"), attempt)
	require.Contains(t, known("AttemptClass"), "key_disabled")
	require.Subset(t, known("ProbeClass"), []string{
		probe.ClassKeyUnavailable, probe.ClassKeyInvalid, probe.ClassHeaderUnavailable, probe.ClassUnreachable,
		probe.ClassTimeout, probe.ClassSkipped, probe.ClassInternal, probe.ClassKeyDisabled,
		string(chat.ClassRateLimited), string(chat.ClassAuth), string(chat.ClassServer),
	})
	require.Subset(t, []string{probe.KindListModels, probe.KindResolveOnly}, enum("ProbeKind"))
	require.ElementsMatch(t, []string{probe.KindListModels, probe.KindResolveOnly}, enum("ProbeKind"))
	require.Subset(t, known("PlannedReason"), []string{router.ReasonCircuitOpen, router.ReasonNoAvailableKey, router.ReasonKeysDisabled})
	require.ElementsMatch(t, []string{config.SeverityWarning, config.SeverityInfo}, enum("ProblemSeverity"))
}

// ---- a JSON Schema subset checker ------------------------------------------

// check validates v (decoded JSON) against schema, which lives in doc. It
// understands what the document uses: $ref, allOf/oneOf/anyOf, type (also a
// list), enum, const, pattern, properties, required, additionalProperties,
// items. Anything else is ignored.
func (s *specDoc) check(doc string, schema any, v any, path string, errs *[]string) {
	doc, schema = s.deref(doc, schema)
	sm, ok := schema.(map[string]any)
	if !ok {
		if b, isBool := schema.(bool); isBool && !b {
			*errs = append(*errs, path+": nothing is allowed here")
		}
		return
	}
	for _, sub := range asList(sm["allOf"]) {
		s.check(doc, sub, v, path, errs)
	}
	if subs := asList(sm["oneOf"]); len(subs) > 0 {
		n := 0
		for _, sub := range subs {
			var e []string
			s.check(doc, sub, v, path, &e)
			if len(e) == 0 {
				n++
			}
		}
		if n != 1 {
			*errs = append(*errs, fmt.Sprintf("%s: matches %d of the oneOf branches, want 1", path, n))
		}
	}
	if subs := asList(sm["anyOf"]); len(subs) > 0 {
		n := 0
		for _, sub := range subs {
			var e []string
			s.check(doc, sub, v, path, &e)
			if len(e) == 0 {
				n++
			}
		}
		if n == 0 {
			*errs = append(*errs, path+": matches none of the anyOf branches")
		}
	}
	if ty, has := sm["type"]; has {
		var types []string
		if l, isList := ty.([]any); isList {
			types = stringsOf(l)
		} else {
			types = []string{fmt.Sprint(ty)}
		}
		matched := false
		for _, want := range types {
			if jsonTypeIs(v, want) {
				matched = true
			}
		}
		if !matched {
			*errs = append(*errs, fmt.Sprintf("%s: is %s, want %s", path, jsonTypeName(v), strings.Join(types, "|")))
			return
		}
	}
	if en, has := sm["enum"]; has {
		found := false
		for _, e := range asList(en) {
			if fmt.Sprint(e) == fmt.Sprint(v) {
				found = true
			}
		}
		if !found {
			*errs = append(*errs, fmt.Sprintf("%s: %v is not one of %v", path, v, en))
		}
	}
	if c, has := sm["const"]; has && fmt.Sprint(c) != fmt.Sprint(v) {
		*errs = append(*errs, fmt.Sprintf("%s: %v is not %v", path, v, c))
	}
	if p, has := sm["pattern"].(string); has {
		if str, isStr := v.(string); isStr && !regexp.MustCompile(p).MatchString(str) {
			*errs = append(*errs, fmt.Sprintf("%s: %q does not match %s", path, str, p))
		}
	}
	if n, isNum := v.(float64); isNum {
		if m, has := numOf(sm["minimum"]); has && n < m {
			*errs = append(*errs, fmt.Sprintf("%s: %v is below minimum %v", path, n, m))
		}
		if m, has := numOf(sm["maximum"]); has && n > m {
			*errs = append(*errs, fmt.Sprintf("%s: %v is above maximum %v", path, n, m))
		}
	}
	if str, isStr := v.(string); isStr {
		if m, has := numOf(sm["minLength"]); has && float64(utf8.RuneCountInString(str)) < m {
			*errs = append(*errs, fmt.Sprintf("%s: %q is shorter than %v", path, str, m))
		}
		if m, has := numOf(sm["maxLength"]); has && float64(utf8.RuneCountInString(str)) > m {
			*errs = append(*errs, fmt.Sprintf("%s: %q is longer than %v", path, str, m))
		}
	}
	switch x := v.(type) {
	case map[string]any:
		props := asMap(sm["properties"])
		for _, r := range stringsOf(sm["required"]) {
			if _, has := x[r]; !has {
				*errs = append(*errs, fmt.Sprintf("%s: required member %q is missing", path, r))
			}
		}
		for _, k := range sortedKeysOf(x) {
			if ps, has := props[k]; has {
				s.check(doc, ps, x[k], path+"."+k, errs)
				continue
			}
			switch ap := sm["additionalProperties"].(type) {
			case bool:
				if !ap {
					*errs = append(*errs, fmt.Sprintf("%s: member %q is not in the schema", path, k))
				}
			case map[string]any:
				s.check(doc, ap, x[k], path+"."+k, errs)
			}
		}
	case []any:
		if items, has := sm["items"]; has {
			for i, e := range x {
				s.check(doc, items, e, fmt.Sprintf("%s[%d]", path, i), errs)
			}
		}
	}
}

func jsonTypeName(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	}
	return fmt.Sprintf("%T", v)
}

func jsonTypeIs(v any, want string) bool {
	if want == "integer" {
		f, ok := v.(float64)
		return ok && f == float64(int64(f))
	}
	return jsonTypeName(v) == want
}

func (s *specDoc) schemaOf(media any) any { return asMap(media)["schema"] }

func (s *specDoc) validate(t *testing.T, schema any, raw []byte, label string) {
	t.Helper()
	var v any
	require.NoError(t, json.Unmarshal(raw, &v), "%s: %s", label, raw)
	var errs []string
	s.check("spec", schema, v, "$", &errs)
	require.Empty(t, errs, "%s does not fit its schema:\n%s", label, raw)
}

func TestOpenAPIExamplesMatchSchemas(t *testing.T) {
	s := loadSpec(t)
	n := 0
	for _, o := range s.operations(t) {
		for mt, media := range asMap(at(o.node, "requestBody", "content")) {
			if mt != "application/json" {
				continue
			}
			require.NotNil(t, s.schemaOf(media), "%s request needs a schema", o.id)
			for _, ex := range s.examplesOf(asMap(media)) {
				s.validate(t, s.schemaOf(media), jsonOf(t, ex.value), o.id+" request "+ex.name)
				n++
			}
		}
		for status, r := range asMap(o.node["responses"]) {
			_, resp := s.deref("spec", r)
			rm := asMap(resp)
			for mt, media := range asMap(rm["content"]) {
				if mt != "application/json" {
					continue
				}
				require.NotNil(t, s.schemaOf(media), "%s %s needs a schema", o.id, status)
				exs := s.examplesOf(asMap(media))
				require.NotEmpty(t, exs, "%s %s: every JSON response has an example", o.id, status)
				for _, ex := range exs {
					s.validate(t, s.schemaOf(media), jsonOf(t, ex.value), fmt.Sprintf("%s %s %s", o.id, status, ex.name))
					n++
				}
			}
			if code, _ := strconv.Atoi(status); code >= 200 && code < 300 && code != 204 && code != 101 {
				require.NotEmpty(t, rm["content"], "%s %s has a body", o.id, status)
			}
		}
	}
	for name := range eventStructs {
		schema := asMap(at(s.root, "components", "schemas", name))
		s.validate(t, schema, jsonOf(t, schema["example"]), name)
		n++
	}
	for name, sch := range asMap(at(s.root, "components", "schemas")) {
		if ex, has := asMap(sch)["example"]; has {
			s.validate(t, sch, jsonOf(t, ex), "schema "+name)
		}
	}
	require.Greater(t, n, 60)
}

// ---- real responses against the document -----------------------------------

type contractEnv struct {
	*evEnv
	br     *health.Breaker
	bridge *EventBridge
}

func newContractEnv(t *testing.T) *contractEnv {
	t.Helper()
	keyring.MockInit()
	ce := &contractEnv{}
	ce.evEnv = newEvEnv(t, events.Options{}, func(o *Options) {
		dir := t.TempDir()
		res := &secrets.Resolver{SecretsFile: filepath.Join(dir, "secrets.toml"), Env: func(k string) string {
			if strings.HasPrefix(k, "K") {
				return "env-" + k + "-secretvalue"
			}
			return ""
		}}
		reg := builtin.NewRegistry(o.Store.Current().Policy)
		o.Secrets = res
		pr := probe.NewProber(reg, res)
		pr.Disabled = o.Tracker.Disabled
		o.Probe = pr
		o.Syncer = catalog.NewSyncer(o.DB, reg, res, catalog.Embedded(), o.Log)
		ce.br = o.Breaker
		mon := NewHealthMonitor(o.Store, o.Tracker, o.Breaker, o.Events, 25*time.Millisecond)
		mon.Tick()
		o.Monitor = mon
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() { defer close(done); mon.Run(ctx) }()
		t.Cleanup(func() { cancel(); <-done })
	})
	ce.bridge = NewEventBridge(ce.hub, nil, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); ce.bridge.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	return ce
}

// conform checks one real response against the operation's documentation: its
// status is documented, its body fits the schema of its media type, and the
// headers the document tracks are there exactly when the document says.
func (s *specDoc) conform(t *testing.T, o operation, resp *http.Response, body []byte, label string) {
	t.Helper()
	status := strconv.Itoa(resp.StatusCode)
	responses := asMap(o.node["responses"])
	r, ok := responses[status]
	require.True(t, ok, "%s: status %s is not documented for %s (documented: %v)\n%s", label, status, o.key(), sortedKeysOf(responses), body)
	_, rd := s.deref("spec", r)
	rm := asMap(rd)
	content := asMap(rm["content"])
	if len(content) == 0 {
		require.Empty(t, body, "%s: %s documents no body", label, o.key())
	} else {
		mt, _, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
		require.NoError(t, err, label)
		media, ok := content[mt]
		require.True(t, ok, "%s: Content-Type %s is not documented for %s %s", label, mt, o.key(), status)
		if mt == "application/json" {
			s.validate(t, s.schemaOf(media), body, fmt.Sprintf("%s -> %s %s", label, o.key(), status))
		}
	}
	headers := asMap(rm["headers"])
	for _, h := range []string{"ETag", "Location", "X-Frapto-Warning"} {
		hv, declared := headers[h]
		present := resp.Header.Get(h) != ""
		if present {
			require.True(t, declared, "%s: %s sends %s but %s %s does not declare it", label, o.key(), h, o.key(), status)
		}
		_, hd := s.deref("spec", hv)
		if declared && asMap(hd)["required"] == true {
			require.True(t, present, "%s: %s %s declares a required %s header", label, o.key(), status, h)
		}
	}
}

func TestOpenAPILiveResponsesConform(t *testing.T) {
	s := loadSpec(t)
	e := newContractEnv(t)
	covered := map[string]bool{}
	do := func(id, method, path, body string, hdr map[string]string, want int) (*http.Response, []byte) {
		t.Helper()
		o := s.opByID(t, id)
		require.Equal(t, method, o.method, id)
		h := map[string]string{}
		if body != "" {
			h["Content-Type"] = "application/json"
		}
		for k, v := range hdr {
			h[k] = v
		}
		resp, raw := e.call(t, method, path, body, h)
		require.Equal(t, want, resp.StatusCode, "%s %s: %s", method, path, raw)
		s.conform(t, o, resp, raw, method+" "+path)
		covered[id] = true
		return resp, raw
	}
	field := func(raw []byte, path ...string) string {
		var v any
		require.NoError(t, json.Unmarshal(raw, &v))
		return fmt.Sprint(at(v, path...))
	}
	noAuth := map[string]string{"Authorization": ""}

	// health
	do("getHealth", "GET", "/admin/v1/health", "", noAuth, 200)
	do("getHealth", "GET", "/admin/v1/health?deep=true", "", nil, 200)
	do("getHealth", "GET", "/admin/v1/health?deep=true", "", noAuth, 401)
	do("getHealth", "GET", "/admin/v1/health?deep=maybe", "", nil, 400)

	// config
	resp, raw := do("getConfig", "GET", "/admin/v1/config", "", nil, 200)
	etag := resp.Header.Get("ETag")
	require.NotEmpty(t, etag)
	var got struct {
		Config json.RawMessage `json:"config"`
	}
	require.NoError(t, json.Unmarshal(raw, &got))
	cfgJSON := string(got.Config)
	do("getConfig", "GET", "/admin/v1/config?view=assistant", "", nil, 200)
	do("getConfig", "GET", "/admin/v1/config?view=effective", "", nil, 200)
	do("getConfig", "GET", "/admin/v1/config", "", map[string]string{"Accept": "application/toml"}, 200)
	do("getConfig", "GET", "/admin/v1/config?view=nope", "", nil, 400)

	add := `{"patch":[{"op":"add","path":"/aliases","value":{"smart":"fast"}}]}`
	do("validateConfig", "POST", "/admin/v1/config:validate", add, nil, 200)
	do("validateConfig", "POST", "/admin/v1/config:validate?view=assistant", `{"patch":[{"op":"replace","path":"/providers/0/type","value":"nope"}]}`, nil, 200)
	do("validateConfig", "POST", "/admin/v1/config:validate", `{}`, nil, 400)
	do("validateConfig", "POST", "/admin/v1/config:validate", add, map[string]string{"Content-Type": "text/plain"}, 415)
	do("diffConfig", "POST", "/admin/v1/config:diff", add, nil, 200)
	do("diffConfig", "POST", "/admin/v1/config:diff?view=assistant", add, nil, 200)

	do("putConfig", "PUT", "/admin/v1/config", cfgJSON, map[string]string{"If-Match": etag}, 200) // no change
	do("putConfig", "PUT", "/admin/v1/config", cfgJSON, nil, 428)
	do("putConfig", "PUT", "/admin/v1/config", cfgJSON, map[string]string{"If-Match": `"0000"`}, 412)
	do("putConfig", "PUT", "/admin/v1/config", `{"version":1,"providers":[{"id":"a","type":"nope"}]}`, map[string]string{"If-Match": etag}, 422)
	do("putConfig", "PUT", "/admin/v1/config", cfgJSON, map[string]string{"If-Match": etag, "Content-Type": "text/plain"}, 415)
	do("putConfig", "PUT", "/admin/v1/config", `{"version":1,"x":"`+strings.Repeat("a", 1<<20)+`"}`, map[string]string{"If-Match": etag}, 413)
	toml := string(e.disk(t)) + "\n# edited by the contract test\n"
	do("putConfig", "PUT", "/admin/v1/config", toml, map[string]string{"If-Match": etag, "Content-Type": "application/toml"}, 200)

	// providers
	do("listProviders", "GET", "/admin/v1/providers", "", nil, 200)
	prov := `{"id":"b","type":"fake","keys":["env:KB1"],"fake":{"models":["m"]}}`
	resp, _ = do("createProvider", "POST", "/admin/v1/providers", prov, nil, 201)
	require.Equal(t, "/admin/v1/providers/b", resp.Header.Get("Location"))
	do("createProvider", "POST", "/admin/v1/providers", prov, nil, 409)
	do("createProvider", "POST", "/admin/v1/providers", `{"id":"bad id","type":"fake"}`, nil, 422)
	do("createProvider", "POST", "/admin/v1/providers", `{"id":"c","nope":1}`, nil, 400)
	do("getProvider", "GET", "/admin/v1/providers/b", "", nil, 200)
	do("getProvider", "GET", "/admin/v1/providers/zzz", "", nil, 404)
	do("updateProvider", "PUT", "/admin/v1/providers/b", `{"id":"b","type":"fake","keys":["env:KB1","env:KB2"],"fake":{"models":["m","m2"]}}`, nil, 200)
	do("updateProvider", "PUT", "/admin/v1/providers/b", `{"id":"other","type":"fake"}`, nil, 400)
	do("updateProvider", "PUT", "/admin/v1/providers/b", prov, map[string]string{"If-Match": "*"}, 428)
	do("testProvider", "POST", "/admin/v1/providers/b:test", "", nil, 200)
	do("testProvider", "POST", "/admin/v1/providers/zzz:test", "", nil, 404)
	do("deleteProvider", "DELETE", "/admin/v1/providers/a", "", nil, 409)
	do("deleteProvider", "DELETE", "/admin/v1/providers/b", "", nil, 204)
	do("deleteProvider", "DELETE", "/admin/v1/providers/b", "", nil, 404)

	// keys
	resp, raw = do("createKey", "POST", "/admin/v1/keys", `{"name":"groq","value":"contract-test-value-0123456789"}`, nil, 201)
	require.Equal(t, "/admin/v1/keys/"+field(raw, "id"), resp.Header.Get("Location"))
	id := field(raw, "id")
	do("createKey", "POST", "/admin/v1/keys", `{"name":"groq","value":"contract-test-value-0123456789"}`, nil, 409)
	do("createKey", "POST", "/admin/v1/keys", `{"name":"groq","value":"contract-test-value-9876543210","replace":true}`, nil, 200)
	do("createKey", "POST", "/admin/v1/keys", `{"name":"bad name","value":"x"}`, nil, 400)
	do("createKey", "POST", "/admin/v1/keys", `{"name":"big","value":"`+strings.Repeat("a", 5000)+`"}`, nil, 413)
	do("listKeys", "GET", "/admin/v1/keys", "", nil, 200)
	do("disableKey", "POST", "/admin/v1/keys/"+id+":disable", "", nil, 200)
	do("testKey", "POST", "/admin/v1/keys/"+id+":test", "", nil, 200)
	do("enableKey", "POST", "/admin/v1/keys/"+id+":enable", "", nil, 200)
	do("enableKey", "POST", "/admin/v1/keys/key_0000000000000000:enable", "", nil, 404)
	envID := keyID("env:KA1")
	do("deleteKey", "DELETE", "/admin/v1/keys/"+envID, "", nil, 409) // not stored by Relay
	do("createProvider", "POST", "/admin/v1/providers", `{"id":"g","type":"fake","keys":["keychain:groq"]}`, nil, 201)
	do("deleteKey", "DELETE", "/admin/v1/keys/"+id, "", nil, 409) // in use
	do("deleteProvider", "DELETE", "/admin/v1/providers/g", "", nil, 204)
	do("deleteKey", "DELETE", "/admin/v1/keys/"+id, "", nil, 204)
	do("deleteKey", "DELETE", "/admin/v1/keys/"+id, "", nil, 404)

	// routes
	do("listRoutes", "GET", "/admin/v1/routes", "", nil, 200)
	rt := `{"name":"slow","targets":[{"model":"a/m"}]}`
	resp, _ = do("createRoute", "POST", "/admin/v1/routes", rt, nil, 201)
	require.Equal(t, "/admin/v1/routes/slow", resp.Header.Get("Location"))
	do("createRoute", "POST", "/admin/v1/routes", rt, nil, 409)
	do("createRoute", "POST", "/admin/v1/routes", `{"name":"ghost","targets":[{"model":"nobody/m"}]}`, nil, 422)
	do("getRoute", "GET", "/admin/v1/routes/slow", "", nil, 200)
	do("getRoute", "GET", "/admin/v1/routes/zzz", "", nil, 404)
	do("updateRoute", "PUT", "/admin/v1/routes/slow", `{"name":"slow","targets":[{"model":"a/m"},{"model":"a/m2"}]}`, nil, 200)
	do("deleteRoute", "DELETE", "/admin/v1/routes/fast", "", nil, 409) // defaults.chat
	do("deleteRoute", "DELETE", "/admin/v1/routes/slow", "", nil, 204)
	do("deleteRoute", "DELETE", "/admin/v1/routes/slow", "", nil, 404)
	do("simulateRoute", "POST", "/admin/v1/routes/fast:simulate", "", nil, 200)
	do("simulateRoute", "POST", "/admin/v1/routes/nope:simulate", "", nil, 404)

	// logs, usage, models, jobs
	e.chat(t, "contract test")
	var rid string
	require.Eventually(t, func() bool {
		_, raw := e.call(t, "GET", "/admin/v1/logs", "", nil)
		var v struct {
			Requests []struct {
				ID string `json:"id"`
			} `json:"requests"`
		}
		if json.Unmarshal(raw, &v) != nil || len(v.Requests) == 0 {
			return false
		}
		rid = v.Requests[0].ID
		return true
	}, 5*time.Second, 20*time.Millisecond)
	do("listLogs", "GET", "/admin/v1/logs", "", nil, 200)
	do("listLogs", "GET", "/admin/v1/logs?limit=0", "", nil, 400)
	do("getLog", "GET", "/admin/v1/logs/"+rid, "", nil, 200)
	do("getLog", "GET", "/admin/v1/logs/req_none", "", nil, 404)
	do("getUsage", "GET", "/admin/v1/usage", "", nil, 200)
	do("getUsage", "GET", "/admin/v1/usage?since=bad", "", nil, 400)
	do("listModels", "GET", "/admin/v1/models", "", nil, 200)
	do("syncModels", "POST", "/admin/v1/models:sync", "", nil, 200)
	do("listJobs", "GET", "/frapto/v1/jobs", "", nil, 503) // this env has no job manager
	do("getJob", "GET", "/frapto/v1/jobs/job_00000000000000000000000000", "", nil, 503)
	do("cancelJob", "POST", "/frapto/v1/jobs/job_00000000000000000000000000:cancel", "", nil, 503)

	// events: the handshake, then a frame of every kind from its real producer.
	ws := s.opByID(t, "subscribeEvents")
	resp, raw = e.call(t, "GET", "/admin/v1/events?token=frl_x", "", map[string]string{"Authorization": ""})
	require.Equal(t, 401, resp.StatusCode, "a token in the URL is not accepted")
	s.conform(t, ws, resp, raw, "events with a query token")
	resp, raw = e.call(t, "GET", "/admin/v1/events?types=nope", "", nil)
	require.Equal(t, 400, resp.StatusCode)
	s.conform(t, ws, resp, raw, "events with bad types")
	resp, raw = e.call(t, "GET", "/admin/v1/events", "", map[string]string{"Origin": "https://evil.example"})
	require.Equal(t, 403, resp.StatusCode)
	s.conform(t, ws, resp, raw, "events from a foreign origin")

	c, hs, err := e.dial(t, "", subproto(testToken))
	require.NoError(t, err)
	require.Equal(t, http.StatusSwitchingProtocols, hs.StatusCode)
	require.Contains(t, responseStatuses(ws), "101")
	require.Equal(t, "frapto.v1", c.Subprotocol(), "only frapto.v1 is selected, never the token")
	covered["subscribeEvents"] = true
	p := pumpOf(c)
	frameOf := func(want string) {
		t.Helper()
		for i := 0; i < 50; i++ {
			f, rawFrame := p.next(t)
			if f.Type != want {
				continue
			}
			schema := asMap(at(s.root, "components", "schemas", "Event"+pascal(want)))
			require.NotEmpty(t, schema, "components.schemas.Event%s", pascal(want))
			s.validate(t, schema, []byte(rawFrame), "frame "+want)
			return
		}
		t.Fatalf("no %s frame", want)
	}
	frameOf("hello")

	e.chat(t, "contract test again")
	frameOf("request.completed")
	cur, _ := e.call(t, "GET", "/admin/v1/config", "", nil)
	do("putConfig", "PUT", "/admin/v1/config", mustJSON(t, map[string]any{"version": 1, "providers": []any{
		map[string]any{"id": "a", "type": "fake", "keys": []string{"env:KA1"}}},
		"routes":   []any{map[string]any{"name": "fast", "targets": []any{map[string]any{"model": "a/m"}}}},
		"defaults": map[string]any{"chat": "fast"}, "aliases": map[string]string{"smart": "fast"}}),
		map[string]string{"If-Match": cur.Header.Get("ETag")}, 200)
	frameOf("config.reloaded")
	do("disableKey", "POST", "/admin/v1/keys/"+envID+":disable", "", nil, 200)
	frameOf("key.state_changed")
	for i := 0; i < 20; i++ {
		e.br.Report("a/m", chat.ClassServer, false)
	}
	frameOf("breaker.changed")
	e.bridge.JobUpdated(store.JobRecord{ID: "job_00000000000000000000000001", Kind: "video", State: "running", Target: "a/m",
		Progress: 0.5, CreatedAt: time.Now(), UpdatedAt: time.Now()})
	frameOf("job.updated")

	// Every operation was exercised.
	for _, o := range s.operations(t) {
		require.True(t, covered[o.id], "the live test never called %s", o.id)
	}
}

func pascal(eventType string) string {
	var b strings.Builder
	for _, part := range strings.FieldsFunc(eventType, func(r rune) bool { return r == '.' || r == '_' }) {
		b.WriteString(strings.ToUpper(part[:1]) + part[1:])
	}
	return b.String()
}

// numOf reads a YAML number (int or float) as float64.
func numOf(v any) (float64, bool) {
	switch n := v.(type) {
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case uint64:
		return float64(n), true
	case float64:
		return n, true
	}
	return 0, false
}
