// SPDX-License-Identifier: Apache-2.0
package gemini

import (
	"encoding/json"
	"errors"
)

// supportedSchemaKeywords lists the JSON Schema keywords Gemini's function
// declarations accept. SanitizeSchema keeps only these and removes every other
// keyword ($schema, additionalProperties, $ref, $defs, default, examples,
// exclusiveMinimum, ...) recursively. An allow-list is used instead of
// the plan's remove-list so that unknown keywords can never reach Gemini, which
// rejects the whole request on any keyword it does not know.
var supportedSchemaKeywords = map[string]bool{
	"type": true, "format": true, "description": true, "nullable": true,
	"enum": true, "properties": true, "required": true, "items": true,
	"minItems": true, "maxItems": true, "minimum": true, "maximum": true,
	"anyOf": true, "propertyOrdering": true, "title": true,
	"minLength": true, "maxLength": true, "pattern": true,
}

// SanitizeSchema returns s without the JSON Schema keywords Gemini does not
// accept. A type list such as ["string","null"] becomes "string" with
// nullable: true; several non-null types become an anyOf with one schema per
// type. A type list decides nullable, overriding an explicit nullable.
func SanitizeSchema(s json.RawMessage) (json.RawMessage, error) {
	var v any
	if err := json.Unmarshal(s, &v); err != nil {
		return nil, errors.New("invalid tool parameters schema")
	}
	obj, ok := v.(map[string]any)
	if !ok {
		return nil, errors.New("tool parameters schema must be an object")
	}
	return json.Marshal(sanitize(obj))
}

func sanitize(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		if !supportedSchemaKeywords[k] {
			continue
		}
		switch k {
		case "properties":
			props, ok := v.(map[string]any)
			if !ok {
				continue
			}
			clean := make(map[string]any, len(props))
			for name, p := range props {
				if ps, ok := p.(map[string]any); ok {
					clean[name] = sanitize(ps)
				}
			}
			out[k] = clean
		case "items":
			if is, ok := v.(map[string]any); ok {
				out[k] = sanitize(is)
			}
		case "anyOf":
			list, ok := v.([]any)
			if !ok {
				continue
			}
			clean := make([]any, 0, len(list))
			for _, e := range list {
				if es, ok := e.(map[string]any); ok {
					clean = append(clean, sanitize(es))
				}
			}
			out[k] = clean
		case "type":
			if _, isList := v.([]any); !isList {
				out[k] = v
			}
		default:
			out[k] = v
		}
	}
	if types, ok := in["type"].([]any); ok {
		applyTypeList(out, types)
	}
	return out
}

// applyTypeList rewrites a JSON Schema type list into Gemini's single type,
// nullable and anyOf.
func applyTypeList(out map[string]any, types []any) {
	var rest []any
	nullable := false
	for _, t := range types {
		if t == "null" {
			nullable = true
		} else {
			rest = append(rest, t)
		}
	}
	delete(out, "nullable")
	if nullable {
		out["nullable"] = true
	}
	switch len(rest) {
	case 0:
	case 1:
		out["type"] = rest[0]
	default:
		alts := make([]any, 0, len(rest))
		for _, t := range rest {
			alts = append(alts, map[string]any{"type": t})
		}
		out["anyOf"] = alts
	}
}
