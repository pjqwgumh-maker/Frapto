// SPDX-License-Identifier: Apache-2.0

package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"regexp"
	"sort"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/jsonpatch"
)

// Redacted stands in, in the documents and diffs of a rejected proposal, for
// a credential-bearing value (a key or a header value) that is not a secret
// reference and was not already in the config. The value itself is never
// returned.
const Redacted = "(redacted: not a secret reference)"

// ErrBadProposal means a proposal does not hold exactly one of config and
// patch. It is the only error Evaluate returns for a proposal; everything
// else is a Problem in the Verdict.
var ErrBadProposal = errors.New("a proposal must hold exactly one of config and patch")

// Problem is one error or warning, located by a config path when one is known
// (providers[0].keys[1], the positions Validate uses; patch[2] for the third
// operation of a patch).
type Problem struct {
	Path    string `json:"path,omitempty"`
	Message string `json:"message"`
}

// Proposal is a change suggested by the GUI or an AI assistant: either a
// whole replacement config (JSON) or an RFC 6902 patch against the config
// document. Exactly one must be set.
type Proposal struct {
	Config json.RawMessage `json:"config,omitempty"`
	Patch  []jsonpatch.Op  `json:"patch,omitempty"`
}

// Verdict is what Evaluate says about a proposal. Everything in it is safe to
// show to an AI assistant or a GUI: it holds secret references, never secret
// values, and messages never repeat a value from the proposal.
//
// Doc is the resulting document as it would be saved: not defaulted, so
// nothing the proposer did not write appears in it. It is nil if the patch
// failed or the document could not be decoded. Patch is the RFC 6902
// difference between the current document and Doc, and Changes the same
// difference in human terms. For a rejected proposal, credential-bearing
// values that are not references are replaced by Redacted in all three.
type Verdict struct {
	Valid    bool           `json:"valid"`
	Problems []Problem      `json:"problems"`
	Warnings []Problem      `json:"warnings"`
	Doc      *Config        `json:"doc,omitempty"`
	Patch    []jsonpatch.Op `json:"patch"`
	Changes  []Change       `json:"changes"`
}

// Evaluate applies a proposal to base (the config document as stored on disk,
// without defaults) and reports whether the result is acceptable, what is
// wrong with it, and what would change. It writes nothing and does not modify
// base. A patch that fails to apply, a document that cannot be decoded and a
// config that fails validation are Problems in the Verdict, so an assistant can
// read them and try again; the error is only for a proposal of the wrong shape
// (see ErrBadProposal).
func Evaluate(base *Config, p Proposal) (*Verdict, error) {
	if base == nil {
		return nil, errors.New("evaluate: no base config")
	}
	hasConfig := len(bytes.TrimSpace(p.Config)) > 0 && !bytes.Equal(bytes.TrimSpace(p.Config), []byte("null"))
	hasPatch := p.Patch != nil
	if hasConfig == hasPatch {
		return nil, ErrBadProposal
	}
	baseJSON, err := json.Marshal(base)
	if err != nil {
		return nil, fmt.Errorf("evaluate: encode base: %w", err)
	}

	v := &Verdict{}
	defer func() { v.normalize() }()

	var result []byte
	if hasPatch {
		if result, err = jsonpatch.Apply(baseJSON, p.Patch); err != nil {
			v.Problems = []Problem{patchProblem(err)}
			return v, nil
		}
	} else {
		if len(p.Config) > jsonpatch.MaxDocBytes {
			v.Problems = []Problem{{Message: "config is too large"}}
			return v, nil
		}
		result = p.Config
	}

	doc, problems := decodeResult(result)
	if doc == nil {
		v.Problems = problems
		return v, nil
	}

	// Validation runs on a copy with defaults; the document keeps none.
	chk, _ := decodeResult(result)
	chk.ApplyDefaults()
	v.Problems = SplitErrors(errors.Join(chk.Validate(), ValidateStrict(chk)))
	v.Warnings = Lint(chk)
	v.Valid = len(v.Problems) == 0

	if !v.Valid {
		redactCredentials(doc, base)
	}
	v.Doc = doc
	afterJSON, err := json.Marshal(doc)
	if err != nil {
		return nil, fmt.Errorf("evaluate: encode result: %w", err)
	}
	if v.Patch, err = jsonpatch.Diff(baseJSON, afterJSON); err != nil {
		return nil, fmt.Errorf("evaluate: diff: %w", err)
	}
	if len(v.Patch) > jsonpatch.MaxOps {
		// Too many small operations to apply as one patch: replace the document.
		v.Patch = []jsonpatch.Op{{Op: "replace", Path: "", Value: afterJSON}}
	}
	v.Changes = Diff(base, doc)
	return v, nil
}

// normalize makes the empty lists non-nil so they encode as [].
func (v *Verdict) normalize() {
	if v.Problems == nil {
		v.Problems = []Problem{}
	}
	if v.Warnings == nil {
		v.Warnings = []Problem{}
	}
	if v.Patch == nil {
		v.Patch = []jsonpatch.Op{}
	}
	if v.Changes == nil {
		v.Changes = []Change{}
	}
}

// patchProblem turns a patch failure into a Problem located at the operation.
func patchProblem(err error) Problem {
	var pe *jsonpatch.Error
	if !errors.As(err, &pe) {
		return Problem{Path: "patch", Message: "the patch could not be applied"}
	}
	if pe.Index < 0 {
		return Problem{Path: "patch", Message: pe.Reason}
	}
	msg := pe.Reason
	if pe.Op != "" {
		msg = pe.Op + ": " + msg
	}
	return Problem{Path: fmt.Sprintf("patch[%d]", pe.Index), Message: msg}
}

// decodeResult decodes a proposed document into a Config, refusing unknown
// fields and wrong types. On failure it returns a nil Config and the problems;
// none of them repeats a value from the document.
func decodeResult(raw []byte) (*Config, []Problem) {
	trimmed := bytes.TrimSpace(raw)
	if !json.Valid(trimmed) {
		return nil, []Problem{{Message: "the document is not valid JSON"}}
	}
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, []Problem{{Message: "the document must be a JSON object"}}
	}
	var generic any
	if err := json.Unmarshal(trimmed, &generic); err != nil {
		return nil, []Problem{{Message: "the document is not valid JSON"}}
	}
	var unknown []Problem
	walkUnknown(generic, reflect.TypeOf(Config{}), "", &unknown)
	if len(unknown) > 0 {
		if len(unknown) > 20 {
			unknown = unknown[:20]
		}
		return nil, unknown
	}
	var c Config
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return nil, []Problem{decodeProblem(err)}
	}
	return &c, nil
}

var durationType = reflect.TypeOf(Duration{})

// fieldName matches the names config fields have (lower case with
// underscores); only such names are repeated in a message.
var fieldName = regexp.MustCompile(`^[a-z][a-z_]{0,31}$`)

// walkUnknown reports, with positions, every object member that has no field
// in the Go type t. The name is repeated only if it looks like a field name:
// a mistyped secret must not come back in a message.
func walkUnknown(v any, t reflect.Type, path string, out *[]Problem) {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		m, ok := v.(map[string]any)
		if !ok || t == durationType {
			return
		}
		fields := map[string]reflect.Type{}
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			if name, _, _ := strings.Cut(f.Tag.Get("json"), ","); name != "" && name != "-" {
				fields[name] = f.Type
			}
		}
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			ft, known := fields[k]
			if !known {
				msg := "unknown field (its name is not shown)"
				if fieldName.MatchString(k) {
					msg = fmt.Sprintf("unknown field %q", k)
				}
				*out = append(*out, Problem{Path: path, Message: msg})
				continue
			}
			child := k
			if path != "" {
				child = path + "." + k
			}
			walkUnknown(m[k], ft, child, out)
		}
	case reflect.Slice:
		if s, ok := v.([]any); ok {
			for i, e := range s {
				walkUnknown(e, t.Elem(), fmt.Sprintf("%s[%d]", path, i), out)
			}
		}
	}
}

// decodeProblem describes a decode failure without quoting the input.
func decodeProblem(err error) Problem {
	var te *json.UnmarshalTypeError
	switch {
	case errors.As(err, &te):
		return Problem{Path: te.Field, Message: "has the wrong type: expected " + typeName(te.Type)}
	case errors.Is(err, ErrInvalidDuration):
		return Problem{Message: ErrInvalidDuration.Error()}
	}
	return Problem{Message: "the document could not be decoded"}
}

func typeName(t reflect.Type) string {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t == durationType {
		return `a duration string such as "30s"`
	}
	switch t.Kind() {
	case reflect.String:
		return "a string"
	case reflect.Bool:
		return "true or false"
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64, reflect.Float32, reflect.Float64:
		return "a number"
	case reflect.Slice, reflect.Array:
		return "an array"
	case reflect.Map, reflect.Struct:
		return "an object"
	}
	return "a different type"
}

// redactCredentials replaces, in doc, every key and header value that is not a
// secret reference and was not already in base. A rejected proposal's
// document, patch and diff are shown to an assistant; a plaintext key it pasted
// must not be sent back.
func redactCredentials(doc, base *Config) {
	for i := range doc.Providers {
		p := &doc.Providers[i]
		old, _ := base.Provider(p.ID)
		for j, k := range p.Keys {
			if !validSecretRef(k) {
				p.Keys[j] = Redacted
			}
		}
		for name, val := range p.Headers {
			if validSecretRef(val) {
				continue
			}
			if old != nil {
				if was, ok := old.Headers[name]; ok && was == val {
					continue
				}
			}
			p.Headers[name] = Redacted
		}
	}
}

var (
	// pathPrefix matches the leading config path of a Validate message, such
	// as providers[0].keys[1] or defaults.chat.
	pathPrefix = regexp.MustCompile(`^([a-z_]+(?:\[\d+\])?(?:\.[A-Za-z0-9_-]+(?:\[\d+\])?)*)(?::\s+|\s+)(.+)$`)
)

// SplitErrors turns the errors of Validate (joined, one per line, each
// starting with a path such as "providers[0].keys[1]: msg") into Problems. A
// line without a recognizable path keeps it empty.
func SplitErrors(err error) []Problem {
	if err == nil {
		return nil
	}
	var out []Problem
	for _, line := range strings.Split(err.Error(), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if m := pathPrefix.FindStringSubmatch(line); m != nil && strings.ContainsAny(m[1], ".[") {
			out = append(out, Problem{Path: m[1], Message: m[2]})
			continue
		}
		out = append(out, Problem{Message: line})
	}
	return out
}
