// SPDX-License-Identifier: Apache-2.0

package jsonpatch

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/rand"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func mustApply(t *testing.T, doc, patch string) string {
	t.Helper()
	ops, err := Parse([]byte(patch))
	require.NoError(t, err)
	out, err := Apply([]byte(doc), ops)
	require.NoError(t, err)
	return string(out)
}

// requireFails asserts that parsing or applying the patch fails (an error from
// Parse counts) and that a failed Apply returns no document.
func requireFails(t *testing.T, doc, patch string) {
	t.Helper()
	ops, err := Parse([]byte(patch))
	if err != nil {
		return
	}
	out, err := Apply([]byte(doc), ops)
	require.Error(t, err, "doc %s patch %s: expected an error, got %s", doc, patch, out)
	require.Nil(t, out, "a failed Apply must not return a document")
}

// requireParseFails asserts that the patch document is refused by Parse.
func requireParseFails(t *testing.T, patch string) {
	t.Helper()
	_, err := Parse([]byte(patch))
	require.Error(t, err, "patch %s", patch)
}

// requireApplyFails asserts that the patch parses and that applying it fails
// without returning a document.
func requireApplyFails(t *testing.T, doc, patch string) {
	t.Helper()
	ops, err := Parse([]byte(patch))
	require.NoError(t, err, "patch %s must be a valid patch document", patch)
	out, err := Apply([]byte(doc), ops)
	require.Error(t, err, "doc %s patch %s: expected an error, got %s", doc, patch, out)
	require.Nil(t, out)
}

// TestRFC6902AppendixA runs every example of RFC 6902 appendix A. Rows with an
// empty want must fail.
func TestRFC6902AppendixA(t *testing.T) {
	tests := []struct{ name, doc, patch, want string }{
		{"A.1 adding an object member", `{"foo":"bar"}`, `[{"op":"add","path":"/baz","value":"qux"}]`, `{"baz":"qux","foo":"bar"}`},
		{"A.2 adding an array element", `{"foo":["bar","baz"]}`, `[{"op":"add","path":"/foo/1","value":"qux"}]`, `{"foo":["bar","qux","baz"]}`},
		{"A.3 removing an object member", `{"baz":"qux","foo":"bar"}`, `[{"op":"remove","path":"/baz"}]`, `{"foo":"bar"}`},
		{"A.4 removing an array element", `{"foo":["bar","qux","baz"]}`, `[{"op":"remove","path":"/foo/1"}]`, `{"foo":["bar","baz"]}`},
		{"A.5 replacing a value", `{"baz":"qux","foo":"bar"}`, `[{"op":"replace","path":"/baz","value":"boo"}]`, `{"baz":"boo","foo":"bar"}`},
		{"A.6 moving a value", `{"foo":{"bar":"baz","waldo":"fred"},"qux":{"corge":"grault"}}`,
			`[{"op":"move","from":"/foo/waldo","path":"/qux/thud"}]`,
			`{"foo":{"bar":"baz"},"qux":{"corge":"grault","thud":"fred"}}`},
		{"A.7 moving an array element", `{"foo":["all","grass","cows","eat"]}`,
			`[{"op":"move","from":"/foo/1","path":"/foo/3"}]`, `{"foo":["all","cows","eat","grass"]}`},
		{"A.8 testing a value: success", `{"baz":"qux","foo":["a",2,"c"]}`,
			`[{"op":"test","path":"/baz","value":"qux"},{"op":"test","path":"/foo/1","value":2}]`,
			`{"baz":"qux","foo":["a",2,"c"]}`},
		{"A.9 testing a value: error", `{"baz":"qux"}`, `[{"op":"test","path":"/baz","value":"bar"}]`, ``},
		{"A.10 adding a nested member object", `{"foo":"bar"}`,
			`[{"op":"add","path":"/child","value":{"grandchild":{}}}]`, `{"foo":"bar","child":{"grandchild":{}}}`},
		{"A.11 ignoring unrecognized elements", `{"foo":"bar"}`,
			`[{"op":"add","path":"/baz","value":"qux","xyz":123}]`, `{"foo":"bar","baz":"qux"}`},
		{"A.12 adding to a nonexistent target", `{"foo":"bar"}`, `[{"op":"add","path":"/baz/bat","value":"qux"}]`, ``},
		{"A.13 invalid patch document", `{"foo":"bar"}`, `[{"op":"add","path":"/baz","value":"qux","op":"remove"}]`, ``},
		{"A.14 tilde escape ordering", `{"/":9,"~1":10}`, `[{"op":"test","path":"/~01","value":10}]`, `{"/":9,"~1":10}`},
		{"A.15 comparing strings and numbers", `{"/":9,"~1":10}`, `[{"op":"test","path":"/~01","value":"10"}]`, ``},
		{"A.16 adding an array value", `{"foo":["bar"]}`,
			`[{"op":"add","path":"/foo/-","value":["abc","def"]}]`, `{"foo":["bar",["abc","def"]]}`},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if tc.want == "" {
				if strings.HasPrefix(tc.name, "A.13") {
					requireParseFails(t, tc.patch) // the patch document itself is invalid
				} else {
					requireApplyFails(t, tc.doc, tc.patch) // a valid patch the document refuses
				}
				return
			}
			require.JSONEq(t, tc.want, mustApply(t, tc.doc, tc.patch))
		})
	}
}

func TestPointerEscapes(t *testing.T) {
	require.JSONEq(t, `{"a/b":1,"c~d":2}`, mustApply(t, `{}`, `[{"op":"add","path":"/a~1b","value":1},{"op":"add","path":"/c~0d","value":2}]`))
	// "~01" is the key "~1", not "/".
	require.JSONEq(t, `{"~1":1}`, mustApply(t, `{}`, `[{"op":"add","path":"/~01","value":1}]`))
	require.JSONEq(t, `{}`, mustApply(t, `{"a/b":1}`, `[{"op":"remove","path":"/a~1b"}]`))
	// The empty key is addressable.
	require.JSONEq(t, `{"":1}`, mustApply(t, `{}`, `[{"op":"add","path":"/","value":1}]`))

	for _, bad := range []string{"foo", "/a~", "/a~2", "/a~x/b", "//~"} {
		doc := `{"a":{"b":1},"":{"~":1}}`
		patch := fmt.Sprintf(`[{"op":"test","path":%q,"value":1}]`, bad)
		requireFails(t, doc, patch)
	}
}

func TestArrayIndexRules(t *testing.T) {
	doc := `{"a":[10,20,30]}`
	for _, bad := range []string{"/a/01", "/a/00", "/a/-0", "/a/+1", "/a/1.0", "/a/ 1", "/a/0x1", "/a/", "/a/99999999999999999999", "/a/3", "/a/-1"} {
		requireFails(t, doc, fmt.Sprintf(`[{"op":"replace","path":%q,"value":1}]`, bad))
		requireFails(t, doc, fmt.Sprintf(`[{"op":"remove","path":%q}]`, bad))
	}
	// Adding at index == len is an append; past it is an error.
	require.JSONEq(t, `{"a":[10,20,30,4]}`, mustApply(t, doc, `[{"op":"add","path":"/a/3","value":4}]`))
	requireFails(t, doc, `[{"op":"add","path":"/a/4","value":4}]`)
	require.JSONEq(t, `{"a":[0,10,20,30]}`, mustApply(t, doc, `[{"op":"add","path":"/a/0","value":0}]`))
	// Operations on the root array.
	require.JSONEq(t, `[1,2,3]`, mustApply(t, `[1,3]`, `[{"op":"add","path":"/1","value":2}]`))
}

func TestAddDashAppendsToArray(t *testing.T) {
	require.JSONEq(t, `{"a":[1,2,3]}`, mustApply(t, `{"a":[1,2]}`, `[{"op":"add","path":"/a/-","value":3}]`))
	require.JSONEq(t, `{"a":[1,2]}`, mustApply(t, `{"a":[]}`, `[{"op":"add","path":"/a/-","value":1},{"op":"add","path":"/a/-","value":2}]`))
	// move and copy may use "-" as the destination.
	require.JSONEq(t, `{"a":[1,2,1]}`, mustApply(t, `{"a":[1,2]}`, `[{"op":"copy","from":"/a/0","path":"/a/-"}]`))
}

func TestDashIsOnlyADestination(t *testing.T) {
	// "-" is only an array position. On an object it is just a name and
	// valid; but it must be refused wherever it would have to name an
	// existing array element.
	require.JSONEq(t, `{"-":1}`, mustApply(t, `{}`, `[{"op":"add","path":"/-","value":1}]`))
	for _, patch := range []string{
		`[{"op":"remove","path":"/a/-"}]`,
		`[{"op":"replace","path":"/a/-","value":1}]`,
		`[{"op":"test","path":"/a/-","value":1}]`,
		`[{"op":"add","path":"/a/-/b","value":1}]`,
		`[{"op":"move","from":"/a/-","path":"/b"}]`,
		`[{"op":"copy","from":"/a/-","path":"/b"}]`,
	} {
		requireFails(t, `{"a":[1]}`, patch)
	}
	// Adding to a scalar parent fails whatever the token.
	requireFails(t, `{"a":1}`, `[{"op":"add","path":"/a/-","value":1}]`)
	requireFails(t, `{"a":"s"}`, `[{"op":"add","path":"/a/b","value":1}]`)
}

func TestApplyIsAtomic(t *testing.T) {
	doc := []byte(`{"a":1,"b":[1,2]}`)
	orig := bytes.Clone(doc)
	ops, err := Parse([]byte(`[
		{"op":"add","path":"/c","value":3},
		{"op":"replace","path":"/a","value":2},
		{"op":"remove","path":"/missing"}]`))
	require.NoError(t, err)
	out, err := Apply(doc, ops)
	require.Error(t, err)
	require.Nil(t, out)
	require.Equal(t, orig, doc, "the input document is untouched")
	var e *Error
	require.ErrorAs(t, err, &e)
	require.Equal(t, 2, e.Index)
	require.Equal(t, "remove", e.Op)
	require.Equal(t, "/missing", e.Path)
}

func TestApplyDoesNotMutateInputs(t *testing.T) {
	doc := []byte(`{"a":{"x":[1,2,3]},"b":2}`)
	origDoc := bytes.Clone(doc)
	ops, err := Parse([]byte(`[
		{"op":"add","path":"/a/x/-","value":{"k":[1]}},
		{"op":"copy","from":"/a","path":"/c"},
		{"op":"move","from":"/b","path":"/a/b"},
		{"op":"replace","path":"/a/x/0","value":{"z":null}}]`))
	require.NoError(t, err)
	var origOps []Op
	for _, o := range ops {
		origOps = append(origOps, Op{o.Op, o.Path, o.From, bytes.Clone(o.Value)})
	}
	out1, err := Apply(doc, ops)
	require.NoError(t, err)
	require.Equal(t, origDoc, doc)
	require.Equal(t, origOps, ops)
	out2, err := Apply(doc, ops)
	require.NoError(t, err)
	require.Equal(t, out1, out2, "applying again gives the same result")
	require.JSONEq(t, `{"a":{"x":[{"z":null},2,3,{"k":[1]}],"b":2},"c":{"x":[1,2,3,{"k":[1]}]}}`, string(out1))
}

func TestTestOpFailure(t *testing.T) {
	requireFails(t, `{"a":{"b":[1,2]}}`, `[{"op":"test","path":"/a/b","value":[1,3]}]`)
	// Whole-document and nested comparisons are deep and ignore member order.
	mustApply(t, `{"a":{"b":[1,2],"c":null}}`, `[{"op":"test","path":"","value":{"a":{"c":null,"b":[1,2]}}}]`)
	// Numbers compare by value, not spelling.
	mustApply(t, `{"n":1}`, `[{"op":"test","path":"/n","value":1.0}]`)
	mustApply(t, `{"n":100}`, `[{"op":"test","path":"/n","value":1e2}]`)
	requireFails(t, `{"n":9007199254740993}`, `[{"op":"test","path":"/n","value":9007199254740992}]`)
	requireFails(t, `{"n":9007199254740993}`, `[{"op":"test","path":"/n","value":9007199254740992e0}]`)
	requireFails(t, `{"n":9007199254740993e0}`, `[{"op":"test","path":"/n","value":9007199254740992}]`)
	mustApply(t, `{"n":9007199254740993}`, `[{"op":"test","path":"/n","value":9007199254740993e0}]`)
	mustApply(t, `{"n":1}`, `[{"op":"test","path":"/n","value":100e-2}]`)
	mustApply(t, `{"n":0.5}`, `[{"op":"test","path":"/n","value":5E-1}]`)
	// Huge exponents are compared without building huge numbers.
	requireFails(t, `{"n":1e999999}`, `[{"op":"test","path":"/n","value":1e999998}]`)
	mustApply(t, `{"n":1e999999}`, `[{"op":"test","path":"/n","value":1e999999}]`)
	// null is a value; a missing member is not null.
	mustApply(t, `{"n":null}`, `[{"op":"test","path":"/n","value":null}]`)
	requireFails(t, `{}`, `[{"op":"test","path":"/n","value":null}]`)
	requireFails(t, `{"n":"1"}`, `[{"op":"test","path":"/n","value":1}]`)
	requireFails(t, `{"n":true}`, `[{"op":"test","path":"/n","value":1}]`)
}

func TestMoveAndCopyRules(t *testing.T) {
	// Moving a value into its own descendant is refused (RFC 6902 4.4).
	requireFails(t, `{"a":{"b":1}}`, `[{"op":"move","from":"/a","path":"/a/b"}]`)
	requireFails(t, `{"a":{"b":1}}`, `[{"op":"move","from":"/a","path":"/a/c/d"}]`)
	// Moving onto itself is a no-op, but the source must exist.
	require.JSONEq(t, `{"a":1}`, mustApply(t, `{"a":1}`, `[{"op":"move","from":"/a","path":"/a"}]`))
	requireFails(t, `{"a":1}`, `[{"op":"move","from":"/b","path":"/b"}]`)
	// A sibling with the same prefix text is not a descendant.
	require.JSONEq(t, `{"ab":1}`, mustApply(t, `{"a":1}`, `[{"op":"move","from":"/a","path":"/ab"}]`))
	// Missing source.
	requireFails(t, `{"a":1}`, `[{"op":"move","from":"/x","path":"/y"}]`)
	requireFails(t, `{"a":1}`, `[{"op":"copy","from":"/x","path":"/y"}]`)
	// A copy is independent of its source.
	require.JSONEq(t, `{"a":{"k":[1]},"b":{"k":[1,2]}}`,
		mustApply(t, `{"a":{"k":[1]}}`, `[{"op":"copy","from":"/a","path":"/b"},{"op":"add","path":"/b/k/-","value":2}]`))
	// Copy over an existing member replaces it; move too.
	require.JSONEq(t, `{"a":1,"b":1}`, mustApply(t, `{"a":1,"b":2}`, `[{"op":"copy","from":"/a","path":"/b"}]`))
	require.JSONEq(t, `{"b":1}`, mustApply(t, `{"a":1,"b":2}`, `[{"op":"move","from":"/a","path":"/b"}]`))
}

func TestRootOperations(t *testing.T) {
	require.JSONEq(t, `[1]`, mustApply(t, `{"a":1}`, `[{"op":"replace","path":"","value":[1]}]`))
	require.JSONEq(t, `"s"`, mustApply(t, `{"a":1}`, `[{"op":"add","path":"","value":"s"}]`))
	require.JSONEq(t, `{"a":1}`, mustApply(t, `{"a":1}`, `[{"op":"test","path":"","value":{"a":1}}]`))
	requireFails(t, `{"a":1}`, `[{"op":"remove","path":""}]`)
	requireFails(t, `{"a":1}`, `[{"op":"move","from":"","path":"/x"}]`)
	// An empty patch returns an equivalent document.
	require.JSONEq(t, `{"a":1}`, mustApply(t, `{"a":1}`, `[]`))
}

func TestApplyRejectsMalformedDocument(t *testing.T) {
	for _, doc := range []string{``, `{`, `{"a":1} x`, `{"a":1}{"b":2}`, `nope`} {
		_, err := Apply([]byte(doc), nil)
		require.Error(t, err, doc)
	}
}

func TestParse(t *testing.T) {
	ops, err := Parse([]byte(`[{"op":"add","path":"/a","value":null},{"op":"copy","from":"/a","path":"/b"}]`))
	require.NoError(t, err)
	require.Equal(t, []Op{
		{Op: "add", Path: "/a", Value: json.RawMessage(`null`)},
		{Op: "copy", Path: "/b", From: "/a"},
	}, ops)
	// A null value survives a round trip and applies.
	b, err := json.Marshal(ops)
	require.NoError(t, err)
	require.JSONEq(t, `[{"op":"add","path":"/a","value":null},{"op":"copy","from":"/a","path":"/b"}]`, string(b))
	require.JSONEq(t, `{"a":null,"b":null}`, mustApply(t, `{}`, string(b)))

	for _, bad := range []string{
		``, `{}`, `null`, `"x"`, `[1]`, `[null]`, `[[]]`, `[{}]`, `[{"op":"add"}]`,
		`[{"op":"add","path":"/a"}]`,                           // value required
		`[{"op":"replace","path":"/a"}]`,                       // value required
		`[{"op":"test","path":"/a"}]`,                          // value required
		`[{"op":"move","path":"/a"}]`,                          // from required
		`[{"op":"copy","path":"/a"}]`,                          // from required
		`[{"op":"remove"}]`,                                    // path required
		`[{"op":"frobnicate","path":"/a"}]`,                    // unknown op
		`[{"op":"ADD","path":"/a","value":1}]`,                 // ops are case-sensitive
		`[{"op":1,"path":"/a"}]`, `[{"op":"remove","path":1}]`, // wrong member types
		`[{"op":"move","from":1,"path":"/a"}]`,
		`[{"op":"add","path":"/a","value":1,"path":"/b"}]`, // duplicate member
		`[{"op":"add","path":"/a","value":1}] trailing`, `[{"op":"add"`,
	} {
		_, err := Parse([]byte(bad))
		require.Error(t, err, bad)
	}
	// Decoding straight into []Op (as a Proposal does) enforces the same rules.
	var viaJSON []Op
	require.Error(t, json.Unmarshal([]byte(`[{"op":"add","path":"/a","value":1,"op":"remove"}]`), &viaJSON))
	require.Error(t, json.Unmarshal([]byte(`[{"op":"add","path":"/a"}]`), &viaJSON))
	require.NoError(t, json.Unmarshal([]byte(`[{"op":"add","path":"/a","value":1}]`), &viaJSON))
}

func TestPatchLimits(t *testing.T) {
	op := `{"op":"add","path":"/a","value":1}`
	build := func(n int) string { return "[" + strings.TrimSuffix(strings.Repeat(op+",", n), ",") + "]" }

	ops, err := Parse([]byte(build(MaxOps)))
	require.NoError(t, err)
	_, err = Apply([]byte(`{}`), ops)
	require.NoError(t, err)

	_, err = Parse([]byte(build(MaxOps + 1)))
	require.Error(t, err, "Parse refuses more than MaxOps")
	tooMany := make([]Op, MaxOps+1)
	for i := range tooMany {
		tooMany[i] = Op{Op: "add", Path: "/a", Value: json.RawMessage(`1`)}
	}
	_, err = Apply([]byte(`{}`), tooMany)
	require.Error(t, err, "Apply refuses more than MaxOps even when Parse was bypassed")

	// Document size.
	big := `{"a":"` + strings.Repeat("x", MaxDocBytes) + `"}`
	_, err = Apply([]byte(big), nil)
	require.Error(t, err)
	_, err = Parse([]byte(`[{"op":"add","path":"/a","value":"` + strings.Repeat("x", MaxDocBytes) + `"}]`))
	require.Error(t, err)
	// A result that grows beyond the limit although the patch itself is small.
	part := strings.Repeat("x", 400000)
	grow, err := Parse([]byte(`[{"op":"add","path":"/a","value":"` + part + `"},
		{"op":"copy","from":"/a","path":"/b"},{"op":"copy","from":"/a","path":"/c"}]`))
	require.NoError(t, err)
	_, err = Apply([]byte(`{}`), grow)
	require.Error(t, err)
	// Removing before adding keeps within the limit.
	swap, err := Parse([]byte(`[{"op":"add","path":"/a","value":"` + part + `"},{"op":"remove","path":"/a"},{"op":"add","path":"/b","value":"` + part + `"}]`))
	require.NoError(t, err)
	_, err = Apply([]byte(`{}`), swap)
	require.NoError(t, err)
}

func TestDepthLimit(t *testing.T) {
	deep := func(n int) string { return strings.Repeat("[", n) + strings.Repeat("]", n) }
	_, err := Apply([]byte(deep(MaxDepth)), nil)
	require.NoError(t, err)
	_, err = Apply([]byte(deep(MaxDepth+1)), nil)
	require.Error(t, err)
	_, err = Apply([]byte(deep(100000)), nil)
	require.Error(t, err, "very deep input is refused without blowing the stack")
	_, err = Parse([]byte(`[{"op":"add","path":"/a","value":` + deep(MaxDepth+1) + `}]`))
	require.Error(t, err)
	_, err = Diff([]byte(deep(MaxDepth+1)), []byte(`[]`))
	require.Error(t, err)
	_, err = Diff([]byte(`[]`), []byte(deep(100000)))
	require.Error(t, err)
	// Brackets inside strings do not count.
	_, err = Apply([]byte(`{"a":"`+strings.Repeat("[", 1000)+`\"[["}`), nil)
	require.NoError(t, err)
}

func TestCopyBombIsRefused(t *testing.T) {
	// Each copy doubles the document; the limit must stop it long before 2^200.
	ops := []Op{{Op: "add", Path: "/a", Value: json.RawMessage(`"` + strings.Repeat("x", 20000) + `"`)}}
	for i := 0; i < MaxOps-1; i++ {
		ops = append(ops, Op{Op: "copy", From: "/a", Path: fmt.Sprintf("/k%d", i)})
	}
	_, err := Apply([]byte(`{}`), ops)
	require.Error(t, err)
	ops = []Op{{Op: "add", Path: "/a", Value: json.RawMessage(`[1,2,3,4,5,6,7,8]`)}}
	for i := 0; i < MaxOps-1; i++ {
		ops = append(ops, Op{Op: "copy", From: "/a", Path: "/a/-"})
	}
	_, err = Apply([]byte(`{}`), ops)
	require.Error(t, err)
}

func TestErrorHasNoValue(t *testing.T) {
	const secret = "sk-PLAINTEXT-0123456789"
	docWithSecret := `{"providers":[{"id":"a","keys":["` + secret + `"]}]}`
	patches := []string{
		// test mismatch: neither the document's nor the patch's value may appear
		`[{"op":"test","path":"/providers/0/keys/0","value":"` + secret + `x"}]`,
		`[{"op":"replace","path":"/nope","value":"` + secret + `"}]`,
		`[{"op":"add","path":"/nope/deeper","value":"` + secret + `"}]`,
		`[{"op":"add","path":"/providers/0/keys/9","value":"` + secret + `"}]`,
		`[{"op":"add","path":"/providers/0/keys/0/x","value":"` + secret + `"}]`,
		`[{"op":"move","from":"/providers/0/keys/0","path":"/providers/0/keys/0/x"}]`,
		`[{"op":"remove","path":"/providers/0/keys/0/x"}]`,
	}
	for _, p := range patches {
		ops, err := Parse([]byte(p))
		require.NoError(t, err)
		_, err = Apply([]byte(docWithSecret), ops)
		require.Error(t, err, p)
		require.NotContains(t, err.Error(), secret, p)
		require.NotContains(t, err.Error(), "PLAINTEXT", p)
	}
	// Malformed patches do not echo their content either.
	for _, p := range []string{
		`[{"op":"` + secret + `","path":"/a"}]`,
		`[{"op":"add","path":"/a","value":` + secret + `}]`,
		`[{"op":"add","path":"/a","value":"` + secret + `","path":"/b"}]`,
		`[{"op":"add","path":"/a","value":{"k":"` + secret + `"}} ` + secret,
		`[{"op":"add","path":"` + secret + `","value":1}]`,
		`{"x":"` + secret + `"}`,
	} {
		_, err := Parse([]byte(p))
		if err == nil {
			ops, _ := Parse([]byte(p))
			_, err = Apply([]byte(`{}`), ops)
		}
		require.Error(t, err, p)
		require.NotContains(t, err.Error(), secret, p)
	}
	// Malformed documents do not echo.
	_, err := Apply([]byte(`{"a":"`+secret+`" garbage`), nil)
	require.Error(t, err)
	require.NotContains(t, err.Error(), secret)
	_, err = Diff([]byte(`{"a":"`+secret+`" garbage`), []byte(`{}`))
	require.Error(t, err)
	require.NotContains(t, err.Error(), secret)
}

func TestDiffExactOps(t *testing.T) {
	ops, err := Diff([]byte(`{"a":1,"b":2,"c/d":{"x":1},"l":[1,2,3]}`), []byte(`{"a":1,"b":3,"c/d":{"x":1,"y":2},"l":[1,2],"n":"new"}`))
	require.NoError(t, err)
	b, _ := json.Marshal(ops)
	require.JSONEq(t, `[
		{"op":"replace","path":"/b","value":3},
		{"op":"add","path":"/c~1d/y","value":2},
		{"op":"remove","path":"/l/2"},
		{"op":"add","path":"/n","value":"new"}]`, string(b))

	ops, err = Diff([]byte(`{"a":1}`), []byte(`{"a":1.0}`))
	require.NoError(t, err)
	require.Empty(t, ops, "numerically equal documents have an empty diff")

	ops, err = Diff([]byte(`{"a":1}`), []byte(`[1]`))
	require.NoError(t, err)
	b, _ = json.Marshal(ops)
	require.JSONEq(t, `[{"op":"replace","path":"","value":[1]}]`, string(b))

	// Removing from the middle of an array removes from the end first, so
	// indexes stay valid.
	ops, err = Diff([]byte(`[1,2,3,4]`), []byte(`[1,2]`))
	require.NoError(t, err)
	b, _ = json.Marshal(ops)
	require.JSONEq(t, `[{"op":"remove","path":"/3"},{"op":"remove","path":"/2"}]`, string(b))
}

func TestDiffRejectsMalformed(t *testing.T) {
	_, err := Diff([]byte(`{`), []byte(`{}`))
	require.Error(t, err)
	_, err = Diff([]byte(`{}`), []byte(`{} x`))
	require.Error(t, err)
	_, err = Diff([]byte(strings.Repeat(" ", MaxDocBytes+1)+`{}`), []byte(`{}`))
	require.Error(t, err)
}

// randValue builds a small random JSON value. Keys include characters that
// need pointer escaping.
func randValue(r *rand.Rand, depth int) any {
	keys := []string{"a", "b", "c", "a/b", "~x", "~1", "", "k k", "-", "0"}
	n := r.Intn(8)
	if depth >= 3 {
		n = r.Intn(5)
	}
	switch {
	case n <= 4:
		switch r.Intn(6) {
		case 0:
			return nil
		case 1:
			return r.Intn(2) == 0
		case 2:
			return float64(r.Intn(5))
		case 3:
			return float64(r.Intn(100)) / 4
		case 4:
			return []string{"", "x", "y\u00e9", "a\"b", "</>"}[r.Intn(5)]
		default:
			return json.Number(fmt.Sprint(r.Intn(3)))
		}
	case n <= 6:
		m := map[string]any{}
		for i, c := 0, r.Intn(4); i < c; i++ {
			m[keys[r.Intn(len(keys))]] = randValue(r, depth+1)
		}
		return m
	default:
		s := make([]any, r.Intn(4))
		for i := range s {
			s[i] = randValue(r, depth+1)
		}
		return s
	}
}

// mutate returns a random edit of v.
func mutate(r *rand.Rand, v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := map[string]any{}
		for k, e := range x {
			switch r.Intn(5) {
			case 0: // drop
			case 1:
				out[k] = randValue(r, 2)
			default:
				out[k] = mutate(r, e)
			}
		}
		if r.Intn(3) == 0 {
			out[fmt.Sprintf("n%d", r.Intn(3))] = randValue(r, 2)
		}
		return out
	case []any:
		var out []any
		for _, e := range x {
			switch r.Intn(5) {
			case 0: // drop
			case 1:
				out = append(out, randValue(r, 2))
			default:
				out = append(out, mutate(r, e))
			}
		}
		if r.Intn(3) == 0 {
			out = append(out, randValue(r, 2))
		}
		if out == nil {
			out = []any{}
		}
		return out
	default:
		if r.Intn(3) == 0 {
			return randValue(r, 2)
		}
		return v
	}
}

func roundTrip(t *testing.T, before, after string) {
	t.Helper()
	ops, err := Diff([]byte(before), []byte(after))
	require.NoError(t, err, "%s -> %s", before, after)
	// The patch survives serialization, as it will on its way to the GUI.
	enc, err := json.Marshal(ops)
	require.NoError(t, err)
	parsed, err := Parse(enc)
	require.NoError(t, err, "%s", enc)
	got, err := Apply([]byte(before), parsed)
	require.NoError(t, err, "%s -> %s via %s", before, after, enc)
	require.JSONEq(t, after, string(got), "%s -> %s via %s", before, after, enc)
}

func TestDiffApplyRoundTrip(t *testing.T) {
	fixed := [][2]string{
		{`{}`, `{}`},
		{`{}`, `{"a":1}`},
		{`{"a":1}`, `{}`},
		{`{"a":1}`, `{"a":2}`},
		{`{"a":[1,2,3]}`, `{"a":[1,2,3,4]}`},
		{`{"a":[1,2,3]}`, `{"a":[3,2,1]}`},
		{`{"a":[1,2,3]}`, `{"a":[]}`},
		{`[]`, `[{"x":1},{"y":[null]}]`},
		{`[{"x":1},{"y":[null]}]`, `[]`},
		{`{"a/b":{"~":1}}`, `{"a/b":{"~":2,"/":3}}`},
		{`{"":1,"-":2,"0":3}`, `{"":2,"-":3}`},
		{`1`, `2`},
		{`"s"`, `{"s":true}`},
		{`null`, `[null]`},
		{`{"a":{"b":{"c":{"d":1}}}}`, `{"a":{"b":{"c":{"d":2,"e":[1,{"f":null}]}}}}`},
		{`{"a":[{"id":1,"v":"x"},{"id":2,"v":"y"}]}`, `{"a":[{"id":2,"v":"y"}]}`},
		{`{"a":[{"id":1,"v":"x"},{"id":2,"v":"y"}]}`, `{"a":[{"id":2,"v":"y"},{"id":1,"v":"x"}]}`},
		{`{"a":true}`, `{"a":null}`},
		{`{"a":"é</>&"}`, `{"a":"é</>&!"}`},
		{`{"n":1}`, `{"n":1.5}`},
		{`{"a":[[1,2],[3]]}`, `{"a":[[1],[3,4],[5]]}`},
	}
	require.GreaterOrEqual(t, len(fixed), 20)
	for _, p := range fixed {
		roundTrip(t, p[0], p[1])
	}

	// A fixed seed keeps the random pairs reproducible: a failure here is the
	// same failure on every run.
	r := rand.New(rand.NewSource(20261219))
	enc := func(v any) string {
		var buf bytes.Buffer
		e := json.NewEncoder(&buf)
		e.SetEscapeHTML(false)
		require.NoError(t, e.Encode(v))
		return strings.TrimSpace(buf.String())
	}
	for i := 0; i < 200; i++ {
		a := randValue(r, 0)
		var b any
		if i%2 == 0 {
			b = randValue(r, 0)
		} else {
			b = mutate(r, a)
		}
		roundTrip(t, enc(a), enc(b))
	}
}

func TestDiffIsDeterministic(t *testing.T) {
	a := `{"x":1,"y":2,"z":3,"w":{"p":1,"q":2}}`
	b := `{"x":2,"y":3,"z":4,"w":{"p":2,"q":3},"n":1,"m":2}`
	first, err := Diff([]byte(a), []byte(b))
	require.NoError(t, err)
	for i := 0; i < 20; i++ {
		again, err := Diff([]byte(a), []byte(b))
		require.NoError(t, err)
		require.Equal(t, first, again)
	}
}

func TestDiffCollapsesToReplaceWhenCheaper(t *testing.T) {
	// A thoroughly different object is one replace, not one op per member.
	var a, b strings.Builder
	a.WriteString(`{"o":{`)
	b.WriteString(`{"o":{`)
	for i := 0; i < 30; i++ {
		if i > 0 {
			a.WriteString(",")
			b.WriteString(",")
		}
		fmt.Fprintf(&a, `"k%d":%d`, i, i)
		fmt.Fprintf(&b, `"k%d":%d`, i, i+100)
	}
	a.WriteString("}}")
	b.WriteString("}}")
	ops, err := Diff([]byte(a.String()), []byte(b.String()))
	require.NoError(t, err)
	require.Len(t, ops, 1)
	require.Equal(t, "replace", ops[0].Op)
	require.Equal(t, "/o", ops[0].Path)
	roundTrip(t, a.String(), b.String())
}
