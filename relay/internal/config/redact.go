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
// literal (by name or by value) and every base_url with user:password@. When
// base is given, a value that was already in base is left alone (it is not
// the proposal's doing and the proposer has seen it).
func redactConfig(c, base *Config) {
	for i := range c.Providers {
		p := &c.Providers[i]
		var old *Provider
		if base != nil {
			old, _ = base.Provider(p.ID)
		}
		for j, k := range p.Keys {
			if !validSecretRef(k) {
				p.Keys[j] = Redacted
			}
		}
		if hasUserinfo(p.BaseURL) && (old == nil || old.BaseURL != p.BaseURL) {
			p.BaseURL = Redacted
		}
		for name, val := range p.Headers {
			if validSecretRef(val) || !credentialLooking(name, val) {
				continue
			}
			if old != nil && headerUnchanged(old, name, val) {
				continue
			}
			p.Headers[name] = Redacted
		}
	}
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
// assistant: no Doc (that is for the GUI, which needs it exact to save it), and
// the values in Changes and Patch redacted the way RedactedView does, including
// literals that were already on disk. Problems and Warnings never hold values.
func (v *Verdict) ForAssistant() *Verdict {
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
		c.Before = redactAt(c.Before, kind, name)
		c.After = redactAt(c.After, kind, name)
		out.Changes = append(out.Changes, c)
	}
	for _, op := range v.Patch {
		if len(op.Value) > 0 {
			kind, name := pointerContext(op.Path)
			if val, ok := decodeLoose(op.Value); ok {
				if b, err := json.Marshal(redactAt(val, kind, name)); err == nil {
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

// redactAt redacts a value found at a place of the given kind.
func redactAt(v any, kind, name string) any {
	if kind == "header" {
		if s, ok := v.(string); ok && !validSecretRef(s) && credentialLooking(name, s) {
			return Redacted
		}
		return v
	}
	return redactTree(v, kind)
}

// redactTree returns v with credential-looking literals replaced; ctx is the
// name of the member v is the value of. Containers are copied, never changed.
func redactTree(v any, ctx string) any {
	switch x := v.(type) {
	case string:
		switch {
		case ctx == "keys" && !validSecretRef(x):
			return Redacted
		case ctx == "base_url" && hasUserinfo(x):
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
			out[i] = redactTree(e, child)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, e := range x {
			if s, ok := e.(string); ok && ctx == "headers" {
				if !validSecretRef(s) && credentialLooking(k, s) {
					out[k] = Redacted
				} else {
					out[k] = s
				}
				continue
			}
			out[k] = redactTree(e, k)
		}
		return out
	}
	return v
}
