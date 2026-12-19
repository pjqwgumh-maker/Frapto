// SPDX-License-Identifier: Apache-2.0

package config

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/jsonpatch"
)

const hdrSecret = "hunter2-PLAINTEXT-0123456789"

// leakyConfig holds every kind of literal that must not be shown to an assistant.
func leakyConfig() *Config {
	c := diskDoc()
	c.Providers[0].BaseURL = "https://user:" + hdrSecret + "@api.example.com/v1"
	c.Providers[0].Headers = map[string]string{
		"X-Auth-Token": hdrSecret, "X-Title": "my app", "Authorization": "Bearer " + hdrSecret,
		"X-Ref": "env:TOKEN", "X-Plain": "sk-" + strings.Repeat("a", 20),
	}
	c.Providers[0].Keys = []string{"keychain:groq", hdrSecret}
	return c
}

func TestRedactedView(t *testing.T) {
	c := leakyConfig()
	orig := string(mustJSON(t, c))
	v := RedactedView(c)
	require.Equal(t, orig, string(mustJSON(t, c)), "the input is not modified")
	out := string(mustJSON(t, v))
	require.NotContains(t, out, hdrSecret)
	require.NotContains(t, out, "sk-aaaa")
	p := v.Providers[0]
	require.Equal(t, Redacted, p.BaseURL)
	require.Equal(t, []string{"keychain:groq", Redacted}, p.Keys)
	require.Equal(t, map[string]string{
		"X-Auth-Token": Redacted, "Authorization": Redacted, "X-Plain": Redacted,
		"X-Title": "my app", "X-Ref": "env:TOKEN", // harmless values and references stay
	}, p.Headers)
	// Everything else is untouched, and it is a deep copy.
	require.Equal(t, c.Routes, v.Routes)
	require.Nil(t, RedactedView(nil))
	// Redacting twice changes nothing.
	require.Equal(t, out, string(mustJSON(t, RedactedView(v))))
	// A clean config comes back equal.
	require.Equal(t, string(mustJSON(t, diskDoc())), string(mustJSON(t, RedactedView(diskDoc()))))
	v.Providers[0].Keys[0] = "changed"
	v.Routes[0].Targets[0].Model = "changed"
	require.Equal(t, "keychain:groq", c.Providers[0].Keys[0])
	require.Equal(t, "groq/llama", c.Routes[0].Targets[0].Model)
}

func TestForAssistantRedactsEverything(t *testing.T) {
	base := diskDoc()
	base.Providers[0].Headers = map[string]string{"X-Auth-Token": hdrSecret}
	proposal := `[
		{"op":"replace","path":"/providers/0/headers/X-Auth-Token","value":"` + hdrSecret + `-new"},
		{"op":"add","path":"/providers/0/headers/X-Title","value":"my app"},
		{"op":"add","path":"/providers/0/keys/-","value":"` + hdrSecret + `"},
		{"op":"replace","path":"/providers/0/base_url","value":"https://u:` + hdrSecret + `@x.example"},
		{"op":"add","path":"/providers/-","value":{"id":"n","type":"fake","category":"chat","keys":["` + hdrSecret + `"],"headers":{"X-Password":"` + hdrSecret + `","X-Ok":"fine"}}}]`
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, proposal)})
	require.NoError(t, err)
	require.False(t, v.Valid)

	a := v.ForAssistant()
	require.Nil(t, a.Doc, "the document is for the GUI, not the assistant")
	require.NotNil(t, v.Doc, "the original verdict is untouched")
	out := shown(t, a)
	require.NotContains(t, out, hdrSecret)
	require.NotContains(t, out, "PLAINTEXT")
	require.Contains(t, out, "my app")
	require.Contains(t, out, "fine")
	require.Equal(t, v.Valid, a.Valid)
	require.Equal(t, v.Problems, a.Problems)
	require.Equal(t, v.Warnings, a.Warnings)
}

func TestForAssistantRedactsValidVerdictLiteralsFromDisk(t *testing.T) {
	// A valid verdict is exact for the GUI; the assistant's copy hides the
	// literals that already sat in the config on disk too.
	base := diskDoc()
	base.Providers[0].Headers = map[string]string{"X-Auth-Token": hdrSecret, "X-Title": "app"}
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, `[
		{"op":"replace","path":"/providers/0/headers/X-Title","value":"other"},
		{"op":"remove","path":"/providers/0/headers/X-Auth-Token"}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Contains(t, shown(t, v), hdrSecret, "the GUI-side verdict shows the real change")
	a := v.ForAssistant()
	require.NotContains(t, shown(t, a), hdrSecret)
	require.Contains(t, shown(t, a), "other")
}

func TestForAssistantChangesBeforeAfter(t *testing.T) {
	v := &Verdict{Valid: true, Doc: diskDoc(), Changes: []Change{
		{Path: "providers[id=groq].headers.X-Auth-Token", Op: "replace", Before: hdrSecret, After: hdrSecret + "2"},
		{Path: "providers[id=groq].headers.X-Title", Op: "replace", Before: "a", After: "b"},
		{Path: "providers[id=groq].headers", Op: "add", After: map[string]any{"X-Password": hdrSecret, "X-Title": "t"}},
		{Path: "providers[id=groq].keys[1]", Op: "add", After: hdrSecret},
		{Path: "providers[id=groq].keys", Op: "reorder", Before: []any{"keychain:a", hdrSecret}, After: []any{hdrSecret, "keychain:a"}},
		{Path: "providers[id=groq].base_url", Op: "replace", Before: "https://a.example", After: "https://u:" + hdrSecret + "@a.example"},
		{Path: "providers[id=n]", Op: "add", After: map[string]any{
			"id": "n", "base_url": "https://u:" + hdrSecret + "@a.example", "keys": []any{hdrSecret, "env:K"},
			"headers": map[string]any{"Authorization": "Bearer " + hdrSecret, "X-Ok": "fine"}}},
		{Path: "defaults.chat", Op: "replace", Before: "a", After: "b"},
	}}
	a := v.ForAssistant()
	out := string(mustJSON(t, a))
	require.NotContains(t, out, hdrSecret)
	require.Equal(t, hdrSecret, v.Changes[0].Before, "the original is not modified")
	require.Equal(t, []Change{
		{Path: "providers[id=groq].headers.X-Auth-Token", Op: "replace", Before: Redacted, After: Redacted},
		{Path: "providers[id=groq].headers.X-Title", Op: "replace", Before: "a", After: "b"},
		{Path: "providers[id=groq].headers", Op: "add", After: map[string]any{"X-Password": Redacted, "X-Title": "t"}},
		{Path: "providers[id=groq].keys[1]", Op: "add", After: Redacted},
		{Path: "providers[id=groq].keys", Op: "reorder", Before: []any{"keychain:a", Redacted}, After: []any{Redacted, "keychain:a"}},
		{Path: "providers[id=groq].base_url", Op: "replace", Before: "https://a.example", After: Redacted},
		{Path: "providers[id=n]", Op: "add", After: map[string]any{
			"id": "n", "base_url": Redacted, "keys": []any{Redacted, "env:K"},
			"headers": map[string]any{"Authorization": Redacted, "X-Ok": "fine"}}},
		{Path: "defaults.chat", Op: "replace", Before: "a", After: "b"},
	}, a.Changes)
}

func TestForAssistantPatchValues(t *testing.T) {
	ops := patchOf(t, `[
		{"op":"add","path":"/providers/0/headers/X-Password","value":"`+hdrSecret+`"},
		{"op":"add","path":"/providers/0/headers/X-Title","value":"t"},
		{"op":"add","path":"/providers/0/keys/-","value":"`+hdrSecret+`"},
		{"op":"add","path":"/providers/0/keys/-","value":"env:OK"},
		{"op":"replace","path":"/providers/0/base_url","value":"https://u:`+hdrSecret+`@x.example"},
		{"op":"add","path":"/providers/0/headers","value":{"Authorization":"`+hdrSecret+`","X-Title":"t"}},
		{"op":"replace","path":"/providers/0/keys","value":["`+hdrSecret+`","env:OK"]},
		{"op":"add","path":"/providers/-","value":{"id":"n","keys":["`+hdrSecret+`"],"headers":{"X-Token":"`+hdrSecret+`"}}},
		{"op":"replace","path":"","value":{"providers":[{"id":"a","keys":["`+hdrSecret+`"],"base_url":"http://u:p@h"}]}},
		{"op":"remove","path":"/providers/0/headers/X-Password"},
		{"op":"move","from":"/a","path":"/b"},
		{"op":"test","path":"/providers/0/headers/X-Password","value":"`+hdrSecret+`"}]`)
	before := string(mustJSON(t, ops))
	v := &Verdict{Patch: ops}
	a := v.ForAssistant()
	require.Equal(t, before, string(mustJSON(t, ops)), "the original patch is not modified")
	out := string(mustJSON(t, a.Patch))
	require.NotContains(t, out, hdrSecret)
	require.NotContains(t, out, "u:p@h")
	got := a.Patch
	require.Len(t, got, len(ops))
	require.JSONEq(t, `"`+Redacted+`"`, string(got[0].Value))
	require.JSONEq(t, `"t"`, string(got[1].Value))
	require.JSONEq(t, `"`+Redacted+`"`, string(got[2].Value))
	require.JSONEq(t, `"env:OK"`, string(got[3].Value))
	require.JSONEq(t, `"`+Redacted+`"`, string(got[4].Value))
	require.JSONEq(t, `{"Authorization":"`+Redacted+`","X-Title":"t"}`, string(got[5].Value))
	require.JSONEq(t, `["`+Redacted+`","env:OK"]`, string(got[6].Value))
	require.JSONEq(t, `{"id":"n","keys":["`+Redacted+`"],"headers":{"X-Token":"`+Redacted+`"}}`, string(got[7].Value))
	require.JSONEq(t, `{"providers":[{"id":"a","keys":["`+Redacted+`"],"base_url":"`+Redacted+`"}]}`, string(got[8].Value))
	require.Empty(t, got[9].Value)
	require.Equal(t, "/a", got[10].From)
	require.JSONEq(t, `"`+Redacted+`"`, string(got[11].Value))
	// Redacted patches still parse as patches.
	enc, err := json.Marshal(a.Patch)
	require.NoError(t, err)
	_, err = jsonpatch.Parse(enc)
	require.NoError(t, err)
}

func TestForAssistantNilAndEmpty(t *testing.T) {
	var v *Verdict
	require.Nil(t, v.ForAssistant())
	a := (&Verdict{}).ForAssistant()
	require.NotNil(t, a)
	require.NotNil(t, a.Problems)
	require.NotNil(t, a.Patch)
	require.NotNil(t, a.Changes)
}
