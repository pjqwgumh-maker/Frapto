// SPDX-License-Identifier: Apache-2.0
package fake

import (
	"context"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

func target(script ...string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "a", Type: "fake", Fake: &config.FakeSpec{Script: script}}, Model: "m"}
}

func policy(ttft time.Duration) config.Policy {
	return config.Policy{TTFTTimeout: config.Duration{Duration: ttft}}
}

func TestFakeScriptSequence(t *testing.T) {
	a := New(policy(time.Second))
	tg := target("429:5", "ok")
	_, err := a.Chat(context.Background(), tg, secrets.Secret{}, ir.ChatRequest{Model: "m"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassRateLimited, ue.Class)
	require.Equal(t, "5", ue.RetryAfter)
	for i := 0; i < 2; i++ {
		resp, err := a.Chat(context.Background(), tg, secrets.Secret{}, ir.ChatRequest{Model: "m"})
		require.NoError(t, err)
		require.Contains(t, string(resp.Raw), "fake response from m")
	}
	require.Equal(t, 3, a.Calls("a"))
}

func TestFakeStreamOK(t *testing.T) {
	a := New(policy(time.Second))
	s, err := a.ChatStream(context.Background(), target("ok"), secrets.Secret{}, ir.ChatRequest{Model: "m", Stream: true})
	require.NoError(t, err)
	defer func() { require.NoError(t, s.Close()) }()
	n := 0
	for {
		_, err := s.Next(context.Background())
		if errors.Is(err, io.EOF) {
			break
		}
		require.NoError(t, err)
		n++
	}
	require.Equal(t, 3, n)
}

func TestFakeStreamDrop(t *testing.T) {
	a := New(policy(time.Second))
	s, err := a.ChatStream(context.Background(), target("drop:2"), secrets.Secret{}, ir.ChatRequest{Model: "m", Stream: true})
	require.NoError(t, err)
	defer func() { require.NoError(t, s.Close()) }()
	for i := 0; i < 2; i++ {
		_, err := s.Next(context.Background())
		require.NoError(t, err)
	}
	_, err = s.Next(context.Background())
	require.Error(t, err)
	require.NotErrorIs(t, err, io.EOF)

	_, err = a.ChatStream(context.Background(), target("drop:0"), secrets.Secret{}, ir.ChatRequest{Model: "m", Stream: true})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
}

func TestFakeStreamTTFT(t *testing.T) {
	a := New(policy(50 * time.Millisecond))
	_, err := a.ChatStream(context.Background(), target("ttft:1s"), secrets.Secret{}, ir.ChatRequest{Model: "m", Stream: true})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassTimeout, ue.Class)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = New(policy(time.Second)).ChatStream(ctx, target("ttft:500ms"), secrets.Secret{}, ir.ChatRequest{Model: "m", Stream: true})
	require.ErrorIs(t, err, context.Canceled)
}
