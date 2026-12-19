// SPDX-License-Identifier: Apache-2.0

package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/jsonpatch"
)

// diskDoc is a config as Manager.Read returns it: no defaults filled in.
func diskDoc() *Config {
	return &Config{
		Version: 1,
		Providers: []Provider{
			{ID: "groq", Type: "openai-compat", BaseURL: "https://api.groq.com/openai", Keys: []string{"keychain:groq"}},
			{ID: "fake1", Type: "fake", Category: "chat", Keys: []string{"env:FAKE"}},
		},
		Routes: []Route{{Name: "fast", Category: "chat", Strategy: "priority",
			Targets: []Target{{Model: "groq/llama"}, {Model: "fake1/m"}}}},
		Defaults: Defaults{Chat: "fast"},
	}
}

func patchOf(t *testing.T, s string) []jsonpatch.Op {
	t.Helper()
	ops, err := jsonpatch.Parse([]byte(s))
	require.NoError(t, err)
	return ops
}

func problemPaths(ps []Problem) []string {
	out := make([]string, len(ps))
	for i, p := range ps {
		out[i] = p.Path
	}
	return out
}

// shown renders everything an AI assistant or a GUI would be given.
func shown(t *testing.T, v *Verdict) string {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return string(b) + fmt.Sprintf("|%+v|%#v", v, v)
}

func TestEvaluateConfigProposal(t *testing.T) {
	base := diskDoc()
	prop := *diskDoc()
	prop.Providers = append(prop.Providers, Provider{ID: "new", Type: "openai-compat", BaseURL: "https://x.example/v1", Keys: []string{"keychain:new"}})
	raw, err := json.Marshal(prop)
	require.NoError(t, err)

	v, err := Evaluate(base, Proposal{Config: raw})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Empty(t, v.Problems)
	require.NotNil(t, v.Doc)
	require.Len(t, v.Doc.Providers, 3)
	require.Equal(t, []Change{{Path: "providers[id=new]", Op: "add", After: map[string]any{
		"id": "new", "type": "openai-compat", "base_url": "https://x.example/v1", "keys": []any{"keychain:new"}}}}, v.Changes)
	require.Len(t, v.Patch, 1)
	require.Equal(t, "add", v.Patch[0].Op)
	require.Equal(t, "/providers/2", v.Patch[0].Path)
}

func TestEvaluatePatchAddProvider(t *testing.T) {
	base := diskDoc()
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"add","path":"/providers/-","value":
		{"id":"openrouter","type":"openai-compat","base_url":"https://openrouter.ai/api","keys":["keychain:or"]}}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Len(t, v.Doc.Providers, 3)
	require.Equal(t, "openrouter", v.Doc.Providers[2].ID)
	require.Len(t, v.Changes, 1)
	require.Equal(t, "providers[id=openrouter]", v.Changes[0].Path)
	require.Equal(t, "add", v.Changes[0].Op)
	require.Len(t, base.Providers, 2, "the base is not modified")
}

func TestEvaluatePatchReplaceRouteTargets(t *testing.T) {
	v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[
		{"op":"replace","path":"/routes/0/targets","value":[{"model":"fake1/m"},{"model":"groq/llama","max_daily_usd":2}]}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Equal(t, []Target{{Model: "fake1/m"}, {Model: "groq/llama", MaxDailyUSD: 2}}, v.Doc.Routes[0].Targets)
	require.NotEmpty(t, v.Changes)
	for _, c := range v.Changes {
		require.True(t, strings.HasPrefix(c.Path, "routes[name=fast].targets"), c.Path)
	}
	require.NotEmpty(t, v.Patch)
	// The returned patch really turns the base into the result.
	baseJSON, _ := json.Marshal(diskDoc())
	out, err := jsonpatch.Apply(baseJSON, v.Patch)
	require.NoError(t, err)
	want, _ := json.Marshal(v.Doc)
	require.JSONEq(t, string(want), string(out))
}

func TestEvaluatePatchUnknownFieldRejected(t *testing.T) {
	v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[{"op":"add","path":"/providers/0/api_key","value":"x"}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Len(t, v.Problems, 1)
	require.Contains(t, v.Problems[0].Message, "unknown field")
	require.Contains(t, v.Problems[0].Message, "api_key")
	require.Nil(t, v.Doc)
	require.Empty(t, v.Changes)

	// The same through a whole-config proposal, at any depth.
	for _, raw := range []string{
		`{"version":1,"mystery":1}`,
		`{"version":1,"server":{"nope":true}}`,
		`{"version":1,"routes":[{"name":"r","targets":[{"model":"a/b","wat":1}]}]}`,
	} {
		v, err := Evaluate(diskDoc(), Proposal{Config: json.RawMessage(raw)})
		require.NoError(t, err)
		require.False(t, v.Valid, raw)
		require.Contains(t, v.Problems[0].Message, "unknown field", raw)
	}
}

func TestEvaluatePlaintextKeyRejectedWithoutEcho(t *testing.T) {
	const secret = "sk-PLAINTEXT-0123456789abcdef"
	proposals := map[string]Proposal{
		"patch keys/-": {Patch: patchOf(t, `[{"op":"add","path":"/providers/0/keys/-","value":"`+secret+`"}]`)},
		"patch keys/0": {Patch: patchOf(t, `[{"op":"replace","path":"/providers/0/keys/0","value":"`+secret+`"}]`)},
		"patch new provider": {Patch: patchOf(t, `[{"op":"add","path":"/providers/-","value":
			{"id":"n","type":"openai-compat","base_url":"https://x.example","keys":["`+secret+`"]}}]`)},
		"patch credential header":        {Patch: patchOf(t, `[{"op":"add","path":"/providers/0/headers","value":{"Authorization":"Bearer `+secret+`"}}]`)},
		"patch x-api-key header":         {Patch: patchOf(t, `[{"op":"add","path":"/providers/0/headers","value":{"x-api-key":"`+secret+`"}}]`)},
		"patch secretish header":         {Patch: patchOf(t, `[{"op":"add","path":"/providers/0/headers","value":{"X-Auth-Token":"`+secret+`"}}, {"op":"replace","path":"/version","value":9}]`)},
		"config":                         {Config: json.RawMessage(`{"version":1,"providers":[{"id":"n","type":"openai-compat","base_url":"https://x","keys":["` + secret + `"]}]}`)},
		"config with other problems too": {Config: json.RawMessage(`{"version":3,"providers":[{"id":"n n","type":"nope","keys":["` + secret + `"],"headers":{"Authorization":"` + secret + `"}}]}`)},
	}
	for name, p := range proposals {
		t.Run(name, func(t *testing.T) {
			v, err := Evaluate(diskDoc(), p)
			require.NoError(t, err)
			require.False(t, v.Valid)
			require.NotEmpty(t, v.Problems)
			out := shown(t, v)
			require.NotContains(t, out, secret)
			require.NotContains(t, out, "PLAINTEXT")
			require.NotContains(t, strings.ToLower(out), "sk-")
		})
	}

	// The key problem is located so the assistant can fix it.
	v, err := Evaluate(diskDoc(), proposals["patch keys/-"])
	require.NoError(t, err)
	require.Equal(t, []string{"providers[0].keys[1]"}, problemPaths(v.Problems))
	// The rest of the verdict still shows what changed, with the literal replaced.
	require.Len(t, v.Changes, 1)
	require.Equal(t, "providers[id=groq].keys[1]", v.Changes[0].Path)
	require.Equal(t, Redacted, v.Changes[0].After)
	require.Contains(t, v.Doc.Providers[0].Keys, Redacted)
}

func TestEvaluateMalformedInputNeverEchoes(t *testing.T) {
	const secret = "sk-PLAINTEXT-0123456789abcdef"
	for _, raw := range []string{
		`{"version":1,"providers":[{"id":"n","type":"openai-compat","base_url":"https://x","keys":"` + secret + `"}]}`, // string for array
		`{"version":1,"policy":{"ttft_timeout":"` + secret + `"}}`,                                                     // bad duration
		`{"version":1,"policy":{"breaker_failures":"` + secret + `"}}`,                                                 // string for int
		`{"version":1,"policy":{"daily_budget_usd":1e999}}`,                                                            // out of range number
		`{"version":"` + secret + `"}`,
		`{"version":1,"providers":[{"id":5,"keys":["` + secret + `"]}]}`,
		`{"version":1,"providers":[{"keys":["` + secret + `"]}] ` + secret + `}`, // not JSON
		`{"version":1,"` + secret + `":1}`,                                       // unknown name
		`["` + secret + `"]`,
		`"` + secret + `"`,
		`{"version":1}{"x":"` + secret + `"}`,
	} {
		v, err := Evaluate(diskDoc(), Proposal{Config: json.RawMessage(raw)})
		require.NoError(t, err, raw)
		require.False(t, v.Valid, raw)
		require.NotEmpty(t, v.Problems, raw)
		out := shown(t, v)
		require.NotContains(t, out, secret, raw)
		require.NotContains(t, out, "PLAINTEXT", raw)
	}
}

func TestEvaluateBothConfigAndPatchIsError(t *testing.T) {
	_, err := Evaluate(diskDoc(), Proposal{Config: json.RawMessage(`{"version":1}`), Patch: patchOf(t, `[]`)})
	require.ErrorIs(t, err, ErrBadProposal)
	_, err = Evaluate(diskDoc(), Proposal{})
	require.ErrorIs(t, err, ErrBadProposal)
	_, err = Evaluate(diskDoc(), Proposal{Config: json.RawMessage(`null`)})
	require.ErrorIs(t, err, ErrBadProposal)
	_, err = Evaluate(nil, Proposal{Patch: patchOf(t, `[]`)})
	require.Error(t, err)
	// An empty patch is a patch (a no-op), not a missing proposal.
	v, err := Evaluate(diskDoc(), Proposal{Patch: []jsonpatch.Op{}})
	require.NoError(t, err)
	require.True(t, v.Valid)
}

func TestEvaluatePatchOnBaseNotDefaults(t *testing.T) {
	base := diskDoc()
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"replace","path":"/defaults/chat","value":"fast"}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	// Defaults are applied to a copy for validation only.
	require.Empty(t, v.Doc.Server.Listen)
	require.Zero(t, v.Doc.Policy.TTFTTimeout.Duration)
	require.Zero(t, v.Doc.Policy.BreakerFailures)
	require.Empty(t, v.Doc.Policy.OnContentFilter)
	require.Empty(t, v.Doc.Providers[0].Category)
	require.Empty(t, v.Changes, "no change means no diff, and no defaults leak into one")
	require.Empty(t, v.Patch)

	// A change deep in a section that does not exist yet adds only what was proposed.
	v, err = Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"add","path":"/policy","value":{"breaker_failures":7}}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Equal(t, []Change{{Path: "policy.breaker_failures", Op: "add", After: float64(7)}}, v.Changes)
}

func TestEvaluateDoesNotMutateBase(t *testing.T) {
	base := diskDoc()
	before, _ := json.Marshal(base)
	_, err := Evaluate(base, Proposal{Patch: patchOf(t, `[
		{"op":"add","path":"/providers/0/keys/-","value":"env:EXTRA"},
		{"op":"replace","path":"/routes/0/targets/0/model","value":"fake1/z"}]`)})
	require.NoError(t, err)
	after, _ := json.Marshal(base)
	require.Equal(t, string(before), string(after))
}

func TestEvaluatePatchFailureIsProblemNotError(t *testing.T) {
	const secret = "sk-PLAINTEXT-0123456789abcdef"
	v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[
		{"op":"add","path":"/providers/0/keys/-","value":"env:OK"},
		{"op":"replace","path":"/providers/7/id","value":"`+secret+`"}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Len(t, v.Problems, 1)
	require.Equal(t, "patch[1]", v.Problems[0].Path)
	require.Contains(t, v.Problems[0].Message, "replace")
	require.Nil(t, v.Doc)
	require.Empty(t, v.Changes)
	require.Empty(t, v.Patch)
	require.NotContains(t, shown(t, v), secret)

	// Limits are problems too.
	many := make([]jsonpatch.Op, jsonpatch.MaxOps+1)
	for i := range many {
		many[i] = jsonpatch.Op{Op: "test", Path: "/version", Value: json.RawMessage(`1`)}
	}
	v, err = Evaluate(diskDoc(), Proposal{Patch: many})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.NotEmpty(t, v.Problems)

	// A failing test op is a problem the assistant can read.
	v, err = Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[{"op":"test","path":"/version","value":2}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Contains(t, v.Problems[0].Message, "test failed")
}

func TestEvaluateRejectsNonObjectResult(t *testing.T) {
	for _, p := range []Proposal{
		{Patch: patchOf(t, `[{"op":"replace","path":"","value":null}]`)},
		{Patch: patchOf(t, `[{"op":"replace","path":"","value":[1]}]`)},
		{Config: json.RawMessage(`[1]`)},
		{Config: json.RawMessage(`"x"`)},
	} {
		v, err := Evaluate(diskDoc(), p)
		require.NoError(t, err)
		require.False(t, v.Valid)
		require.Nil(t, v.Doc)
	}
}

func TestEvaluateConfigSizeLimit(t *testing.T) {
	big := `{"version":1,"aliases":{"a":"` + strings.Repeat("x", jsonpatch.MaxDocBytes) + `"}}`
	v, err := Evaluate(diskDoc(), Proposal{Config: json.RawMessage(big)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Contains(t, v.Problems[0].Message, "too large")
}

func TestEvaluateInvalidStillReturnsDiff(t *testing.T) {
	v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[
		{"op":"replace","path":"/routes/0/targets/0/model","value":"ghost/model"},
		{"op":"replace","path":"/defaults/chat","value":"nowhere"}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Len(t, v.Problems, 2)
	require.Equal(t, "routes[0].targets[0].model", v.Problems[0].Path)
	require.Equal(t, "defaults.chat", v.Problems[1].Path)
	require.NotNil(t, v.Doc)
	require.Equal(t, "ghost/model", v.Doc.Routes[0].Targets[0].Model)
	require.Equal(t, []Change{
		{Path: "defaults.chat", Op: "replace", Before: "fast", After: "nowhere"},
		{Path: "routes[name=fast].targets[0].model", Op: "replace", Before: "groq/llama", After: "ghost/model"},
	}, v.Changes)
	require.Len(t, v.Patch, 2)
}

func TestEvaluateEnforcesStrictNames(t *testing.T) {
	v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[
		{"op":"add","path":"/providers/-","value":{"id":"bad id","type":"fake","category":"chat"}},
		{"op":"add","path":"/routes/-","value":{"name":"a:b","category":"chat","targets":[{"model":"fake1/m"}]}}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.ElementsMatch(t, []string{"providers[2].id", "routes[1].name"}, problemPaths(v.Problems))
	// Hand-written configs keep loading: only the API is strict.
	_, err = Parse([]byte("version = 1\n[[providers]]\nid = \"bad id\"\ntype = \"fake\"\n"))
	require.NoError(t, err)
}

func TestEvaluateWarningsAreSeparateFromProblems(t *testing.T) {
	v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[{"op":"replace","path":"/routes/0/targets/0","value":{"model":"groq/llama","max_daily_usd":5}}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid)
	require.Empty(t, v.Problems)
	require.Equal(t, []Problem{{Path: "routes[0].targets[0].max_daily_usd", Message: ChatDailyCapWarning, Severity: SeverityWarning}}, v.Warnings)
}

func TestEvaluateUnchangedCredentialsAreNotRedacted(t *testing.T) {
	base := diskDoc()
	base.Providers[0].Headers = map[string]string{"anthropic-version": "2023-06-01", "X-Auth-Token": "literal-from-disk"}
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"replace","path":"/defaults/chat","value":"missing"}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Equal(t, base.Providers[0].Headers, v.Doc.Providers[0].Headers, "values that were already on disk are not scrubbed")
	require.Len(t, v.Changes, 1)
	require.Equal(t, "defaults.chat", v.Changes[0].Path)
}

func TestEvaluateValidResultIsExact(t *testing.T) {
	// A valid verdict is the real result: applying its patch gives its document.
	v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, `[{"op":"add","path":"/providers/0/headers","value":{"X-Title":"my app"}}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Equal(t, map[string]string{"X-Title": "my app"}, v.Doc.Providers[0].Headers)
	require.Empty(t, v.Warnings)
	require.Equal(t, []Change{{Path: "providers[id=groq].headers.X-Title", Op: "add", After: "my app"}}, v.Changes)
}

func TestSplitErrorsPaths(t *testing.T) {
	require.Nil(t, SplitErrors(nil))
	err := fmt.Errorf("%w", joinErrs(
		"providers[0].keys[1]: must be keychain:, env: or file: reference",
		"providers[2].base_url is required for openai-compat",
		`providers[1].type "x": not supported yet`,
		`routes[0]: duplicate route name "a"`,
		`defaults.chat: unknown route "z"`,
		"policy.ttft_timeout: must be positive",
		"server.allowed_origins[0]: must be scheme://host[:port]",
		"unsupported config version 3",
		`unknown config key server.x`,
		"routes[1].targets[0]: exactly one of model or provider must be set",
		"providers[0].headers.Authorization: must be a keychain:, env: or file: reference",
	))
	got := SplitErrors(err)
	require.Equal(t, []Problem{
		{Path: "providers[0].keys[1]", Message: "must be keychain:, env: or file: reference"},
		{Path: "providers[2].base_url", Message: "is required for openai-compat"},
		{Path: "providers[1].type", Message: `"x": not supported yet`},
		{Path: "routes[0]", Message: `duplicate route name "a"`},
		{Path: "defaults.chat", Message: `unknown route "z"`},
		{Path: "policy.ttft_timeout", Message: "must be positive"},
		{Path: "server.allowed_origins[0]", Message: "must be scheme://host[:port]"},
		{Message: "unsupported config version 3"},
		{Message: "unknown config key server.x"},
		{Path: "routes[1].targets[0]", Message: "exactly one of model or provider must be set"},
		{Path: "providers[0].headers.Authorization", Message: "must be a keychain:, env: or file: reference"},
	}, got)

	// A single, plain error works too, and so does a real Validate result.
	require.Equal(t, []Problem{{Message: "boom"}}, SplitErrors(fmt.Errorf("boom")))
	c := diskDoc()
	c.Providers[0].Keys = []string{"plain"}
	c.ApplyDefaults()
	require.Equal(t, []Problem{{Path: "providers[0].keys[0]", Message: "must be keychain:, env: or file: reference"}}, SplitErrors(c.Validate()))
}

func joinErrs(msgs ...string) error {
	errs := make([]error, len(msgs))
	for i, m := range msgs {
		errs[i] = fmt.Errorf("%s", m)
	}
	return errors.Join(errs...)
}

// absentBase has no optional sections at all: no keys, headers, aliases,
// defaults, server or policy.
func absentBase() *Config {
	return &Config{Version: 1,
		Providers: []Provider{{ID: "p", Type: "fake", Category: "chat"}},
		Routes:    []Route{{Name: "r", Category: "chat", Targets: []Target{{Model: "p/m"}}}}}
}

func TestEvaluatePatchIntoAbsentSections(t *testing.T) {
	cases := []struct {
		name, patch string
		want        []Change
		check       func(t *testing.T, c *Config)
	}{
		{"policy section", `[{"op":"add","path":"/policy/breaker_failures","value":7}]`,
			[]Change{{Path: "policy.breaker_failures", Op: "add", After: float64(7)}},
			func(t *testing.T, c *Config) { require.Equal(t, 7, c.Policy.BreakerFailures) }},
		{"aliases map", `[{"op":"add","path":"/aliases/x","value":"r"}]`,
			[]Change{{Path: "aliases.x", Op: "add", After: "r"}},
			func(t *testing.T, c *Config) { require.Equal(t, map[string]string{"x": "r"}, c.Aliases) }},
		{"defaults section", `[{"op":"add","path":"/defaults/chat","value":"r"}]`,
			[]Change{{Path: "defaults.chat", Op: "add", After: "r"}},
			func(t *testing.T, c *Config) { require.Equal(t, "r", c.Defaults.Chat) }},
		{"server list", `[{"op":"add","path":"/server/allowed_origins","value":["http://localhost:1420"]}]`,
			[]Change{{Path: "server.allowed_origins", Op: "add", After: []any{"http://localhost:1420"}}},
			func(t *testing.T, c *Config) {
				require.Equal(t, []string{"http://localhost:1420"}, c.Server.AllowedOrigins)
			}},
		{"server list append", `[{"op":"add","path":"/server/allowed_origins/-","value":"http://localhost:1420"}]`,
			[]Change{{Path: "server.allowed_origins", Op: "add", After: []any{"http://localhost:1420"}}},
			func(t *testing.T, c *Config) {
				require.Equal(t, []string{"http://localhost:1420"}, c.Server.AllowedOrigins)
			}},
		{"keys of a provider without keys", `[{"op":"add","path":"/providers/0/keys/-","value":"env:K"}]`,
			[]Change{{Path: "providers[id=p].keys", Op: "add", After: []any{"env:K"}}},
			func(t *testing.T, c *Config) { require.Equal(t, []string{"env:K"}, c.Providers[0].Keys) }},
		{"headers of a provider without headers", `[{"op":"add","path":"/providers/0/headers/X-Title","value":"app"}]`,
			[]Change{{Path: "providers[id=p].headers.X-Title", Op: "add", After: "app"}},
			func(t *testing.T, c *Config) {
				require.Equal(t, map[string]string{"X-Title": "app"}, c.Providers[0].Headers)
			}},
		{"fake script", `[{"op":"add","path":"/providers/0/fake","value":{"script":["ok"]}}]`,
			[]Change{{Path: "providers[id=p].fake", Op: "add", After: map[string]any{"script": []any{"ok"}}}},
			func(t *testing.T, c *Config) { require.Equal(t, []string{"ok"}, c.Providers[0].Fake.Script) }},
		{"policy duration", `[{"op":"add","path":"/policy/ttft_timeout","value":"45s"}]`,
			[]Change{{Path: "policy.ttft_timeout", Op: "add", After: "45s"}},
			func(t *testing.T, c *Config) { require.Equal(t, 45e9, float64(c.Policy.TTFTTimeout.Duration)) }},
		{"target of a route", `[{"op":"add","path":"/routes/0/targets/-","value":{"model":"p/z"}}]`,
			[]Change{{Path: "routes[name=r].targets[1]", Op: "add", After: map[string]any{"model": "p/z"}}},
			func(t *testing.T, c *Config) { require.Len(t, c.Routes[0].Targets, 2) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base := absentBase()
			baseJSON, _ := json.Marshal(base)
			v, err := Evaluate(base, Proposal{Patch: patchOf(t, tc.patch)})
			require.NoError(t, err)
			require.True(t, v.Valid, "%+v", v.Problems)
			require.Equal(t, tc.want, v.Changes)
			tc.check(t, v.Doc)
			// No spurious empty sections or collections leak into the document.
			docJSON, _ := json.Marshal(v.Doc)
			require.NotContains(t, string(docJSON), "{}")
			require.NotContains(t, string(docJSON), "[]")
			// The verdict's patch is against the real (unmaterialized) base.
			out, err := jsonpatch.Apply(baseJSON, v.Patch)
			require.NoError(t, err)
			require.JSONEq(t, string(docJSON), string(out))
			require.NotContains(t, string(mustJSON(t, v.Patch)), `"value":{}`)
		})
	}

	// The first provider of an empty config.
	v, err := Evaluate(&Config{}, Proposal{Patch: patchOf(t, `[
		{"op":"add","path":"/providers/-","value":{"id":"f","type":"fake","category":"chat"}},
		{"op":"add","path":"/routes/-","value":{"name":"r","category":"chat","targets":[{"model":"f/m"}]}},
		{"op":"add","path":"/defaults/chat","value":"r"}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Len(t, v.Doc.Providers, 1)
	require.Len(t, v.Doc.Routes, 1)
	require.Equal(t, "r", v.Doc.Defaults.Chat)

	// Mistakes inside an absent section are still caught.
	v, err = Evaluate(absentBase(), Proposal{Patch: patchOf(t, `[{"op":"add","path":"/policy/nope","value":1}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Contains(t, v.Problems[0].Message, "unknown field")
	// Removing something that is absent is still an error.
	v, err = Evaluate(absentBase(), Proposal{Patch: patchOf(t, `[{"op":"remove","path":"/aliases/x"}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	// A whole-config proposal with explicit empty collections is canonical too.
	v, err = Evaluate(absentBase(), Proposal{Config: json.RawMessage(`{"version":1,"aliases":{},"server":{"allowed_hosts":[]},
		"providers":[{"id":"p","type":"fake","category":"chat","keys":[],"headers":{}}],
		"routes":[{"name":"r","category":"chat","targets":[{"model":"p/m"}]}]}`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Empty(t, v.Changes)
	require.Nil(t, v.Doc.Aliases)
	require.Nil(t, v.Doc.Providers[0].Keys)
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return b
}

func TestEvaluateLegacyNamesAreWarnings(t *testing.T) {
	base := diskDoc()
	base.Providers[0].ID = "my prov"
	base.Routes[0].Name = "fast route"
	base.Routes[0].Targets = []Target{{Model: "my prov/llama"}}
	base.Providers[1].ID = "fake1"
	base.Defaults.Chat = "fast route"
	// Unrelated edits are not blocked by names the API would not accept today.
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"add","path":"/aliases/x","value":"fast route"}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Equal(t, []Problem{
		{Path: "providers[0].id", Message: legacyNameWarning, Severity: SeverityWarning},
		{Path: "routes[0].name", Message: legacyNameWarning, Severity: SeverityWarning},
	}, v.Warnings)
	require.NotContains(t, string(mustJSON(t, v.Warnings)), "my prov")

	// The very same edit to an unrelated section with only /defaults.
	v, err = Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"remove","path":"/defaults"}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)

	// New or renamed names are held to the rule.
	v, err = Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"add","path":"/providers/-","value":{"id":"new one","type":"fake","category":"chat"}}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Equal(t, []string{"providers[2].id"}, problemPaths(v.Problems))
	v, err = Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"replace","path":"/routes/0/name","value":"other route"},{"op":"replace","path":"/defaults/chat","value":"other route"}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Equal(t, []string{"routes[0].name"}, problemPaths(v.Problems))
	// The exported check itself stays strict for the CRUD handlers.
	require.Error(t, ValidateStrict(base))
}

func TestEvaluateNewCredentialLikeHeaderIsAProblem(t *testing.T) {
	const secret = "sk-PLAINTEXT-0123456789abcdef"
	base := diskDoc()
	base.Providers[0].Headers = map[string]string{"X-Auth-Token": "on-disk-literal", "X-Title": "app"}

	cases := map[string]string{
		"new by name":       `[{"op":"add","path":"/providers/0/headers/X-Session-Cookie","value":"` + secret + `"}]`,
		"new by value":      `[{"op":"add","path":"/providers/0/headers/X-Title2","value":"Bearer ` + secret + `"}]`,
		"new by value sk":   `[{"op":"add","path":"/providers/0/headers/X-Other","value":"` + secret + `"}]`,
		"changed":           `[{"op":"replace","path":"/providers/0/headers/X-Auth-Token","value":"` + secret + `"}]`,
		"on a new provider": `[{"op":"add","path":"/providers/-","value":{"id":"n","type":"fake","category":"chat","headers":{"X-Password":"` + secret + `"}}}]`,
	}
	for name, patch := range cases {
		t.Run(name, func(t *testing.T) {
			v, err := Evaluate(base, Proposal{Patch: patchOf(t, patch)})
			require.NoError(t, err)
			require.False(t, v.Valid)
			require.Len(t, v.Problems, 1, "%+v", v.Problems)
			require.Contains(t, v.Problems[0].Path, ".headers.")
			require.Contains(t, v.Problems[0].Message, "keychain:")
			out := shown(t, v)
			require.NotContains(t, out, secret)
			require.NotContains(t, out, "PLAINTEXT")
			// The same path is not also listed as a warning.
			for _, w := range v.Warnings {
				require.NotEqual(t, v.Problems[0].Path, w.Path)
			}
		})
	}

	// What is on disk stays a warning, and an unchanged proposal is valid.
	v, err := Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"add","path":"/aliases/x","value":"fast"}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Equal(t, []string{"providers[0].headers.X-Auth-Token"}, problemPaths(v.Warnings))
	// A harmless new header is fine, and stays readable in a rejected proposal.
	v, err = Evaluate(base, Proposal{Patch: patchOf(t, `[{"op":"add","path":"/providers/0/headers/X-App","value":"hello"},{"op":"replace","path":"/version","value":9}]`)})
	require.NoError(t, err)
	require.False(t, v.Valid)
	require.Equal(t, "hello", v.Doc.Providers[0].Headers["X-App"])
	require.Equal(t, "on-disk-literal", v.Doc.Providers[0].Headers["X-Auth-Token"])
}

func TestEvaluateBaseURLWithUserinfo(t *testing.T) {
	const secret = "hunter2-PLAINTEXT"
	base := diskDoc()
	for name, patch := range map[string]string{
		"changed": `[{"op":"replace","path":"/providers/0/base_url","value":"https://user:` + secret + `@api.example.com/v1"}]`,
		"new":     `[{"op":"add","path":"/providers/-","value":{"id":"n","type":"openai-compat","base_url":"https://bob:` + secret + `@x.example","keys":["env:K"]}}]`,
	} {
		t.Run(name, func(t *testing.T) {
			v, err := Evaluate(base, Proposal{Patch: patchOf(t, patch)})
			require.NoError(t, err)
			require.False(t, v.Valid)
			require.Len(t, v.Problems, 1, "%+v", v.Problems)
			require.Contains(t, v.Problems[0].Path, ".base_url")
			out := shown(t, v)
			require.NotContains(t, out, secret)
			require.NotContains(t, out, "PLAINTEXT")
		})
	}
	// One that is already on disk is only a warning, and unrelated edits pass.
	legacy := diskDoc()
	legacy.Providers[0].BaseURL = "https://user:" + secret + "@api.example.com/v1"
	v, err := Evaluate(legacy, Proposal{Patch: patchOf(t, `[{"op":"add","path":"/aliases/x","value":"fast"}]`)})
	require.NoError(t, err)
	require.True(t, v.Valid, "%+v", v.Problems)
	require.Equal(t, []string{"providers[0].base_url"}, problemPaths(v.Warnings))
	require.NotContains(t, string(mustJSON(t, v.Warnings)), secret)
	require.NotContains(t, string(mustJSON(t, v.ForAssistant())), secret)
}

func TestEvaluateRedactionMarkerCannotBeSaved(t *testing.T) {
	for name, patch := range map[string]string{
		"header":   `[{"op":"add","path":"/providers/0/headers/X-Title","value":"` + Redacted + `"}]`,
		"key":      `[{"op":"add","path":"/providers/0/keys/-","value":"` + Redacted + `"}]`,
		"base_url": `[{"op":"replace","path":"/providers/0/base_url","value":"` + Redacted + `"}]`,
	} {
		t.Run(name, func(t *testing.T) {
			v, err := Evaluate(diskDoc(), Proposal{Patch: patchOf(t, patch)})
			require.NoError(t, err)
			require.False(t, v.Valid)
			require.NotEmpty(t, v.Problems)
			require.Contains(t, shown(t, v), "redaction")
		})
	}
}
