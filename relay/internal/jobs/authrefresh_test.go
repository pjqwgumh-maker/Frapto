// SPDX-License-Identifier: Apache-2.0
package jobs

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// authPoll wraps the fake video adapter. A poll made with the key value
// rejectKey gets a 401; the first poll (n == 1) is delegated and then calls
// afterFirst. keys records the key value of every poll.
type authPoll struct {
	*toolfake.VideoAdapter
	rejectKey  string
	afterFirst func()

	mu   sync.Mutex
	keys []string
}

func (a *authPoll) Poll(ctx context.Context, t chat.Target, key secrets.Secret, id string) (tool.VideoStatus, error) {
	a.mu.Lock()
	a.keys = append(a.keys, key.Value)
	n := len(a.keys)
	reject := a.rejectKey
	a.mu.Unlock()
	if reject != "" && key.Value == reject {
		return tool.VideoStatus{}, &chat.UpstreamError{Class: chat.ClassAuth, Status: 401, Message: "bad key " + key.Value}
	}
	st, err := a.VideoAdapter.Poll(ctx, t, key, id)
	if n == 1 && a.afterFirst != nil {
		a.afterFirst()
	}
	return st, err
}

func (a *authPoll) seen() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.keys...)
}

func TestRotatedKeyIsRefreshedAfterAuthPoll(t *testing.T) {
	var cur atomic.Value
	cur.Store("old-key")
	var ap *authPoll
	e := newEnv(t, envOpt{
		envFn: func(string) string { return cur.Load().(string) },
		polls: map[string][]string{"v1": {"running:0.5", "succeeded"}},
		video: func(f *toolfake.VideoAdapter) tool.VideoAdapter {
			ap = &authPoll{VideoAdapter: f}
			return ap
		},
	})
	// the first poll succeeds with the old key; then the key is rotated, which
	// makes the old key (cached by the poller) stop working
	ap.afterFirst = func() {
		cur.Store("new-key")
		ap.mu.Lock()
		ap.rejectKey = "old-key"
		ap.mu.Unlock()
	}
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateSucceeded)
	require.NotEmpty(t, j.FileID)
	require.Equal(t, []string{"old-key", "old-key", "new-key"}, ap.seen(), "old key, rejected, then the re-resolved key")
	require.Equal(t, 1, e.fake.Submits("v1")+e.fake.Submits("v2"))
	require.NotContains(t, e.logs.String(), "old-key")
	require.NotContains(t, e.logs.String(), "new-key")
}

func TestPersistentAuthFailsAfterExactlyOneRefresh(t *testing.T) {
	var ap *authPoll
	e := newEnv(t, envOpt{
		video: func(f *toolfake.VideoAdapter) tool.VideoAdapter {
			ap = &authPoll{VideoAdapter: f, rejectKey: keyValue}
			return ap
		},
	})
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, "auth", j.ErrClass)
	require.NotContains(t, j.ErrMessage, keyValue)
	require.Len(t, ap.seen(), 2, "one poll plus exactly one refresh retry")
	require.Equal(t, 1, e.fake.Submits("v1")+e.fake.Submits("v2"))
}

func TestAuthWithKeyGoneAfterRotationFailsWithAuth(t *testing.T) {
	var cur atomic.Value
	cur.Store("old-key")
	var ap *authPoll
	e := newEnv(t, envOpt{
		envFn: func(string) string { return cur.Load().(string) },
		polls: map[string][]string{"v1": {"running:0.5"}},
		video: func(f *toolfake.VideoAdapter) tool.VideoAdapter {
			ap = &authPoll{VideoAdapter: f}
			return ap
		},
	})
	ap.afterFirst = func() {
		cur.Store("") // the secret was removed
		ap.mu.Lock()
		ap.rejectKey = "old-key"
		ap.mu.Unlock()
	}
	require.NoError(t, e.m.Start(context.Background()))
	r := submit(t, e)
	j := e.waitState(t, r.Job.ID, tool.StateFailed)
	require.Equal(t, "auth", j.ErrClass)
	require.Equal(t, []string{"old-key", "old-key"}, ap.seen(), "no poll without a key")
}
