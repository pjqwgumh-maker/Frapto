// SPDX-License-Identifier: Apache-2.0
package gemini

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestSanitizeSchemaRemovesUnsupported(t *testing.T) {
	in := `{
		"$schema": "http://json-schema.org/draft-07/schema#",
		"$defs": {"x": {"type": "string"}},
		"type": "object", "title": "T", "description": "d", "additionalProperties": false,
		"properties": {
			"pattern": {"type": "string", "pattern": "^a", "format": "date-time", "examples": ["a"]},
			"n": {"type": "number", "exclusiveMinimum": 0, "minimum": 1, "maximum": 9, "multipleOf": 2},
			"tags": {"type": "array", "items": {"type": "string", "enum": ["a", "b"], "default": "a"}, "minItems": 1, "maxItems": 3, "uniqueItems": true},
			"ref": {"$ref": "#/$defs/x"},
			"opt": {"type": ["string", "null"]},
			"u": {"anyOf": [{"type": "string", "minLength": 1}, {"type": "integer", "nullable": true}]},
			"multi": {"type": ["string", "integer", "null"]},
			"listWins": {"type": ["string"], "nullable": true},
			"s": {"type": "string", "minLength": 1, "maxLength": 5}
		},
		"required": ["pattern"], "propertyOrdering": ["pattern", "n"]
	}`
	out, err := SanitizeSchema(json.RawMessage(in))
	require.NoError(t, err)
	require.JSONEq(t, `{
		"type": "object", "title": "T", "description": "d",
		"properties": {
			"pattern": {"type": "string", "pattern": "^a", "format": "date-time"},
			"n": {"type": "number", "minimum": 1, "maximum": 9},
			"tags": {"type": "array", "items": {"type": "string", "enum": ["a", "b"]}, "minItems": 1, "maxItems": 3},
			"ref": {},
			"opt": {"type": "string", "nullable": true},
			"u": {"anyOf": [{"type": "string", "minLength": 1}, {"type": "integer", "nullable": true}]},
			"multi": {"anyOf": [{"type": "string"}, {"type": "integer"}], "nullable": true},
			"listWins": {"type": "string"},
			"s": {"type": "string", "minLength": 1, "maxLength": 5}
		},
		"required": ["pattern"], "propertyOrdering": ["pattern", "n"]
	}`, string(out))
}

func TestSanitizeSchemaRejectsInvalid(t *testing.T) {
	_, err := SanitizeSchema(json.RawMessage(`[1]`))
	require.Error(t, err)
}
