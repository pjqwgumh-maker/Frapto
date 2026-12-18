// SPDX-License-Identifier: Apache-2.0
package router

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

func resolveConfig() *config.Config {
	return &config.Config{
		Providers: []config.Provider{{ID: "a", Type: "fake"}, {ID: "b", Type: "fake"}, {ID: "c", Type: "fake"}},
		Routes: []config.Route{
			{Name: "main", Targets: []config.Target{{Model: "a/m"}, {Model: "b/m"}}},
			{Name: "alt", Targets: []config.Target{{Model: "c/m"}}},
		},
		Defaults: config.Defaults{Chat: "main"},
		Aliases:  map[string]string{"fast": "alt", "direct": "c/m", "loop": "fast"},
	}
}

func TestResolve(t *testing.T) {
	main := []config.Target{{Model: "a/m"}, {Model: "b/m"}}
	alt := []config.Target{{Model: "c/m"}}
	cases := []struct {
		model    string
		route    string
		targets  []config.Target
		fallback bool
		err      error
	}{
		{"", "main", main, true, nil},
		{"frapto/auto", "main", main, true, nil},
		{"route:alt", "alt", alt, true, nil},
		{"route:nope", "", nil, false, ErrUnknownModel},
		{"fast", "alt", alt, true, nil},
		{"direct", "", alt, false, nil},
		{"loop", "", nil, false, ErrUnknownModel}, // aliases expand one level only
		{"alt", "alt", alt, true, nil},
		{"c/m", "", alt, false, nil},
		{"a/other", "", []config.Target{{Model: "a/other"}}, false, nil},
		{"c/m!fallback", "", []config.Target{{Model: "c/m"}, {Model: "a/m"}, {Model: "b/m"}}, true, nil},
		{"a/m!fallback", "", main, true, nil},
		{"zz/m", "", nil, false, ErrUnknownModel},
		{"nope", "", nil, false, ErrUnknownModel},
	}
	for _, tc := range cases {
		t.Run(tc.model, func(t *testing.T) {
			res, err := Resolve(resolveConfig(), tc.model)
			if tc.err != nil {
				require.ErrorIs(t, err, tc.err)
				return
			}
			require.NoError(t, err)
			if tc.route == "" {
				require.Nil(t, res.Route)
			} else {
				require.NotNil(t, res.Route)
				require.Equal(t, tc.route, res.Route.Name)
			}
			require.Equal(t, tc.targets, res.Targets)
			require.Equal(t, tc.fallback, res.AllowFallback)
		})
	}
}

func TestResolveNoDefault(t *testing.T) {
	c := resolveConfig()
	c.Defaults.Chat = ""
	_, err := Resolve(c, "")
	require.ErrorIs(t, err, ErrUnknownModel)
}
