// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// listAdapter lists models by a function of the key it is given.
type listAdapter struct {
	fn func(key string) ([]string, error)
}

func (listAdapter) Chat(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (*ir.ChatResponse, error) {
	return nil, errors.New("not used")
}

func (listAdapter) ChatStream(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (ir.ChunkStream, error) {
	return nil, errors.New("not used")
}

func (a listAdapter) ListModels(_ context.Context, _ *config.Provider, key secrets.Secret) ([]string, error) {
	return a.fn(key.Value)
}

// noList is a chat adapter that cannot list models.
type noList struct{}

func (noList) Chat(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (*ir.ChatResponse, error) {
	return nil, errors.New("not used")
}

func (noList) ChatStream(context.Context, chat.Target, secrets.Secret, ir.ChatRequest) (ir.ChunkStream, error) {
	return nil, errors.New("not used")
}

// TestCheckProviderWording pins what doctor prints for each outcome of the
// shared probe; the wording is the same as before doctor used the probe.
func TestCheckProviderWording(t *testing.T) {
	env := map[string]string{"GOOD": "good", "BAD": "bad", "OTHER": "other"}
	reg := chat.NewRegistry()
	reg.Register("ok-chat", listAdapter{fn: func(string) ([]string, error) { return []string{"a", "b", "c"}, nil }})
	reg.Register("by-key", listAdapter{fn: func(k string) ([]string, error) {
		switch k {
		case "bad":
			return nil, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401, Message: "sk-NOPE https://x.example"}
		case "other":
			return nil, &chat.UpstreamError{Class: chat.ClassTimeout}
		}
		return []string{"m"}, nil
	}})
	reg.Register("broken", listAdapter{fn: func(string) ([]string, error) { return nil, errors.New("dial https://secret.example failed") }})
	reg.Register("no-list", noList{})
	pr := probe.NewProber(reg, &secrets.Resolver{Env: func(k string) string { return env[k] }})

	tests := []struct {
		name   string
		p      config.Provider
		status string
		detail string
	}{
		{"models", config.Provider{ID: "p", Type: "ok-chat", Keys: []string{"env:GOOD"}}, checkOK, "3 models"},
		{"keyless chat", config.Provider{ID: "p", Type: "ok-chat"}, checkOK, "3 models"},
		{"key not found", config.Provider{ID: "p", Type: "ok-chat", Keys: []string{"env:MISSING"}}, checkFail, "key MISSING not found"},
		{"file key not found shows the whole name", config.Provider{ID: "p", Type: "ok-chat", Keys: []string{"file:/nonexistent/dir/k.txt"}}, checkFail, "key /nonexistent/dir/k.txt not found"},
		{"invalid ref", config.Provider{ID: "p", Type: "ok-chat", Keys: []string{"plain"}}, checkFail, "invalid key reference"},
		{"header", config.Provider{ID: "p", Type: "ok-chat", Keys: []string{"env:GOOD"}, Headers: map[string]string{"X-Org": "env:NOPE"}}, checkFail, "a header secret could not be resolved"},
		{"auth with status", config.Provider{ID: "p", Type: "by-key", Keys: []string{"env:BAD"}}, checkFail, "auth (HTTP 401)"},
		{"class without status", config.Provider{ID: "p", Type: "by-key", Keys: []string{"env:OTHER"}}, checkFail, "timeout"},
		{"not an upstream error", config.Provider{ID: "p", Type: "broken"}, checkFail, "unreachable"},
		{"adapter cannot list", config.Provider{ID: "p", Type: "no-list", Keys: []string{"env:GOOD"}}, checkWarn, "cannot check (adapter does not list models)"},
		{"unknown type is not listable either", config.Provider{ID: "p", Type: "nothing", Keys: []string{"env:GOOD"}}, checkWarn, "cannot check (adapter does not list models)"},
		// every key counts: a provider is not fine because its first key is
		{"second key bad", config.Provider{ID: "p", Type: "by-key", Keys: []string{"env:GOOD", "env:BAD"}}, checkFail, "auth (HTTP 401)"},
		{"second key missing", config.Provider{ID: "p", Type: "by-key", Keys: []string{"env:GOOD", "env:MISSING"}}, checkFail, "key MISSING not found"},
		{"all keys good", config.Provider{ID: "p", Type: "by-key", Keys: []string{"env:GOOD", "env:GOOD"}}, checkOK, "1 models"},
		// tool providers: keys only, never contacted
		{"tool keys resolve", config.Provider{ID: "p", Type: "tavily", Category: "search", Keys: []string{"env:GOOD", "env:OTHER"}}, checkOK, "2 key(s) resolve (the provider is not contacted)"},
		{"tool key missing", config.Provider{ID: "p", Type: "tavily", Category: "search", Keys: []string{"env:GOOD", "env:MISSING"}}, checkFail, "key MISSING not found"},
		{"tool invalid ref", config.Provider{ID: "p", Type: "tavily", Category: "search", Keys: []string{"plain"}}, checkFail, "invalid key reference"},
		{"tool without key", config.Provider{ID: "p", Type: "tavily", Category: "search"}, checkWarn, "no key configured"},
		{"fake tool without key", config.Provider{ID: "p", Type: "fake", Category: "image"}, checkOK, "no key needed"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := checkProvider(context.Background(), pr, &tc.p)
			require.Equal(t, check{Name: "provider p", Status: tc.status, Detail: tc.detail}, got)
		})
	}
}
