// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const (
	groqValue  = "gsk-abcdefghij1234" // 18 characters: the API shows only "…1234"
	shortValue = "shortvalue"         // under 12 characters: "****"
)

// keysEnv is the admin API over a config with keychain, env and file key
// references, an in-memory keychain, a real database and a Tracker.
type keysEnv struct {
	*cfgEnv
	res     *secrets.Resolver
	db      *store.Store
	tr      *health.Tracker
	fileRef string
}

func keysDoc(fileRef string) string {
	return baseTOML + `
[[providers]]
id = "a2"
type = "fake"
keys = ["env:KA1", "keychain:groq"]
[providers.fake]
models = ["m1", "m2"]

[[providers]]
id = "b"
type = "fake"
keys = ["keychain:groq", "env:KB1"]
headers = { "X-Org" = "keychain:orgid" }
[providers.fake]
models = ["m1"]

[[providers]]
id = "c"
type = "fake"
keys = ["` + fileRef + `", "env:KGONE"]
`
}

// newKeysEnv builds the environment; later options may replace what it set.
func newKeysEnv(t *testing.T, opts ...func(*Options)) *keysEnv {
	t.Helper()
	keyring.MockInit()
	dir := t.TempDir()
	kf := filepath.Join(dir, "api-key.txt")
	require.NoError(t, os.WriteFile(kf, []byte("file-secret-value-0001\n"), 0o600))
	res := &secrets.Resolver{SecretsFile: filepath.Join(dir, "secrets.toml"), Env: func(k string) string {
		if k == "KA1" || k == "KB1" {
			return "env-" + k + "-secretvalue"
		}
		return ""
	}}
	db, err := store.Open(filepath.Join(dir, "relay.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	k := &keysEnv{res: res, db: db, fileRef: "file:" + kf}
	base := func(o *Options) {
		k.tr = health.NewTracker(o.Store.Current().Policy, nil)
		pr := probe.NewProber(builtin.NewRegistry(o.Store.Current().Policy), res)
		pr.Disabled = k.tr.Disabled
		o.Secrets, o.DB, o.Tracker, o.Probe = res, db, k.tr, pr
	}
	k.cfgEnv = newCfgEnv(t, keysDoc(k.fileRef), append([]func(*Options){base}, opts...)...)
	return k
}

func keyIDOf(ref string) string {
	h := sha256.Sum256([]byte(ref))
	return "key_" + hex.EncodeToString(h[:])[:16]
}

func (k *keysEnv) post(t *testing.T, body string) (*http.Response, []byte) {
	t.Helper()
	return k.call(t, http.MethodPost, "/admin/v1/keys", body, jsonCT)
}

func (k *keysEnv) store(t *testing.T, name, value string) {
	t.Helper()
	resp, raw := k.post(t, fmt.Sprintf(`{"name":%q,"value":%q,"replace":true}`, name, value))
	require.Less(t, resp.StatusCode, 300, string(raw))
}

func (k *keysEnv) list(t *testing.T) map[string]keyJSON {
	t.Helper()
	resp, raw := k.call(t, http.MethodGet, "/admin/v1/keys", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var out struct {
		Keys []keyJSON `json:"keys"`
	}
	require.NoError(t, json.Unmarshal(raw, &out), string(raw))
	m := map[string]keyJSON{}
	for _, kj := range out.Keys {
		m[kj.Ref] = kj
	}
	return m
}

func decodeKey(t *testing.T, raw []byte) keyJSON {
	t.Helper()
	var kj keyJSON
	require.NoError(t, json.Unmarshal(raw, &kj), string(raw))
	return kj
}

func providerStates(kj keyJSON) map[string]string {
	m := map[string]string{}
	for _, u := range kj.Providers {
		m[u.ProviderID] = u.State
	}
	return m
}

// ---- POST /keys ------------------------------------------------------------

func TestKeyPostStoresValueAndReturnsNoValue(t *testing.T) {
	k := newKeysEnv(t)
	resp, raw := k.post(t, `{"name":"groq","value":"`+groqValue+`"}`)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	require.Equal(t, "/admin/v1/keys/"+keyIDOf("keychain:groq"), resp.Header.Get("Location"))
	require.Equal(t, "no-store", resp.Header.Get("Cache-Control"))
	require.NotContains(t, string(raw), groqValue)
	kj := decodeKey(t, raw)
	require.Equal(t, keyIDOf("keychain:groq"), kj.ID)
	require.Equal(t, "keychain:groq", kj.Ref)
	require.Equal(t, "groq", kj.Name)
	require.Equal(t, "keychain", kj.Scheme)
	require.Equal(t, "keychain", kj.Backend)
	require.Equal(t, "…1234", kj.Masked)
	require.True(t, kj.Available)
	require.False(t, kj.Disabled)
	require.False(t, kj.Orphan)
	require.Equal(t, map[string]string{"a2": "ok", "b": "ok"}, providerStates(kj))

	s, err := k.res.Resolve(secrets.Ref{Scheme: "keychain", Name: "groq"})
	require.NoError(t, err)
	require.Equal(t, groqValue, s.Value)
	v, err := keyring.Get(secrets.KeychainService, "groq")
	require.NoError(t, err)
	require.Equal(t, groqValue, v)
}

// Every success and failure path, with the value in the request: neither a
// response nor a log line ever holds it.
func TestKeyValueNeverInResponseOrLog(t *testing.T) {
	const val = "gsk-NEVERLEAKTHISVALUE-98765"
	k := newKeysEnv(t)
	long := strings.Repeat("x", 5000)
	type call struct{ method, path, body string }
	calls := []call{
		{"POST", "/admin/v1/keys", `{"name":"groq","value":"` + val + `"}`},
		{"POST", "/admin/v1/keys", `{"name":"groq","value":"` + val + `"}`},                    // duplicate
		{"POST", "/admin/v1/keys", `{"name":"groq","value":"` + val + `","replace":true}`},     // replace
		{"POST", "/admin/v1/keys", `{"name":"-bad name","value":"` + val + `"}`},               // bad name
		{"POST", "/admin/v1/keys", `{"name":"x","value":"` + val + `","extra":1}`},             // unknown field
		{"POST", "/admin/v1/keys", `{"name":"x","value":"` + val + `"`},                        // truncated
		{"POST", "/admin/v1/keys", `{"name":"x","value":"` + val + long + `"}`},                // too large
		{"POST", "/admin/v1/keys", `{"name":"` + val + `","value":"` + val + `"}`},             // value as name
		{"POST", "/admin/v1/keys", `{"name":"x","value":["` + val + `"]}`},                     // wrong type
		{"POST", "/admin/v1/keys", `{"name":"x","value":"` + strings.Repeat("v", 2049) + `"}`}, // too long
		{"GET", "/admin/v1/keys", ""},
		{"POST", "/admin/v1/keys/" + keyIDOf("keychain:groq") + ":test", ""},
		{"POST", "/admin/v1/keys/" + keyIDOf("keychain:groq") + ":disable", ""},
		{"POST", "/admin/v1/keys/" + keyIDOf("keychain:groq") + ":enable", ""},
		{"DELETE", "/admin/v1/keys/" + keyIDOf("keychain:groq"), ""},
		{"DELETE", "/admin/v1/keys/key_0000000000000000", ""},
		{"DELETE", "/admin/v1/keys/" + keyIDOf("env:KA1"), ""},
	}
	for _, c := range calls {
		hdr := map[string]string(nil)
		if c.body != "" {
			hdr = jsonCT
		}
		resp, raw := k.call(t, c.method, c.path, c.body, hdr)
		require.NotContains(t, string(raw), val, "%s %s -> %d", c.method, c.path, resp.StatusCode)
		require.NotContains(t, string(raw), "NEVERLEAK", "%s %s", c.method, c.path)
	}
	// a keychain that fails with an error of its own
	keyring.MockInitWithError(errors.New("password too long"))
	resp, raw := k.post(t, `{"name":"other","value":"`+val+`"}`)
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode, string(raw))
	require.NotContains(t, string(raw), val)
	require.NotContains(t, k.logs.String(), val)
	require.NotContains(t, k.logs.String(), "NEVERLEAK")
}

// The structs that hold a value mask themselves, so that logging one by
// mistake (slog, %v, %+v, %#v, JSON) prints nothing of it.
func TestKeyBodyMasksItself(t *testing.T) {
	const val = "gsk-NEVERLEAKTHISVALUE-98765"
	b := keyBody{Name: "groq", Value: keyValue(val), Replace: true}
	for _, s := range []string{
		fmt.Sprint(b), fmt.Sprintf("%v", b), fmt.Sprintf("%+v", b), fmt.Sprintf("%#v", b), fmt.Sprintf("%s|%q", b, b),
		fmt.Sprint(&b), fmt.Sprintf("%+v", &b), fmt.Sprint(b.Value), fmt.Sprintf("%#v", b.Value), b.String(), b.Value.String(),
	} {
		require.NotContains(t, s, val)
	}
	j, err := json.Marshal(b)
	require.NoError(t, err)
	require.NotContains(t, string(j), val)
	j, err = json.Marshal(b.Value)
	require.NoError(t, err)
	require.NotContains(t, string(j), val)
	var buf bytes.Buffer
	slog.New(slog.NewJSONHandler(&buf, nil)).Info("x", "body", b, "value", b.Value, slog.Any("p", &b))
	slog.New(slog.NewTextHandler(&buf, nil)).Info("x", "body", b, "value", b.Value, slog.Any("p", &b))
	require.NotContains(t, buf.String(), val)
	// and it still decodes
	var d keyBody
	require.NoError(t, json.Unmarshal([]byte(`{"name":"n","value":"`+val+`"}`), &d))
	require.Equal(t, val, string(d.Value))
}

func TestKeyPostErrorsDoNotEchoValue(t *testing.T) {
	const val = "gsk-ECHOCHECKVALUE-0001"
	k := newKeysEnv(t)
	k.store(t, "dup", val)
	cases := []struct {
		name, body string
		status     int
	}{
		{"invalid json", `{"name":"x","value":"` + val, 400},
		{"not an object", `["` + val + `"]`, 400},
		{"unknown field", `{"name":"x","value":"` + val + `","other":"` + val + `"}`, 400},
		{"wrong type", `{"name":"x","value":{"a":"` + val + `"}}`, 400},
		{"huge body", `{"name":"x","value":"` + val + strings.Repeat("z", 5000) + `"}`, 413},
		{"duplicate", `{"name":"dup","value":"` + val + `"}`, 409},
		{"bad name", `{"name":"a b","value":"` + val + `"}`, 400},
		{"name is the value", `{"name":"` + val + `","value":"` + val + `"}`, 400},
		{"trailing content", `{"name":"x","value":"` + val + `"} ` + val, 400},
	}
	for _, c := range cases {
		resp, raw := k.post(t, c.body)
		require.Equal(t, c.status, resp.StatusCode, "%s: %s", c.name, raw)
		require.NotContains(t, string(raw), val, c.name)
		require.NotContains(t, string(raw), "ECHOCHECK", c.name)
	}
	require.NotContains(t, k.logs.String(), val)
}

func TestKeyPostBodyIsCappedAt4KiB(t *testing.T) {
	k := newKeysEnv(t)
	resp, raw := k.post(t, `{"name":"x","value":"`+strings.Repeat("v", 4096)+`"}`)
	require.Equal(t, http.StatusRequestEntityTooLarge, resp.StatusCode, string(raw))
	// a value at the limit with a small envelope fits
	resp, raw = k.post(t, `{"name":"x","value":"`+strings.Repeat("v", 2048)+`"}`)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
}

func TestKeyPostDuplicate409AndReplace(t *testing.T) {
	k := newKeysEnv(t)
	resp, raw := k.post(t, `{"name":"groq","value":"`+groqValue+`"}`)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))

	resp, raw = k.post(t, `{"name":"groq","value":"gsk-differentvalue9999"}`)
	require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "already_exists", typ)
	s, err := k.res.Resolve(secrets.Ref{Scheme: "keychain", Name: "groq"})
	require.NoError(t, err)
	require.Equal(t, groqValue, s.Value, "a refused duplicate changes nothing")

	resp, raw = k.post(t, `{"name":"groq","value":"gsk-differentvalue9999","replace":true}`)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, "…9999", decodeKey(t, raw).Masked)
	s, err = k.res.Resolve(secrets.Ref{Scheme: "keychain", Name: "groq"})
	require.NoError(t, err)
	require.Equal(t, "gsk-differentvalue9999", s.Value)
}

// Replacing the value of a key that was marked invalid or is cooling gives the
// new value a clean slate (the old failure was the old value's); it does not
// enable a disabled key.
func TestKeyPostReplaceResetsFailureStateButNotDisabled(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	k.tr.ReportFailure(health.KeyID("a2/keychain:groq"), &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	k.tr.ReportFailure(health.KeyID("b/keychain:groq"), &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429})
	k.tr.SetDisabled("keychain:groq", true)
	resp, raw := k.post(t, `{"name":"groq","value":"gsk-differentvalue9999","replace":true}`)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.True(t, k.tr.Disabled("keychain:groq"))
	k.tr.SetDisabled("keychain:groq", false)
	require.Equal(t, health.StateOK, k.tr.Detail("a2/keychain:groq").State)
	require.Equal(t, health.StateOK, k.tr.Detail("b/keychain:groq").State)
}

func TestKeyPostNameCharset400(t *testing.T) {
	k := newKeysEnv(t)
	for _, name := range []string{"", "-lead", ".lead", "_lead", "has space", "sl/ash", "co:lon", "ünï", strings.Repeat("a", 65), "a\nb"} {
		body, _ := json.Marshal(map[string]any{"name": name, "value": groqValue})
		resp, raw := k.post(t, string(body))
		require.Equal(t, http.StatusBadRequest, resp.StatusCode, "%q: %s", name, raw)
		typ, _ := errBody(t, raw)
		require.Equal(t, "invalid_request", typ)
	}
	for _, name := range []string{"a", "A9", "my-key_1.v2", strings.Repeat("a", 64)} {
		body, _ := json.Marshal(map[string]any{"name": name, "value": groqValue})
		resp, raw := k.post(t, string(body))
		require.Equal(t, http.StatusCreated, resp.StatusCode, "%q: %s", name, raw)
	}
}

// A name travels in references, paths and lists; one that looks like a
// credential (a key pasted into the wrong box) is refused.
func TestKeyPostNameLooksLikeCredential400(t *testing.T) {
	k := newKeysEnv(t)
	for _, name := range []string{"sk-abcdefghijklmnopqrstuvwxyz0123", "ghp_ABCDEFGHIJKLMNOPQRSTUV123456"} {
		body, _ := json.Marshal(map[string]any{"name": name, "value": groqValue})
		resp, raw := k.post(t, string(body))
		require.Equal(t, http.StatusBadRequest, resp.StatusCode, "%s", raw)
		require.NotContains(t, string(raw), name)
	}
	names, err := k.res.List()
	require.NoError(t, err)
	require.Empty(t, names)
}

func TestKeyPostValueTooLong400(t *testing.T) {
	k := newKeysEnv(t)
	for _, v := range []string{"", "   ", strings.Repeat("v", 2049), "line\nbreak", "ctl\x01char"} {
		body, _ := json.Marshal(map[string]any{"name": "x", "value": v})
		resp, raw := k.post(t, string(body))
		require.Equal(t, http.StatusBadRequest, resp.StatusCode, "%q: %s", v, raw)
	}
	// surrounding whitespace (a paste) is trimmed; 2048 characters are fine (the
	// 4 KiB body cap is what limits a value made of multi-byte characters)
	resp, raw := k.post(t, `{"name":"x","value":"  `+strings.Repeat("é", 1000)+`\n"}`)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	s, err := k.res.Resolve(secrets.Ref{Scheme: "keychain", Name: "x"})
	require.NoError(t, err)
	require.Equal(t, strings.Repeat("é", 1000), s.Value)
	resp, raw = k.post(t, `{"name":"y","value":"`+strings.Repeat("v", 2048)+`"}`)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
}

func TestKeyPostRequiresJSON(t *testing.T) {
	k := newKeysEnv(t)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys", `name=x`, map[string]string{"Content-Type": "text/plain"})
	require.Equal(t, http.StatusUnsupportedMediaType, resp.StatusCode, string(raw))
}

func TestKeyPostKeychainUnavailableFallsBackToFileAndSaysSo(t *testing.T) {
	k := newKeysEnv(t)
	keyring.MockInitWithError(keyring.ErrUnsupportedPlatform)
	resp, raw := k.post(t, `{"name":"groq","value":"`+groqValue+`"}`)
	require.Equal(t, http.StatusCreated, resp.StatusCode, string(raw))
	kj := decodeKey(t, raw)
	require.Equal(t, "file", kj.Backend, "the GUI can warn that the value is in a plain file")
	require.Equal(t, "…1234", kj.Masked)
	require.True(t, kj.Available)
	require.NotContains(t, string(raw), groqValue)
	fi, err := os.Stat(k.res.SecretsFile)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), fi.Mode().Perm())
	require.Equal(t, "file", k.list(t)["keychain:groq"].Backend)
}

// ---- keychain operations that hang -----------------------------------------

// hangingSecrets is a SecretStore whose chosen calls block until released.
type hangingSecrets struct {
	*secrets.Resolver
	block                  chan struct{}
	hangStore, hangBackend bool
	hangDelete             bool
	hangList, panicStore   bool
	panicList              bool
	entered                atomic.Int32 // calls of Store that started
}

func (h *hangingSecrets) List() ([]string, error) {
	if h.panicList {
		panic("boom")
	}
	if h.hangList {
		<-h.block
		return nil, errors.New("released")
	}
	return h.Resolver.List()
}

func (h *hangingSecrets) Store(name, value string) (secrets.Ref, error) {
	if h.panicStore {
		panic("boom")
	}
	h.entered.Add(1)
	if h.hangStore {
		<-h.block
		return secrets.Ref{}, errors.New("released") // never touches the keychain a later test sets up
	}
	return h.Resolver.Store(name, value)
}

// released reports whether the test is over: from then on nothing here may
// touch the (global, mocked) keychain, which a later test sets up again.
func (h *hangingSecrets) released() bool {
	select {
	case <-h.block:
		return true
	default:
		return false
	}
}

func (h *hangingSecrets) Resolve(ref secrets.Ref) (secrets.Secret, error) {
	if h.released() {
		return secrets.Secret{}, errors.New("released")
	}
	return h.Resolver.Resolve(ref)
}

func (h *hangingSecrets) Backend(name string) secrets.Backend {
	if h.hangBackend {
		<-h.block
		return secrets.BackendNone
	}
	return h.Resolver.Backend(name)
}

func (h *hangingSecrets) Delete(name string) error {
	if h.hangDelete {
		<-h.block
		return errors.New("released")
	}
	return h.Resolver.Delete(name)
}

func hang(t *testing.T, mut func(h *hangingSecrets)) func(*Options) {
	old := keychainTimeout
	keychainTimeout = 50 * time.Millisecond
	block := make(chan struct{})
	t.Cleanup(func() { keychainTimeout = old; close(block) })
	return func(o *Options) {
		res, ok := o.Secrets.(*secrets.Resolver)
		if !ok {
			panic("hang wants the resolver set by newKeysEnv")
		}
		h := &hangingSecrets{Resolver: res, block: block}
		mut(h)
		o.Secrets = h
	}
}

func TestKeyPostKeychainTimeout504(t *testing.T) {
	k := newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.hangStore = true }))
	resp, raw := k.post(t, `{"name":"groq","value":"`+groqValue+`"}`)
	require.Equal(t, http.StatusGatewayTimeout, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "keychain_timeout", typ)
	require.NotContains(t, string(raw), groqValue)
	require.NotContains(t, k.logs.String(), groqValue)
	// other endpoints still answer
	resp, _ = k.call(t, http.MethodGet, "/admin/v1/providers", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)
}

func TestKeysListKeychainTimeout504(t *testing.T) {
	k := newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.hangBackend = true }))
	resp, raw := k.call(t, http.MethodGet, "/admin/v1/keys", "", nil)
	require.Equal(t, http.StatusGatewayTimeout, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "keychain_timeout", typ)
}

func TestKeyDeleteKeychainTimeout504(t *testing.T) {
	k := newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.hangDelete = true }))
	k.store(t, "spare", groqValue)
	resp, raw := k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf("keychain:spare"), "", nil)
	require.Equal(t, http.StatusGatewayTimeout, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "keychain_timeout", typ)
}

// A hung keychain call that never returns cannot pile up goroutines without
// bound: after a few stuck calls further ones are refused at once.
func TestKeychainCallsAreBoundedWhenStuck(t *testing.T) {
	var entered *atomic.Int32
	k := newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.hangStore = true; entered = &h.entered }))
	for i := 0; i < 10; i++ {
		resp, raw := k.post(t, fmt.Sprintf(`{"name":"k%d","value":"`+groqValue+`"}`, i))
		require.Equal(t, http.StatusGatewayTimeout, resp.StatusCode, string(raw))
	}
	require.LessOrEqual(t, int(entered.Load()), keychainSlotCount, "stuck calls are capped; the rest are refused without starting")
}

// ---- GET /keys -------------------------------------------------------------

func TestKeysListMasked(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	k.store(t, "orgid", shortValue)
	resp, raw := k.call(t, http.MethodGet, "/admin/v1/keys", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, "no-store", resp.Header.Get("Cache-Control"))
	for _, secret := range []string{groqValue, shortValue, "env-KA1-secretvalue", "env-KB1-secretvalue", "file-secret-value-0001", "gsk-abcdefghij"} {
		require.NotContains(t, string(raw), secret)
	}
	m := k.list(t)
	require.Equal(t, "…1234", m["keychain:groq"].Masked)
	require.Equal(t, "****", m["keychain:orgid"].Masked)
	require.Equal(t, "…alue", m["env:KA1"].Masked)
	require.Equal(t, "…0001", m["file:api-key.txt"].Masked)
}

func TestKeysListIncludesEnvAndFileRefsFromConfig(t *testing.T) {
	k := newKeysEnv(t)
	m := k.list(t)
	for _, ref := range []string{"env:KA1", "env:KB1", "env:KGONE", "keychain:groq", "keychain:orgid"} {
		require.Contains(t, m, ref)
		require.Equal(t, keyIDOf(ref), m[ref].ID)
	}
	fileKey := m["file:api-key.txt"]
	require.Equal(t, keyIDOf(k.fileRef), fileKey.ID, "the id comes from the whole reference")
	require.Equal(t, "file", fileKey.Scheme)
	require.Equal(t, "api-key.txt", fileKey.Name, "a file reference is named by its file name only")
	require.True(t, fileKey.Available)
	require.Empty(t, fileKey.Backend, "backend is for keychain keys")
	require.NotContains(t, fmt.Sprint(m), filepath.Dir(k.fileRef[len("file:"):]), "the directory of a key file is not in the list")

	require.True(t, m["env:KA1"].Available)
	require.Equal(t, "env", m["env:KA1"].Scheme)
	require.Equal(t, "KA1", m["env:KA1"].Name)
	require.False(t, m["env:KGONE"].Available)
	require.Empty(t, m["env:KGONE"].Masked)
	require.False(t, m["keychain:groq"].Available, "referenced but nothing stored")
	require.Empty(t, m["keychain:groq"].Backend)
	require.Equal(t, map[string]string{"a2": "ok", "b": "ok"}, providerStates(m["keychain:groq"]))
	require.Equal(t, map[string]string{"b": "ok"}, providerStates(m["keychain:orgid"]), "a header reference is a use too")
	require.Equal(t, map[string]string{"a": "ok", "a2": "ok"}, providerStates(m["env:KA1"]))
	for _, kj := range m {
		require.False(t, kj.Orphan, kj.Ref)
	}
}

func TestKeysListOrphan(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "spare", groqValue)
	k.store(t, "groq", groqValue)
	m := k.list(t)
	require.True(t, m["keychain:spare"].Orphan)
	require.Empty(t, m["keychain:spare"].Providers)
	require.NotNil(t, m["keychain:spare"].Providers)
	require.False(t, m["keychain:groq"].Orphan)
	require.True(t, m["keychain:spare"].Available)

	resp, raw := k.call(t, http.MethodGet, "/admin/v1/keys", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Contains(t, string(raw), `"providers":[]`, "always a list")
}

func TestKeysListStateFromTracker(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	k.tr.ReportFailure(health.KeyID("a2/keychain:groq"), &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, RetryAfter: "120", Message: "upstream said sk-UPSTREAMMSG123456"})
	k.tr.ReportFailure(health.KeyID("b/env:KB1"), &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	k.tr.SetDisabled("env:KA1", true)

	resp, raw := k.call(t, http.MethodGet, "/admin/v1/keys", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NotContains(t, string(raw), "UPSTREAMMSG", "only the class of an upstream error is kept")
	m := k.list(t)

	groq := m["keychain:groq"]
	require.Equal(t, map[string]string{"a2": "cooling", "b": "ok"}, providerStates(groq))
	require.Equal(t, "a2", groq.Providers[0].ProviderID, "providers are sorted")
	require.NotNil(t, groq.Providers[0].Until)
	require.True(t, groq.Providers[0].Until.After(time.Now()))
	require.Equal(t, "rate_limited", groq.Providers[0].LastErrorClass)
	require.Nil(t, groq.Providers[1].Until)
	require.Empty(t, groq.Providers[1].LastErrorClass)

	require.Equal(t, map[string]string{"b": "invalid"}, providerStates(m["env:KB1"]))
	require.Equal(t, "auth", m["env:KB1"].Providers[0].LastErrorClass)

	ka := m["env:KA1"]
	require.True(t, ka.Disabled)
	require.Equal(t, map[string]string{"a": "disabled", "a2": "disabled"}, providerStates(ka))
	require.False(t, m["env:KB1"].Disabled)
}

func TestKeyIDStableAndPathSafe(t *testing.T) {
	k := newKeysEnv(t)
	a, b := k.list(t), k.list(t)
	idRe := regexp.MustCompile(`^key_[0-9a-f]{16}$`)
	for ref, kj := range a {
		require.Regexp(t, idRe, kj.ID, ref)
		require.Equal(t, b[ref].ID, kj.ID)
	}
	// a file reference holds slashes; the id has none and addresses the key
	id := keyIDOf(k.fileRef)
	require.Equal(t, id, a["file:api-key.txt"].ID)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+id+":test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
}

// A disabled reference that nothing uses any more (the provider was deleted,
// the key deleted elsewhere) stays listed, so that it can be enabled.
func TestKeysListShowsStaleDisabledRef(t *testing.T) {
	k := newKeysEnv(t)
	require.NoError(t, k.db.SetKeyDisabled(t.Context(), "env:GONE_VAR", true))
	k.tr.SetDisabled("env:GONE_VAR", true)
	m := k.list(t)
	require.True(t, m["env:GONE_VAR"].Disabled)
	require.True(t, m["env:GONE_VAR"].Orphan)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:GONE_VAR")+":enable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NotContains(t, k.list(t), "env:GONE_VAR")
}

// ---- DELETE ----------------------------------------------------------------

func TestKeyDeleteInUse409(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	k.store(t, "orgid", groqValue)
	for ref, want := range map[string][]string{"keychain:groq": {"a2", "b"}, "keychain:orgid": {"b"}} {
		resp, raw := k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf(ref), "", nil)
		require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
		var b struct {
			Error struct {
				Type      string   `json:"type"`
				Providers []string `json:"providers"`
			} `json:"error"`
		}
		require.NoError(t, json.Unmarshal(raw, &b))
		require.Equal(t, "in_use", b.Error.Type)
		require.Equal(t, want, b.Error.Providers, ref)
	}
	_, err := k.res.Resolve(secrets.Ref{Scheme: "keychain", Name: "groq"})
	require.NoError(t, err, "nothing was deleted")
}

func TestKeyDeleteEnvKey409NotStored(t *testing.T) {
	k := newKeysEnv(t)
	for _, ref := range []string{"env:KA1", k.fileRef, "env:KGONE"} {
		resp, raw := k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf(ref), "", nil)
		require.Equal(t, http.StatusConflict, resp.StatusCode, string(raw))
		typ, _ := errBody(t, raw)
		require.Equal(t, "not_stored_by_relay", typ)
	}
	b, err := os.ReadFile(k.fileRef[len("file:"):])
	require.NoError(t, err)
	require.Equal(t, "file-secret-value-0001\n", string(b), "the key file is untouched")
}

func TestKeyDeleteStored204(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "spare", groqValue)
	resp, raw := k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf("keychain:spare"), "", nil)
	require.Equal(t, http.StatusNoContent, resp.StatusCode, string(raw))
	require.Empty(t, raw)
	require.NotContains(t, k.list(t), "keychain:spare")
	_, err := k.res.Resolve(secrets.Ref{Scheme: "keychain", Name: "spare"})
	require.Error(t, err)
	_, err = keyring.Get(secrets.KeychainService, "spare")
	require.ErrorIs(t, err, keyring.ErrNotFound)
	resp, _ = k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf("keychain:spare"), "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, "it is gone")
}

// The disabled flag is stored by reference: left behind, it would come back
// when a key of that name is added again.
func TestKeyDeleteAlsoDeletesKeyStateRow(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "spare", groqValue)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:spare")+":disable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	dis, err := k.db.ListDisabledKeys(t.Context())
	require.NoError(t, err)
	require.Equal(t, []string{"keychain:spare"}, dis)

	resp, raw = k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf("keychain:spare"), "", nil)
	require.Equal(t, http.StatusNoContent, resp.StatusCode, string(raw))
	dis, err = k.db.ListDisabledKeys(t.Context())
	require.NoError(t, err)
	require.Empty(t, dis, "the key_state row is deleted with the key")
	require.False(t, k.tr.Disabled("keychain:spare"))

	k.store(t, "spare", groqValue)
	m := k.list(t)
	require.False(t, m["keychain:spare"].Disabled, "a re-added key is not disabled")
}

// A failure to clear the key state after the key itself is gone is reported and
// leaves the Tracker as the database has it; a retry finishes the job.
func TestKeyDeleteStateFailureLeavesTrackerAsTheDatabaseHasIt(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "spare", groqValue)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:spare")+":disable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, k.db.Close())
	resp, raw = k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf("keychain:spare"), "", nil)
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode, string(raw))
	require.True(t, k.tr.Disabled("keychain:spare"), "Tracker and database stay in step")
	_, err := k.res.Resolve(secrets.Ref{Scheme: "keychain", Name: "spare"})
	require.Error(t, err, "the secret itself is gone; only the flag could not be cleared")
}

// ---- :disable and :enable --------------------------------------------------

func TestKeyDisablePersistsAndTrackerSees(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:groq")+":disable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, "no-store", resp.Header.Get("Cache-Control"))
	kj := decodeKey(t, raw)
	require.True(t, kj.Disabled)
	require.Equal(t, map[string]string{"a2": "disabled", "b": "disabled"}, providerStates(kj), "it is disabled for every provider that uses the reference")
	require.NotContains(t, string(raw), groqValue)
	require.True(t, k.tr.Disabled("keychain:groq"))
	require.Equal(t, health.StateDisabled, k.tr.Detail("a2/keychain:groq").State)
	dis, err := k.db.ListDisabledKeys(t.Context())
	require.NoError(t, err)
	require.Equal(t, []string{"keychain:groq"}, dis)
	require.True(t, k.list(t)["keychain:groq"].Disabled)

	// idempotent
	resp, _ = k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:groq")+":disable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	// env and file keys can be disabled too
	for _, ref := range []string{"env:KA1", k.fileRef} {
		resp, raw = k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf(ref)+":disable", "", nil)
		require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
		require.True(t, decodeKey(t, raw).Disabled)
	}
}

// The database is written first. When that fails nothing is changed in the
// Tracker, so that it never says "disabled" about a key the database does not
// (the Tracker is rolled back by never having been touched).
func TestKeyDisableStoreFailureRollsBackTracker(t *testing.T) {
	k := newKeysEnv(t)
	require.NoError(t, k.db.Close())
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:KA1")+":disable", "", nil)
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "internal_error", typ)
	require.False(t, k.tr.Disabled("env:KA1"))
}

func TestKeyEnableStoreFailureLeavesTrackerDisabled(t *testing.T) {
	k := newKeysEnv(t)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:KA1")+":disable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, k.db.Close())
	resp, raw = k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:KA1")+":enable", "", nil)
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode, string(raw))
	require.True(t, k.tr.Disabled("env:KA1"))
}

func TestKeyEnableClearsInvalidAndCooldown(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	k.tr.ReportFailure(health.KeyID("a2/keychain:groq"), &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	k.tr.ReportFailure(health.KeyID("b/keychain:groq"), &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, RetryAfter: "600"})
	k.tr.ReportFailure(health.KeyID("b/env:KB1"), &chat.UpstreamError{Class: chat.ClassAuth, Status: 401})
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:groq")+":disable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	resp, raw = k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:groq")+":enable", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	kj := decodeKey(t, raw)
	require.False(t, kj.Disabled)
	require.Equal(t, map[string]string{"a2": "ok", "b": "ok"}, providerStates(kj), "invalid and cooling are cleared for every provider")
	require.False(t, k.tr.Disabled("keychain:groq"))
	dis, err := k.db.ListDisabledKeys(t.Context())
	require.NoError(t, err)
	require.Empty(t, dis)
	require.Equal(t, health.StateInvalid, k.tr.Detail("b/env:KB1").State, "other keys are not touched")
}

func TestKeyEnableDisableConcurrentKeepsStoreAndTrackerInStep(t *testing.T) {
	k := newKeysEnv(t)
	id := keyIDOf("env:KA1")
	var wg sync.WaitGroup
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			op := ":disable"
			if i%2 == 1 {
				op = ":enable"
			}
			req, err := http.NewRequest(http.MethodPost, k.srv.URL+"/admin/v1/keys/"+id+op, nil)
			if err != nil {
				return
			}
			req.Header.Set("Authorization", "Bearer "+testToken)
			if resp, err := k.srv.Client().Do(req); err == nil {
				_ = resp.Body.Close()
			}
		}()
	}
	wg.Wait()
	dis, err := k.db.ListDisabledKeys(t.Context())
	require.NoError(t, err)
	require.Equal(t, k.tr.Disabled("env:KA1"), len(dis) == 1, "database %v, tracker %v", dis, k.tr.Disabled("env:KA1"))
}

// ---- :test -----------------------------------------------------------------

func TestKeyTestEndpoint(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	k.store(t, "orgid", shortValue) // provider b's header secret
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:groq")+":test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.Equal(t, "no-store", resp.Header.Get("Cache-Control"))
	var r probe.Result
	require.NoError(t, json.Unmarshal(raw, &r), string(raw))
	require.True(t, r.OK, string(raw))
	require.Equal(t, probe.KindListModels, r.Kind)
	require.Len(t, r.Keys, 2, "one result for each provider that uses the key")
	require.Equal(t, "a2", r.Keys[0].Provider)
	require.Equal(t, "b", r.Keys[1].Provider)
	require.False(t, r.Disabled)
	require.NotContains(t, string(raw), groqValue)

	// an env key that is not set
	for _, ref := range []string{"env:KGONE"} {
		resp, raw = k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf(ref)+":test", "", nil)
		require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
		require.NoError(t, json.Unmarshal(raw, &r))
		require.False(t, r.OK, ref)
		require.Equal(t, probe.ClassKeyUnavailable, r.Class, ref)
	}
	// an orphan is only resolved
	k.store(t, "spare", groqValue)
	resp, raw = k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:spare")+":test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	require.NoError(t, json.Unmarshal(raw, &r))
	require.True(t, r.OK)
	require.Equal(t, probe.KindResolveOnly, r.Kind)
}

// A test is not a request: it leaves Tracker state alone (the probe has no
// access to it) and is allowed on a disabled key, which it marks.
func TestKeyTestOnDisabledKeyIsAllowedAndMarked(t *testing.T) {
	k := newKeysEnv(t)
	k.store(t, "groq", groqValue)
	k.store(t, "orgid", shortValue)
	k.tr.SetDisabled("keychain:groq", true)
	k.tr.ReportFailure(health.KeyID("a2/keychain:groq"), &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, RetryAfter: "600"})
	before := k.tr.Detail("a2/keychain:groq")
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:groq")+":test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var r probe.Result
	require.NoError(t, json.Unmarshal(raw, &r))
	require.True(t, r.Disabled, string(raw))
	require.True(t, r.OK, "the key itself was really tested")
	require.Equal(t, before, k.tr.Detail("a2/keychain:groq"))
	require.True(t, k.tr.Disabled("keychain:groq"), "a test does not enable the key")
}

func TestKeyTestNotAvailableWithoutProbe(t *testing.T) {
	k := newKeysEnv(t, func(o *Options) { o.Probe = nil })
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:KA1")+":test", "", nil)
	require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, string(raw))
}

func TestKeyTestKeychainTimeout504(t *testing.T) {
	old := keychainTimeout
	keychainTimeout = 50 * time.Millisecond
	block := make(chan struct{})
	t.Cleanup(func() { keychainTimeout = old; close(block) })
	k := newKeysEnv(t, func(o *Options) {
		res := &secrets.Resolver{Env: func(name string) string {
			if name == "KA1" {
				<-block
			}
			return "v"
		}}
		o.Secrets = res
		o.Probe = probe.NewProber(builtin.NewRegistry(o.Store.Current().Policy), res)
	})
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:KA1")+":test", "", nil)
	require.Equal(t, http.StatusGatewayTimeout, resp.StatusCode, string(raw))
	typ, _ := errBody(t, raw)
	require.Equal(t, "keychain_timeout", typ)
}

// The bulk test of a provider skips a disabled key and says so; an explicit
// test of that key (above) does not.
func TestProviderBulkTestSkipsDisabledKeys(t *testing.T) {
	k := newKeysEnv(t)
	k.tr.SetDisabled("env:KA1", true)
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/providers/a2:test", "", nil)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	var r probe.Result
	require.NoError(t, json.Unmarshal(raw, &r))
	require.Len(t, r.Keys, 2)
	require.Equal(t, "env:KA1", r.Keys[0].Ref)
	require.True(t, r.Keys[0].Disabled)
	require.Equal(t, probe.ClassSkipped, r.Keys[0].Class)
	require.False(t, r.Keys[0].OK)
	require.False(t, r.Keys[1].Disabled)
}

// ---- unknown ids, scope, availability --------------------------------------

func TestKeyUnknownID404(t *testing.T) {
	k := newKeysEnv(t)
	for _, c := range []struct{ method, path string }{
		{"DELETE", "/admin/v1/keys/key_0123456789abcdef"},
		{"POST", "/admin/v1/keys/key_0123456789abcdef:test"},
		{"POST", "/admin/v1/keys/key_0123456789abcdef:disable"},
		{"POST", "/admin/v1/keys/key_0123456789abcdef:enable"},
		{"DELETE", "/admin/v1/keys/not-an-id"},
		{"POST", "/admin/v1/keys/..%2f..:test"},
	} {
		resp, raw := k.call(t, c.method, c.path, "", nil)
		require.Equal(t, http.StatusNotFound, resp.StatusCode, "%s %s: %s", c.method, c.path, raw)
		typ, _ := errBody(t, raw)
		require.Equal(t, "not_found", typ)
	}
}

func TestKeyRoutesAreInTheAdminGroup(t *testing.T) {
	e := newKeysEnv(t, withScopes)
	got := map[walked]bool{}
	for _, w := range adminRoutesOf(t, e.handler) {
		got[w] = true
	}
	for _, w := range []walked{
		{http.MethodGet, "/admin/v1/keys"}, {http.MethodPost, "/admin/v1/keys"},
		{http.MethodDelete, "/admin/v1/keys/x"}, {http.MethodPost, "/admin/v1/keys/x:test"},
		{http.MethodPost, "/admin/v1/keys/x:enable"}, {http.MethodPost, "/admin/v1/keys/x:disable"},
	} {
		require.True(t, got[w], "the route walk must see %s %s", w.method, w.path)
		resp, raw := e.walkReq(t, w, chatOnlyToken)
		require.Equal(t, http.StatusForbidden, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
		resp, raw = e.walkReq(t, w, "")
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, "%s %s: %s", w.method, w.path, raw)
	}
}

func TestKeyEndpointsNotAvailableWithoutBackends(t *testing.T) {
	// no secrets, no database, no tracker
	e := newCfgEnv(t, keysDoc("file:/nowhere"))
	for _, c := range []struct{ method, path, body string }{
		{"GET", "/admin/v1/keys", ""},
		{"POST", "/admin/v1/keys", `{"name":"x","value":"abcdefgh"}`},
		{"DELETE", "/admin/v1/keys/" + keyIDOf("keychain:x"), ""},
		{"POST", "/admin/v1/keys/" + keyIDOf("env:KA1") + ":disable", ""},
		{"POST", "/admin/v1/keys/" + keyIDOf("env:KA1") + ":enable", ""},
		{"POST", "/admin/v1/keys/" + keyIDOf("env:KA1") + ":test", ""},
	} {
		hdr := map[string]string(nil)
		if c.body != "" {
			hdr = jsonCT
		}
		resp, raw := e.call(t, c.method, c.path, c.body, hdr)
		require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, "%s %s: %s", c.method, c.path, raw)
		typ, _ := errBody(t, raw)
		require.Equal(t, "not_available", typ)
	}
}

// Without a database the disabled state cannot be kept: refuse rather than
// disable a key until the next restart only.
func TestKeyDisableNeedsTheDatabase(t *testing.T) {
	k := newKeysEnv(t, func(o *Options) { o.DB = nil })
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:KA1")+":disable", "", nil)
	require.Equal(t, http.StatusServiceUnavailable, resp.StatusCode, string(raw))
	require.False(t, k.tr.Disabled("env:KA1"))
}

// A request for an id that is no key never reaches the keychain.
func TestKeyRequestsForUnknownIDsStayOutOfTheKeychain(t *testing.T) {
	k := newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.hangDelete = true }))
	resp, _ := k.call(t, http.MethodDelete, "/admin/v1/keys/key_ffffffffffffffff", "", nil)
	require.Equal(t, http.StatusNotFound, resp.StatusCode, "a hanging Delete was never called")
}

// A locked keychain (List hangs) does not stop an env or file key from being
// disabled or enabled: the id is found from the config and the database.
func TestKeyDisableEnableDoNotNeedTheKeychainList(t *testing.T) {
	k := newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.hangList = true }))
	for _, op := range []string{":disable", ":enable"} {
		resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("env:KA1")+op, "", nil)
		require.Equal(t, http.StatusOK, resp.StatusCode, "%s: %s", op, raw)
	}
	// a stored key nothing uses can only be found through the keychain: 504
	resp, raw := k.call(t, http.MethodPost, "/admin/v1/keys/"+keyIDOf("keychain:unused")+":disable", "", nil)
	require.Equal(t, http.StatusGatewayTimeout, resp.StatusCode, string(raw))
}

// A panic inside a keychain call is a 500, never a 201 for a value that was not
// stored nor a 404 for a key that may exist.
func TestKeyPanicInKeychainCallIs500(t *testing.T) {
	k := newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.panicStore = true }))
	resp, raw := k.post(t, `{"name":"x","value":"`+groqValue+`"}`)
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode, string(raw))
	require.NotContains(t, string(raw), groqValue)

	k = newKeysEnv(t, hang(t, func(h *hangingSecrets) { h.panicList = true }))
	resp, raw = k.call(t, http.MethodDelete, "/admin/v1/keys/"+keyIDOf("keychain:unused"), "", nil)
	require.Equal(t, http.StatusInternalServerError, resp.StatusCode, string(raw))
}

// The flag write finishes even when the request's context is already gone.
func TestKeyStateWriteSurvivesCancelledRequest(t *testing.T) {
	k := newKeysEnv(t)
	s := &server{Options: Options{DB: k.db, Tracker: k.tr, Log: slog.New(slog.DiscardHandler)}}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	require.NoError(t, s.setDisabled(ctx, "env:KA1", true))
	dis, err := k.db.ListDisabledKeys(t.Context())
	require.NoError(t, err)
	require.Equal(t, []string{"env:KA1"}, dis)
	require.True(t, k.tr.Disabled("env:KA1"))
	require.NoError(t, s.setDisabled(ctx, "env:KA1", false))
	dis, _ = k.db.ListDisabledKeys(t.Context())
	require.Empty(t, dis)
}
