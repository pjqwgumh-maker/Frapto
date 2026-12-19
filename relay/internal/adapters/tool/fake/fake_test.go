// SPDX-License-Identifier: Apache-2.0

package fake

import (
	"context"
	"io"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

func target(script, poll []string) chat.Target {
	return chat.Target{Provider: &config.Provider{ID: "p", Type: "fake", Fake: &config.FakeSpec{Script: script, PollScript: poll}}, Model: "m"}
}

func TestFakeSearchScript(t *testing.T) {
	a := NewSearch()
	tg := target([]string{"429", "ok"}, nil)
	_, err := a.Search(context.Background(), tg, secrets.Secret{}, tool.SearchRequest{Query: "secret query"})
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassRateLimited, ue.Class)
	res, err := a.Search(context.Background(), tg, secrets.Secret{}, tool.SearchRequest{Query: "secret query"})
	require.NoError(t, err)
	require.Len(t, res, 3)
	require.Equal(t, "fake result 1", res[0].Title)
	require.Equal(t, "https://example.invalid/1", res[0].URL)
	for _, r := range res {
		require.NotContains(t, r.Title+r.URL+r.Snippet, "secret")
	}
	require.Equal(t, 2, a.Calls("p"))
}

func TestFakeImageN(t *testing.T) {
	a := NewImage()
	resp, err := a.Generate(context.Background(), target(nil, nil), secrets.Secret{}, tool.ImageRequest{Prompt: "x", N: 3})
	require.NoError(t, err)
	require.Len(t, resp.Images, 3)
	for _, im := range resp.Images {
		require.Equal(t, "image/png", im.MIME)
		require.Equal(t, []byte("\x89PNG\r\n\x1a\n"), im.Data[:8])
	}
	require.NotEqual(t, resp.Images[0].Data, resp.Images[1].Data)
}

func TestFakeVideoPollScript(t *testing.T) {
	a := NewVideo()
	tg := target(nil, []string{"queued", "running:0.5", "succeeded"})
	var states []string
	var prog []float64
	for i := 0; i < 4; i++ {
		st, err := a.Poll(context.Background(), tg, secrets.Secret{}, "id")
		require.NoError(t, err)
		states = append(states, st.State)
		prog = append(prog, st.Progress)
	}
	require.Equal(t, []string{"queued", "running", "succeeded", "succeeded"}, states)
	require.InDelta(t, 0.5, prog[1], 1e-9)

	st, err := NewVideo().Poll(context.Background(), target(nil, []string{"failed"}), secrets.Secret{}, "id")
	require.NoError(t, err)
	require.Equal(t, tool.StateFailed, st.State)
	require.NotNil(t, st.Err)

	_, err = NewVideo().Poll(context.Background(), target(nil, []string{"500"}), secrets.Secret{}, "id")
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.Equal(t, chat.ClassServer, ue.Class)
}

func TestFakeVideoCountsSubmits(t *testing.T) {
	a := NewVideo()
	tg := target([]string{"500", "ok"}, nil)
	_, err := a.Submit(context.Background(), tg, secrets.Secret{}, tool.VideoRequest{})
	require.Error(t, err)
	id, err := a.Submit(context.Background(), tg, secrets.Secret{}, tool.VideoRequest{})
	require.NoError(t, err)
	require.NotEmpty(t, id)
	require.Equal(t, 2, a.Submits("p"))
	rc, mime, err := a.Download(context.Background(), tg, secrets.Secret{}, tool.VideoStatus{})
	require.NoError(t, err)
	b, _ := io.ReadAll(rc)
	require.Len(t, b, 16)
	require.Equal(t, "video/mp4", mime)
}
