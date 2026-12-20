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
// operation of a patch). Severity is empty for an error and "warning" or
// "info" for a warning.
type Problem struct {
	Path     string `json:"path,omitempty"`
	Message  string `json:"message"`
	Severity string `json:"severity,omitempty"`
}

// Proposal is a change suggested by the GUI or an AI assistant: either a
// whole replacement config (JSON) or an RFC 6902 patch against the config
// document. Exactly one must be set.
type Proposal struct {
	Config json.RawMessage `json:"config,omitempty"`
	Patch  []jsonpatch.Op  `json:"patch,omitempty"`
}

// Verdict is what Evaluate says about a proposal. Keys and header values are
// never repeated in a Problem or Warning. Messages still quote some other
// fields of the proposal when they name what is wrong (a provider id, a type, a
// model, a default route or a strategy), so a secret pasted into one of those
// would be echoed.
//
// Doc is the resulting document as it would be saved: not defaulted, so
// nothing the proposer did not write appears in it. It is nil if the patch
// failed or the document could not be decoded. Patch is the RFC 6902
// difference between the current document and Doc, and Changes the same
// difference in human terms. For a rejected proposal, credential-looking
// values that are not references and were not already in the config (keys, header
// literals, base_url credentials) are replaced by Redacted in all three. A valid
// verdict is exact, for the GUI; ForAssistant gives the copy for an AI assistant.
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
		// Patches run against the base with every absent section, list and map
		// present but empty, so that "add /policy/x", "add /providers/-" and the
		// like work. The result is canonicalized, so nothing empty is saved.
		mat, err := materialize(baseJSON)
		if err != nil {
			return nil, fmt.Errorf("evaluate: %w", err)
		}
		if result, err = jsonpatch.Apply(mat, p.Patch); err != nil {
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
	v.Problems = SplitErrors(chk.Validate())
	var legacy []Problem
	for _, nv := range strictNameViolations(chk) {
		// A name that is already in the config must not block unrelated edits.
		if (nv.Route && hasRoute(base, nv.Name)) || (!nv.Route && hasProvider(base, nv.Name)) {
			legacy = append(legacy, Problem{Path: nv.Path, Message: legacyNameWarning, Severity: SeverityWarning})
		} else {
			v.Problems = append(v.Problems, Problem{Path: nv.Path, Message: strictNameRule})
		}
	}
	v.Problems = append(v.Problems, credentialProblems(chk, base)...)
	v.Warnings = append(legacy, withoutPaths(Lint(chk), v.Problems)...)
	v.Valid = len(v.Problems) == 0

	if !v.Valid {
		redactConfig(doc, base)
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

// legacyNameWarning is the warning for a provider id or route name that fails
// the API's naming rule but was already in the config.
const legacyNameWarning = "does not meet the naming rule for names written through the API (letters, digits, '.', '_' and '-'; at most 64 characters); it is kept because it is already in the config"

func hasProvider(c *Config, id string) bool { _, ok := c.Provider(id); return ok }
func hasRoute(c *Config, name string) bool  { _, ok := c.Route(name); return ok }

// withoutPaths drops the warnings whose path an error already covers.
func withoutPaths(warnings, errs []Problem) []Problem {
	covered := map[string]bool{}
	for _, e := range errs {
		if e.Path != "" {
			covered[e.Path] = true
		}
	}
	var out []Problem
	for _, w := range warnings {
		if !covered[w.Path] {
			out = append(out, w)
		}
	}
	return out
}

// credentialProblems finds credentials a proposal would newly put in the
// config in plain text: base_url with user:password@, and header literals that
// look like credentials (by name or by value), when they are new or changed. The
// same on disk already is only a warning. Anything holding the redaction marker
// is refused too: it stands for a value that was withheld and must never be
// saved back. Messages never repeat a value.
func credentialProblems(chk, base *Config) []Problem {
	var out []Problem
	add := func(path, msg string) { out = append(out, Problem{Path: path, Message: msg}) }
	const markerMsg = "holds the redaction marker, a placeholder for a value that was withheld; it cannot be saved"
	for i, p := range chk.Providers {
		old, _ := base.Provider(p.ID)
		where := fmt.Sprintf("providers[%d]", i)
		switch {
		case p.BaseURL == Redacted:
			add(where+".base_url", markerMsg)
		case (old == nil || old.BaseURL != p.BaseURL) && hasUserinfo(p.BaseURL):
			add(where+".base_url", "must not contain credentials (user:password@); put the secret in a header as a keychain:, env: or file: reference")
		case (old == nil || old.BaseURL != p.BaseURL) && credentialQuery(p.BaseURL):
			add(where+".base_url", "must not carry a credential in a query parameter; put the secret in a header as a keychain:, env: or file: reference")
		}
		for j, k := range p.Keys {
			if k == Redacted {
				add(fmt.Sprintf("%s.keys[%d]", where, j), markerMsg)
			}
		}
		names := make([]string, 0, len(p.Headers))
		for h := range p.Headers {
			names = append(names, h)
		}
		sort.Strings(names)
		for _, h := range names {
			val := p.Headers[h]
			switch {
			case val == Redacted:
				add(where+".headers."+h, markerMsg)
			case credentialHeaders[strings.ToLower(h)] || validSecretRef(val) || !credentialLooking(h, val):
				// Validate already rejects a literal in the credential headers.
			case old != nil && headerUnchanged(old, h, val):
			default:
				add(where+".headers."+h, "looks like a credential but is a literal; it must be a keychain:, env: or file: reference")
			}
		}
	}
	return append(out, nameProblems(chk, base)...)
}

// nameProblems refuses new names and identifiers (header names, provider ids,
// route names, aliases, models) that look like credentials, and new header
// names that are not HTTP header names. Such a string would otherwise travel
// through paths, diffs and messages as if it were harmless. Messages and paths
// never repeat the string.
func nameProblems(chk, base *Config) []Problem {
	var out []Problem
	known := baseStrings(base)
	const msg = "looks like a credential; a name or identifier must not be a secret"
	check := func(path, s string) {
		if s != "" && !known[s] && secretShaped(s) {
			out = append(out, Problem{Path: path, Message: msg})
		}
	}
	for i, p := range chk.Providers {
		where := fmt.Sprintf("providers[%d]", i)
		check(where+".id", p.ID)
		names := make([]string, 0, len(p.Headers))
		for h := range p.Headers {
			names = append(names, h)
		}
		sort.Strings(names)
		for _, h := range names {
			if known[h] {
				continue
			}
			if !validHeaderName(h) {
				out = append(out, Problem{Path: where + ".headers", Message: "a header name is not a valid HTTP header name (letters, digits and !#$%&'*+-.^_`|~)"})
			} else if secretShaped(h) {
				out = append(out, Problem{Path: where + ".headers", Message: msg})
			}
		}
	}
	for i, r := range chk.Routes {
		check(fmt.Sprintf("routes[%d].name", i), r.Name)
		for j, t := range r.Targets {
			check(fmt.Sprintf("routes[%d].targets[%d].model", i, j), t.Model)
			check(fmt.Sprintf("routes[%d].targets[%d].provider", i, j), t.Provider)
		}
	}
	aliases := make([]string, 0, len(chk.Aliases))
	for a := range chk.Aliases {
		aliases = append(aliases, a)
	}
	sort.Strings(aliases)
	for _, a := range aliases {
		if !known[a] && secretShaped(a) {
			out = append(out, Problem{Path: "aliases", Message: msg})
			continue
		}
		check("aliases."+a, chk.Aliases[a])
	}
	return out
}

func headerUnchanged(old *Provider, name, val string) bool {
	was, ok := old.Headers[name]
	return ok && was == val
}

// materialize returns the base document with every absent (or null) section
// present as {}, every absent list as [] and every absent map as {}, in the
// providers, routes and targets that exist too, so a patch can add into them.
// Pointers (fake) and scalars are left alone.
func materialize(baseJSON []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(baseJSON))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, errors.New("cannot read the base document")
	}
	fillAbsent(v, reflect.TypeOf(Config{}))
	return json.Marshal(v)
}

func fillAbsent(v any, t reflect.Type) {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		m, ok := v.(map[string]any)
		if !ok || t == durationType {
			return
		}
		for i := 0; i < t.NumField(); i++ {
			f := t.Field(i)
			name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
			if name == "" || name == "-" {
				continue
			}
			cur := m[name]
			if cur == nil {
				switch {
				case f.Type == durationType:
					continue
				case f.Type.Kind() == reflect.Struct, f.Type.Kind() == reflect.Map:
					cur = map[string]any{}
				case f.Type.Kind() == reflect.Slice:
					cur = []any{}
				default:
					continue
				}
				m[name] = cur
			}
			fillAbsent(cur, f.Type)
		}
	case reflect.Slice:
		if s, ok := v.([]any); ok {
			for _, e := range s {
				fillAbsent(e, t.Elem())
			}
		}
	}
}

// canonicalize turns every empty slice and map into nil, so that a document
// that spells "nothing" as [] or {} equals one that leaves it out.
func canonicalize(v reflect.Value) {
	switch v.Kind() {
	case reflect.Pointer:
		if !v.IsNil() {
			canonicalize(v.Elem())
		}
	case reflect.Struct:
		for i := 0; i < v.NumField(); i++ {
			canonicalize(v.Field(i))
		}
	case reflect.Slice:
		if v.Len() == 0 {
			v.Set(reflect.Zero(v.Type()))
			return
		}
		for i := 0; i < v.Len(); i++ {
			canonicalize(v.Index(i))
		}
	case reflect.Map:
		if v.Len() == 0 {
			v.Set(reflect.Zero(v.Type()))
		}
	}
}

// normalize makes the empty lists non-nil so they encode as [].
func (v *Verdict) normalize() {
	// Validate's messages quote some fields (a type, an id); nothing shaped
	// like a credential is passed on.
	for i := range v.Problems {
		v.Problems[i] = scrubProblem(v.Problems[i])
	}
	for i := range v.Warnings {
		v.Warnings[i] = scrubProblem(v.Warnings[i])
	}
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
	canonicalize(reflect.ValueOf(&c).Elem())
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

// ScrubbedProblems is SplitErrors with every problem scrubbed of text shaped
// like a credential. It is for output that is not an API error response and
// has no one to answer for it, such as the event stream.
func ScrubbedProblems(err error) []Problem {
	out := SplitErrors(err)
	for i := range out {
		out[i] = scrubProblem(out[i])
	}
	return out
}

// ScrubError is err's text with each problem scrubbed of credential-shaped text
// (see ScrubbedProblems), for logs: a TOML parse error can quote the line it
// failed on, and that line may hold a pasted key.
func ScrubError(err error) string {
	if err == nil {
		return ""
	}
	var parts []string
	for _, p := range ScrubbedProblems(err) {
		if p.Path != "" {
			parts = append(parts, p.Path+": "+p.Message)
		} else {
			parts = append(parts, p.Message)
		}
	}
	return strings.Join(parts, "; ")
}
