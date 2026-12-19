// SPDX-License-Identifier: Apache-2.0
package server

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// The tool endpoints take small JSON bodies: anything over 256 KiB is refused
// with 413 before it is parsed in full.
func TestToolBodyLimit413(t *testing.T) {
	big := strings.Repeat("a", 300<<10)
	te := newToolsEnv(t, nil, nil)
	ve := newVideoEnv(t, nil, nil, nil)
	for _, c := range []struct {
		name string
		e    *env
		path string
		body string
	}{
		{"search", te.env, "/frapto/v1/search", `{"query":"` + big + `"}`},
		{"images", te.env, "/v1/images/generations", `{"prompt":"` + big + `"}`},
		{"videos", ve.env, "/frapto/v1/videos", `{"prompt":"` + big + `"}`},
		{"estimate", ve.env, "/frapto/v1/videos:estimate", `{"prompt":"` + big + `"}`},
	} {
		resp := postJSON(t, c.e, c.path, c.body)
		require.Equal(t, 413, resp.StatusCode, c.name)
		require.Equal(t, "request_too_large", errType(t, resp), c.name)
	}
	// a body just under the limit still reaches validation
	resp := postJSON(t, te.env, "/frapto/v1/search", `{"query":"`+strings.Repeat("a", 200<<10)+`"}`)
	require.Equal(t, 400, resp.StatusCode)
	require.Equal(t, "invalid_request", errType(t, resp))
}
