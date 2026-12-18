// SPDX-License-Identifier: Apache-2.0
package ir

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestChatRequestPreservesUnknownFields(t *testing.T) {
	var r ChatRequest
	require.NoError(t, json.Unmarshal([]byte(`{"model":"a","messages":[],"temperature":0.2,"foo":{"x":1}}`), &r))
	out, err := json.Marshal(r.WithModel("b"))
	require.NoError(t, err)
	s := string(out)
	require.Contains(t, s, `"temperature":0.2`)
	require.Contains(t, s, `"foo":{"x":1}`)
	require.Contains(t, s, `"model":"b"`)
	require.Equal(t, "a", r.Model)
}
