// SPDX-License-Identifier: Apache-2.0

package fake

import (
	"context"
	"io"
	"sync"
	"testing"
	"time"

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

func TestFakeVideoConcurrentSubmitIDsUnique(t *testing.T) {
	a := NewVideo()
	tg := target(nil, nil)
	const n = 64
	ids := make(chan string, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id, err := a.Submit(context.Background(), tg, secrets.Secret{}, tool.VideoRequest{})
			if err == nil {
				ids <- id
			}
		}()
	}
	wg.Wait()
	close(ids)
	seen := map[string]bool{}
	for id := range ids {
		require.False(t, seen[id], id)
		seen[id] = true
	}
	require.Len(t, seen, n)
	require.Equal(t, n, a.Submits("p"))
}

func TestFakeCancelledContextIsNotACall(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	tg := target([]string{"500"}, []string{"500"})
	s, i, v := NewSearch(), NewImage(), NewVideo()
	_, err := s.Search(ctx, tg, secrets.Secret{}, tool.SearchRequest{})
	require.Equal(t, context.Canceled, err)
	_, err = i.Generate(ctx, tg, secrets.Secret{}, tool.ImageRequest{})
	require.Equal(t, context.Canceled, err)
	_, err = v.Submit(ctx, tg, secrets.Secret{}, tool.VideoRequest{})
	require.Equal(t, context.Canceled, err)
	_, err = v.Poll(ctx, tg, secrets.Secret{}, "id")
	require.Equal(t, context.Canceled, err)
	_, _, err = v.Download(ctx, tg, secrets.Secret{}, tool.VideoStatus{})
	require.Equal(t, context.Canceled, err)
	require.Equal(t, 0, s.Calls("p")+i.Calls("p")+v.Submits("p")+v.Polls("p"))
}

func TestFakeCancelDuringTTFT(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(20 * time.Millisecond); cancel() }()
	_, err := NewSearch().Search(ctx, target([]string{"ttft:10s"}, nil), secrets.Secret{}, tool.SearchRequest{})
	require.Equal(t, context.Canceled, err)
}

func TestFakeBadProgressRejected(t *testing.T) {
	for _, e := range []string{"running:NaN", "running:Inf", "running:-Inf", "running:2", "running:-1"} {
		_, err := NewVideo().Poll(context.Background(), target(nil, []string{e}), secrets.Secret{}, "id")
		require.Error(t, err, e)
	}
}
