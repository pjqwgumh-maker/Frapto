// SPDX-License-Identifier: Apache-2.0

package config

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const (
	querySecret = "QSECRET-0123456789abcdef"
	typedSecret = "sk-live-TYPEDINBYCLIENT0123456789"
)

func evalPatchOn(t *testing.T, base *Config, patch string) *Verdict {
	t.Helper()
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, patch)})
	require.NoError(t, err)
	return v
}

// ---- base_url with a credential query -------------------------------------

func TestBaseURLCredentialQueryIsAProblemWhenNewOrChanged(t *testing.T) {
	base := diskDoc()
	v := evalPatchOn(t, base, `[{"op":"replace","path":"/providers/0/base_url","value":"https://api.example.com/v1?api_key=`+querySecret+`"}]`)
	require.False(t, v.Valid)
	require.Contains(t, problemPaths(v.Problems), "providers[0].base_url")
	require.NotContains(t, shown(t, v.ForAssistant()), querySecret)
	require.NotContains(t, shown(t, v), querySecret, "an invalid verdict is redacted for the GUI too")

	// Harmless query parameters are fine.
	v = evalPatchOn(t, base, `[{"op":"replace","path":"/providers/0/base_url","value":"https://api.example.com/v1?api-version=2024-02-01"}]`)
	require.True(t, v.Valid, "%v", v.Problems)

	// Already on disk: a warning, not a problem, until it changes.
	base.Providers[0].BaseURL = "https://api.example.com/v1?api_key=" + querySecret
	v = evalPatchOn(t, base, `[{"op":"add","path":"/aliases","value":{"x":"fast"}}]`)
	require.True(t, v.Valid, "%v", v.Problems)
	require.NotEmpty(t, v.Warnings)
	v = evalPatchOn(t, base, `[{"op":"replace","path":"/providers/0/base_url","value":"https://api.example.com/v1?api_key=`+querySecret+`2"}]`)
	require.False(t, v.Valid)
}

func TestRedactionCoversCredentialQueryInBaseURL(t *testing.T) {
	c := diskDoc()
	c.Providers[0].BaseURL = "https://api.example.com/v1?api_key=" + querySecret
	require.Equal(t, Redacted, RedactedView(c).Providers[0].BaseURL)
	c.Providers[0].BaseURL = "https://api.example.com/v1?api-version=1"
	require.Equal(t, "https://api.example.com/v1?api-version=1", RedactedView(c).Providers[0].BaseURL)

	// A valid verdict that changes the base_url away from / around the query.
	base := diskDoc()
	base.Providers[0].BaseURL = "https://api.example.com/v1?token=" + querySecret
	v := evalPatchOn(t, base, `[{"op":"replace","path":"/providers/0/base_url","value":"https://api.example.com/v2"}]`)
	require.True(t, v.Valid, "%v", v.Problems)
	a := shown(t, v.ForAssistant())
	require.NotContains(t, a, querySecret)
	require.Contains(t, a, Redacted)
	// The patch value that is a plain URL stays readable for the assistant.
	require.Contains(t, a, "https://api.example.com/v2")
}

// ---- plaintext keys already on disk ----------------------------------------

func TestRedactKeysAndForGUI(t *testing.T) {
	base := diskDoc()
	base.Providers[0].Keys = []string{"keychain:groq", typedSecret}
	base.Providers[0].Headers = map[string]string{"X-Auth-Token": "tok-literal-0123456789abcdef"}
	orig := string(mustJSON(t, base))

	red := RedactKeys(base)
	require.Equal(t, orig, string(mustJSON(t, base)), "the input is not modified")
	require.Equal(t, []string{"keychain:groq", Redacted}, red.Providers[0].Keys)
	require.Equal(t, "tok-literal-0123456789abcdef", red.Providers[0].Headers["X-Auth-Token"], "only keys: a header literal is the GUI's to round-trip")
	require.Nil(t, RedactKeys(nil))

	// A change that replaces the plaintext key: the GUI sees no value.
	v := evalPatchOn(t, base, `[{"op":"replace","path":"/providers/0/keys/1","value":"keychain:other"}]`)
	require.True(t, v.Valid, "%v", v.Problems)
	require.Contains(t, shown(t, v), typedSecret, "the raw verdict does have it in changes.before")
	g := v.ForGUI()
	require.NotContains(t, shown(t, g), typedSecret)
	require.Contains(t, shown(t, g), Redacted)
	require.Contains(t, shown(t, v), typedSecret, "ForGUI copies")
	require.Equal(t, []string{"keychain:groq", "keychain:other"}, g.Doc.Providers[0].Keys, "references are exact")
}

// ---- secret-shaped names ---------------------------------------------------

func TestSecretShapedNamesAreProblemsWhenNew(t *testing.T) {
	long := strings.Repeat("aB3dE5gH", 5) // 40 chars, mixed classes
	for name, c := range map[string]struct{ patch, path string }{
		"header name":      {`[{"op":"add","path":"/providers/0/headers/` + typedSecret + `","value":"x"}]`, "providers[0].headers"},
		"bad header name":  {`[{"op":"add","path":"/providers/0/headers/has space","value":"x"}]`, "providers[0].headers"},
		"provider id":      {`[{"op":"add","path":"/providers/-","value":{"id":"` + typedSecret + `","type":"fake"}}]`, "providers[2].id"},
		"route name":       {`[{"op":"add","path":"/routes/-","value":{"name":"` + typedSecret + `","targets":[{"model":"groq/llama"}]}}]`, "routes[1].name"},
		"alias name":       {`[{"op":"add","path":"/aliases","value":{"` + typedSecret + `":"fast"}}]`, "aliases"},
		"alias value":      {`[{"op":"add","path":"/aliases","value":{"x":"` + typedSecret + `"}}]`, "aliases.x"},
		"long token alias": {`[{"op":"add","path":"/aliases","value":{"x":"` + long + `"}}]`, "aliases.x"},
		"model":            {`[{"op":"replace","path":"/routes/0/targets/0/model","value":"groq/` + typedSecret + `"}]`, "routes[0].targets[0].model"},
	} {
		t.Run(name, func(t *testing.T) {
			v := evalPatchOn(t, diskDoc(), c.patch)
			require.False(t, v.Valid, "%v", v.Problems)
			require.Contains(t, problemPaths(v.Problems), c.path)
			for _, out := range []string{shown(t, v), shown(t, v.ForAssistant()), shown(t, v.ForGUI())} {
				require.NotContains(t, out, typedSecret)
				require.NotContains(t, out, long)
			}
		})
	}
	// Names that were already on disk are not blamed.
	base := diskDoc()
	base.Aliases = map[string]string{"x": typedSecret}
	base.Providers[0].Headers = map[string]string{typedSecret: "v"}
	v := evalPatchOn(t, base, `[{"op":"add","path":"/aliases/y","value":"fast"}]`)
	require.True(t, v.Valid, "%v", v.Problems)
	// Ordinary names pass: a long model string with dots and a date is not a token.
	v = evalPatchOn(t, diskDoc(), `[{"op":"add","path":"/providers/0/headers/X-Title","value":"app"},{"op":"add","path":"/aliases","value":{"gpt":"groq/llama-3.3-70b-versatile-2024-08-06"}}]`)
	require.True(t, v.Valid, "%v", v.Problems)
}

// Validate quotes some values (%q); nothing secret-shaped survives in what an
// assistant, or any caller, is shown.
func TestProblemsAndAssistantOutputAreScrubbed(t *testing.T) {
	v, err := Evaluate(diskDoc(), Proposal{Config: []byte(`{"version":1,"providers":[{"id":"p","type":"` + typedSecret + `","keys":["env:K"]}]}`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.NotContains(t, shown(t, v), typedSecret, "problems are scrubbed at the source")
	require.NotContains(t, shown(t, v.ForAssistant()), typedSecret)

	// Bearer values anywhere in the assistant's changes.
	base := diskDoc()
	base.Aliases = map[string]string{"y": "Bearer abcdefghijklmnop0123"}
	v = evalPatchOn(t, base, `[{"op":"replace","path":"/aliases/y","value":"fast"}]`)
	a := shown(t, v.ForAssistant())
	require.NotContains(t, a, "abcdefghijklmnop0123")
	require.Contains(t, shown(t, v), "abcdefghijklmnop0123", "the GUI view of a valid verdict is exact")
}
