// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

func recEnv(t *testing.T, scripts map[string][]string) (*env, *store.Store, *store.Recorder) {
	t.Helper()
	e, st, rec, _ := recEnvPath(t, scripts)
	return e, st, rec
}

func recEnvPath(t *testing.T, scripts map[string][]string) (*env, *store.Store, *store.Recorder, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "relay.db")
	st, err := store.Open(path)
	require.NoError(t, err)
	t.Cleanup(func() { _ = st.Close() })
	rec := store.NewRecorder(st, slog.New(slog.DiscardHandler))
	return newEnvRec(t, scripts, nil, rec), st, rec, path
}

func TestServerRecordsRequest(t *testing.T) {
	e, st, rec, path := recEnvPath(t, map[string][]string{"a": {"429"}, "b": {"ok"}})
	const secretPrompt = "tell me the launch codes please"
	body := strings.NewReader(`{"model":"route:fast","messages":[{"role":"user","content":"` + secretPrompt + `"}]}`)
	resp := e.do(t, "POST", "/v1/chat/completions", body, map[string]string{"User-Agent": "recorder-test/1.0"})
	require.Equal(t, 200, resp.StatusCode)
	_, _ = io.Copy(io.Discard, resp.Body)
	require.NoError(t, rec.Close())

	got, err := st.ListRequests(context.Background(), store.RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 1)
	r := got[0]
	require.Equal(t, resp.Header.Get("X-Frapto-Request-Id"), r.ID)
	require.Equal(t, "recorder-test/1.0", r.Client)
	require.Equal(t, "fast", r.Route)
	require.Equal(t, "b/m", r.Target)
	require.Equal(t, 200, r.Status)
	require.Equal(t, 1, r.PromptTokens)
	require.Equal(t, 4, r.CompletionTokens)
	require.False(t, r.UsageEstimated)
	require.Len(t, r.Attempts, 2)
	require.Equal(t, "a/m", r.Attempts[0].Target)
	require.Equal(t, "rate_limited", r.Attempts[0].Class)
	require.Equal(t, "b/m", r.Attempts[1].Target)
	require.Empty(t, r.Attempts[1].Class)

	// No prompt text anywhere in the database.
	require.NoError(t, st.Close())
	for _, suffix := range []string{"", "-wal"} {
		raw, err := os.ReadFile(path + suffix)
		if os.IsNotExist(err) {
			continue
		}
		require.NoError(t, err)
		require.NotContains(t, string(raw), secretPrompt)
	}
	st, err = store.Open(path)
	require.NoError(t, err)
	defer func() { _ = st.Close() }()

	rows, err := st.UsageDaily(context.Background(), time.Now().Add(-48*time.Hour))
	require.NoError(t, err)
	require.Len(t, rows, 1)
	require.Equal(t, "b", rows[0].Provider)
	require.Equal(t, "m", rows[0].Model)
}

func TestServerRecordsStreamWithEstimatedUsage(t *testing.T) {
	e, st, rec := recEnv(t, nil)
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", true), nil)
	require.Equal(t, 200, resp.StatusCode)
	_, _ = io.Copy(io.Discard, resp.Body)
	require.NoError(t, rec.Close())
	got, err := st.ListRequests(context.Background(), store.RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, "a/m", got[0].Target)
	require.True(t, got[0].UsageEstimated)
	require.Positive(t, got[0].CompletionTokens)
}

func TestServerRecordsFailure(t *testing.T) {
	e, st, rec := recEnv(t, map[string][]string{"a": {"500"}, "b": {"500"}})
	resp := e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false), nil)
	require.Equal(t, 503, resp.StatusCode)
	require.NoError(t, rec.Close())
	got, err := st.ListRequests(context.Background(), store.RequestFilter{ErrorsOnly: true})
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, 503, got[0].Status)
	require.Equal(t, "all_targets_failed", got[0].Class)
	require.Equal(t, "fast", got[0].Route)
	require.Len(t, got[0].Attempts, 2)
}

func TestUsageScanKeepsLastUsage(t *testing.T) {
	var u usageScan
	u.observe([]byte(`{"choices":[{"delta":{"content":"hello"}}]}`))
	u.observe([]byte(`{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}`))
	u.observe([]byte(`{"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":9}}`))
	u.observe([]byte(`{"choices":[],"usage":null}`))
	require.Equal(t, &ir.Usage{PromptTokens: 7, CompletionTokens: 9}, u.usage)
}
