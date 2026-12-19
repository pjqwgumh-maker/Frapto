// SPDX-License-Identifier: Apache-2.0

package config

import (
	"bytes"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/BurntSushi/toml"
	"github.com/stretchr/testify/require"
)

func tagName(tag reflect.StructTag, key string) string {
	name, _, _ := strings.Cut(tag.Get(key), ",")
	return name
}

func walkFields(t *testing.T, ty reflect.Type, path string, seen map[reflect.Type]bool) {
	t.Helper()
	for ty.Kind() == reflect.Pointer || ty.Kind() == reflect.Slice || ty.Kind() == reflect.Map {
		ty = ty.Elem()
	}
	if ty.Kind() != reflect.Struct || seen[ty] {
		return
	}
	seen[ty] = true
	if ty == reflect.TypeOf(Duration{}) {
		return
	}
	for i := 0; i < ty.NumField(); i++ {
		f := ty.Field(i)
		where := path + "." + f.Name
		tn, jn := tagName(f.Tag, "toml"), tagName(f.Tag, "json")
		require.NotEmpty(t, tn, "%s: toml tag missing", where)
		require.Equal(t, tn, jn, "%s: json tag must equal toml tag", where)
		if f.Type.Kind() == reflect.Struct {
			_, opts, _ := strings.Cut(f.Tag.Get("json"), ",")
			require.Contains(t, strings.Split(opts, ","), "omitzero", "%s: struct-typed fields need omitzero", where)
		}
		walkFields(t, f.Type, where, seen)
	}
}

// nilEmpty sets every empty slice and map reachable from v to nil.
func nilEmpty(v reflect.Value) {
	switch v.Kind() {
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			nilEmpty(v.Field(i))
		}
	case reflect.Pointer:
		if !v.IsNil() {
			nilEmpty(v.Elem())
		}
	case reflect.Slice:
		if v.Len() == 0 {
			v.SetZero()
			return
		}
		for i := 0; i < v.Len(); i++ {
			nilEmpty(v.Index(i))
		}
	case reflect.Map:
		if v.Len() == 0 {
			v.SetZero()
		}
	default:
	}
}

func TestJSONTagsMatchTOMLTags(t *testing.T) {
	walkFields(t, reflect.TypeOf(Config{}), "Config", map[reflect.Type]bool{})
}

func TestDocumentJSONRoundTrip(t *testing.T) {
	c, err := Load("testdata/example.toml")
	require.NoError(t, err)

	b, err := json.Marshal(c)
	require.NoError(t, err)
	var back Config
	require.NoError(t, json.Unmarshal(b, &back))
	// `keys = []` and an absent key are the same document: omitempty drops the
	// empty slice, so compare with empty slices and maps normalised to nil.
	want := *c
	nilEmpty(reflect.ValueOf(&want).Elem())
	require.Equal(t, want, back)

	// Durations travel as strings such as "30s".
	require.Contains(t, string(b), `"cooldown_429_base":"30s"`)

	// The TOML encoding of the round-tripped document is stable.
	enc := func(v Config) []byte {
		var buf bytes.Buffer
		require.NoError(t, toml.NewEncoder(&buf).Encode(v))
		return buf.Bytes()
	}
	first := enc(*c)
	var again Config
	_, err = toml.Decode(string(first), &again)
	require.NoError(t, err)
	require.Equal(t, string(first), string(enc(again)))
	require.Equal(t, string(first), string(enc(back)))
}

func TestJSONOmitsZeroStructs(t *testing.T) {
	b, err := json.Marshal(Config{Version: 1})
	require.NoError(t, err)
	require.JSONEq(t, `{"version":1}`, string(b))

	b, err = json.Marshal(Config{Version: 1, Server: Server{Listen: "127.0.0.1:1"}})
	require.NoError(t, err)
	require.JSONEq(t, `{"version":1,"server":{"listen":"127.0.0.1:1"}}`, string(b))
}

func TestDurationIsZero(t *testing.T) {
	require.True(t, Duration{}.IsZero())
	c := Config{}
	c.Policy.TTFTTimeout.Duration = 1
	require.False(t, c.Policy.TTFTTimeout.IsZero())
}

func TestSchemaUnchangedByJSONTags(t *testing.T) {
	got, err := Schema()
	require.NoError(t, err)
	var gotDoc map[string]any
	require.NoError(t, json.Unmarshal(got, &gotDoc))
	props := gotDoc["$defs"].(map[string]any)["Server"].(map[string]any)["properties"].(map[string]any)
	require.Contains(t, props, "allowed_origins")
	delete(props, "allowed_origins")

	raw, err := os.ReadFile("testdata/config.schema.pre-json-tags.json")
	require.NoError(t, err)
	var want map[string]any
	require.NoError(t, json.Unmarshal(raw, &want))
	require.Equal(t, want, gotDoc)
}

func TestAllowedOriginsValidation(t *testing.T) {
	good := []string{
		`["http://localhost:1420"]`, `["tauri://localhost"]`, `["http://tauri.localhost"]`,
		`["https://app.example.com", "http://127.0.0.1:5173"]`, `["http://a:65535"]`, `["http://a:1"]`,
	}
	for _, v := range good {
		_, err := Parse([]byte("[server]\nallowed_origins = " + v + "\n"))
		require.NoError(t, err, v)
	}
	bad := []string{
		`["*"]`, `["http://a/b"]`, `["ftp://x"]`, `["http://localhost:1420/"]`, `["http://*.example.com"]`,
		`["localhost:1420"]`, `["http://"]`, `["http://a?x=1"]`, `["http://a#f"]`, `["http://u@a"]`, `[""]`,
		`["HTTP://a"]`, `["http://a:b"]`, `["http://a:0"]`, `["http://a:70000"]`, `["http://a:"]`, `["http://A.example"]`,
	}
	for _, v := range bad {
		_, err := Parse([]byte("[server]\nallowed_origins = " + v + "\n"))
		require.ErrorContains(t, err, "server.allowed_origins[0]", v)
	}
}
