// SPDX-License-Identifier: Apache-2.0

package config

import (
	"encoding/json"

	"github.com/invopop/jsonschema"
)

// Schema returns the JSON Schema of Config, indented by two spaces.
func Schema() ([]byte, error) {
	r := &jsonschema.Reflector{
		FieldNameTag:   "toml",
		DoNotReference: false,
	}
	s := r.Reflect(&Config{})
	s.ID = "https://github.com/pjqwgumh-maker/frapto/spec/config.schema.json"
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}
