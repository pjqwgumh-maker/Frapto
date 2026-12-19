// SPDX-License-Identifier: Apache-2.0

package config

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
)

// redactConfig replaces, in c, the values that are credentials in plain text:
// every key that is not a secret reference, every credential-looking header
// literal (by name or by value), every base_url with user:password@ or a
// credential query parameter, and every name or identifier that is shaped like
// a secret (secretShaped: a header name, provider id, route name, alias or
// model). When base is given, a value that was already in base is left alone
// (it is not the proposal's doing and the proposer has seen it).
func redactConfig(c, base *Config) {
	known := baseStrings(base)
	// mask returns the marker for a name or identifier that is new and shaped
	// like a secret.
	mask := func(s string) string {
		if secretShaped(s) && !known[s] {
			return Redacted
		}
		return s
	}
	for i := range c.Providers {
		p := &c.Providers[i]
		var old *Provider
		if base != nil {
			old, _ = base.Provider(p.ID)
		}
		p.ID, p.Type, p.Category = mask(p.ID), mask(p.Type), mask(p.Category)
		for j, k := range p.Keys {
			if !validSecretRef(k) {
				p.Keys[j] = Redacted
			}
		}
		if credentialBaseURL(p.BaseURL) && (old == nil || old.BaseURL != p.BaseURL) {
			p.BaseURL = Redacted
		}
		if len(p.Headers) > 0 {
			out := make(map[string]string, len(p.Headers))
			for name, val := range p.Headers {
				if !validSecretRef(val) && credentialLooking(name, val) && (old == nil || !headerUnchanged(old, name, val)) {
					val = Redacted
				}
				out[mask(name)] = val
			}
			p.Headers = out
		}
	}
	for i := range c.Routes {
		r := &c.Routes[i]
		r.Name, r.Category, r.Strategy = mask(r.Name), mask(r.Category), mask(r.Strategy)
		for j := range r.Targets {
			r.Targets[j].Model = mask(r.Targets[j].Model)
			r.Targets[j].Provider = mask(r.Targets[j].Provider)
		}
	}
	d := &c.Defaults
	d.Chat, d.Search, d.Image, d.Video = mask(d.Chat), mask(d.Search), mask(d.Image), mask(d.Video)
	if len(c.Aliases) > 0 {
		out := make(map[string]string, len(c.Aliases))
		for name, to := range c.Aliases {
			out[mask(name)] = mask(to)
		}
		c.Aliases = out
	}
}

// baseStrings is the set of names and identifiers a config already uses.
func baseStrings(c *Config) map[string]bool {
	set := map[string]bool{}
	if c == nil {
		return set
	}
	for _, p := range c.Providers {
		set[p.ID], set[p.Type], set[p.Category] = true, true, true
		for h := range p.Headers {
			set[h] = true
		}
	}
	for _, r := range c.Routes {
		set[r.Name], set[r.Category], set[r.Strategy] = true, true, true
		for _, t := range r.Targets {
			set[t.Model], set[t.Provider] = true, true
		}
	}
	for a, to := range c.Aliases {
		set[a], set[to] = true, true
	}
	d := c.Defaults
	set[d.Chat], set[d.Search], set[d.Image], set[d.Video] = true, true, true, true
	return set
}

// RedactKeys returns a deep copy of c in which every key that is not a secret
// reference is replaced by Redacted, and nothing else is changed. A plaintext
// key can never be saved, so a GUI loses nothing by not seeing one. Header
// literals stay: the GUI saves the whole document and has to send them back.
func RedactKeys(c *Config) *Config {
	if c == nil {
		return nil
	}
	b, err := json.Marshal(c)
	if err != nil {
		return nil
	}
	var out Config
	if err := json.Unmarshal(b, &out); err != nil {
		return nil
	}
	for i := range out.Providers {
		for j, k := range out.Providers[i].Keys {
			if !validSecretRef(k) {
				out.Providers[i].Keys[j] = Redacted
			}
		}
	}
	return &out
}

// RedactedView returns a deep copy of c in which every credential-looking
// literal is replaced by Redacted: header values that look like credentials (by
// name or by value), base_url with user:password@, and any key that is not a
// secret reference. Config files only hold references, so this changes nothing
// in a clean config; it exists for the ones that do not. Use it for anything
// shown to an AI assistant.
func RedactedView(c *Config) *Config {
	if c == nil {
		return nil
	}
	b, err := json.Marshal(c)
	if err != nil {
		return nil
	}
	var out Config
	if err := json.Unmarshal(b, &out); err != nil {
		return nil
	}
	redactConfig(&out, nil)
	return &out
}

// ForAssistant returns a copy of the verdict that is safe to give to an AI
// assistant: no Doc (that is for the GUI, which needs it exact to save it), the
// values in Changes and Patch redacted the way RedactedView does, including
// literals that were already on disk, and a last pass over every string in the
// copy that replaces anything shaped like a credential (scrubString).
func (v *Verdict) ForAssistant() *Verdict {
	out := v.redacted(true)
	if out == nil {
		return nil
	}
	out.Doc = nil
	for i := range out.Problems {
		out.Problems[i] = scrubProblem(out.Problems[i])
	}
	for i := range out.Warnings {
		out.Warnings[i] = scrubProblem(out.Warnings[i])
	}
	for i, c := range out.Changes {
		c.Path = scrubString(c.Path)
		c.Before, c.After = scrubValue(c.Before), scrubValue(c.After)
		out.Changes[i] = c
	}
	for i, op := range out.Patch {
		op.Path, op.From = scrubString(op.Path), scrubString(op.From)
		if val, ok := decodeLoose(op.Value); ok && len(op.Value) > 0 {
			if b, err := json.Marshal(scrubValue(val)); err == nil {
				op.Value = b
			}
		}
		out.Patch[i] = op
	}
	return out
}

// ForGUI returns a copy of the verdict for the GUI: the exact document, changes
// and patch, except that a key that is not a secret reference (one that a
// hand-written file can hold; it can never be saved) is replaced by Redacted.
func (v *Verdict) ForGUI() *Verdict {
	out := v.redacted(false)
	if out == nil {
		return nil
	}
	out.Doc = RedactKeys(v.Doc)
	return out
}

// redacted copies the verdict with Changes and Patch redacted: keys only, or
// (all) every credential-looking literal. Doc is not copied.
func (v *Verdict) redacted(all bool) *Verdict {
	if v == nil {
		return nil
	}
	out := &Verdict{
		Valid:    v.Valid,
		Problems: append([]Problem(nil), v.Problems...),
		Warnings: append([]Problem(nil), v.Warnings...),
	}
	for _, c := range v.Changes {
		kind, name := changeContext(c.Path)
		c.Before = redactAt(c.Before, kind, name, all)
		c.After = redactAt(c.After, kind, name, all)
		out.Changes = append(out.Changes, c)
	}
	for _, op := range v.Patch {
		if len(op.Value) > 0 {
			kind, name := pointerContext(op.Path)
			if val, ok := decodeLoose(op.Value); ok {
				if b, err := json.Marshal(redactAt(val, kind, name, all)); err == nil {
					op.Value = b
				}
			}
		}
		out.Patch = append(out.Patch, op)
	}
	out.normalize()
	return out
}

var (
	headerPath = regexp.MustCompile(`\.headers\.(.+)$`)
	keyPath    = regexp.MustCompile(`\.keys(\[\d+\])?$`)
)

// changeContext says what a Change path points at: a single header (kind
// "header" with its name), a key or list of keys, a headers map, a base_url, or
// something else (a whole provider, a list of providers, ...).
func changeContext(path string) (kind, name string) {
	switch {
	case headerPath.MatchString(path):
		return "header", headerPath.FindStringSubmatch(path)[1]
	case keyPath.MatchString(path):
		return "keys", ""
	case strings.HasSuffix(path, ".headers"):
		return "headers", ""
	case strings.HasSuffix(path, ".base_url"):
		return "base_url", ""
	}
	return "", ""
}

// pointerContext is changeContext for a JSON Pointer.
func pointerContext(ptr string) (kind, name string) {
	if ptr == "" {
		return "", ""
	}
	toks := strings.Split(ptr[1:], "/")
	for i, t := range toks {
		toks[i] = strings.NewReplacer("~1", "/", "~0", "~").Replace(t)
	}
	n := len(toks)
	switch {
	case n >= 2 && toks[n-2] == "headers":
		return "header", toks[n-1]
	case n >= 2 && toks[n-2] == "keys":
		return "keys", ""
	case toks[n-1] == "keys", toks[n-1] == "headers", toks[n-1] == "base_url":
		return toks[n-1], ""
	}
	return "", ""
}

func decodeLoose(raw []byte) (any, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, false
	}
	return v, true
}

// redactAt redacts a value found at a place of the given kind. With all false
// only keys are redacted.
func redactAt(v any, kind, name string, all bool) any {
	if kind == "header" {
		if s, ok := v.(string); ok && all && !validSecretRef(s) && credentialLooking(name, s) {
			return Redacted
		}
		return v
	}
	return redactTree(v, kind, all)
}

// redactTree returns v with credential-looking literals replaced; ctx is the
// name of the member v is the value of. Containers are copied, never changed.
func redactTree(v any, ctx string, all bool) any {
	switch x := v.(type) {
	case string:
		switch {
		case ctx == "keys" && !validSecretRef(x):
			return Redacted
		case all && ctx == "base_url" && credentialBaseURL(x):
			return Redacted
		}
		return x
	case []any:
		child := ""
		if ctx == "keys" {
			child = ctx
		}
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = redactTree(e, child, all)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			if s, ok := e.(string); ok && ctx == "headers" {
				if all && !validSecretRef(s) && credentialLooking(k, s) {
					out[k] = Redacted
				} else {
					out[k] = s
				}
				continue
			}
			out[k] = redactTree(e, k, all)
		}
		return out
	}
	return v
}

var (
	bearerText = regexp.MustCompile(`(?i)\bbearer\s+\S+`)
	// prefixedText matches a credential by the prefixes of common API keys and
	// tokens anywhere in a string (credentialValue only looks at the start).
	prefixedText = regexp.MustCompile(`(^|[^A-Za-z0-9])(?:sk|pk|rk|ghp|xox[a-z]|AIza)[-_A-Za-z0-9]{16,}`)
)

// scrubString replaces anything in s that is shaped like a credential with
// Redacted. It is the last line of defence for text that quotes input.
func scrubString(s string) string {
	s = bearerText.ReplaceAllString(s, Redacted)
	return prefixedText.ReplaceAllString(s, "${1}"+Redacted)
}

func scrubProblem(p Problem) Problem {
	p.Path, p.Message = scrubString(p.Path), scrubString(p.Message)
	return p
}

// scrubValue applies scrubString to every string, and every object key, in a
// decoded JSON value.
func scrubValue(v any) any {
	switch x := v.(type) {
	case string:
		return scrubString(x)
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = scrubValue(e)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			out[scrubString(k)] = scrubValue(e)
		}
		return out
	}
	return v
}
