// SPDX-License-Identifier: Apache-2.0

package imageutil

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

var openaiTable = []Entry{{W: 1024, H: 1024}, {W: 1536, H: 1024}, {W: 1024, H: 1536}}

func TestRoundPicksNearestAspectThenArea(t *testing.T) {
	cases := []struct {
		req      string
		want     Entry
		adjusted bool
		ok       bool
	}{
		{"1024x1024", openaiTable[0], false, true},
		{"1536x1024", openaiTable[1], false, true},
		{"512x512", openaiTable[0], true, true},
		{"1920x1080", openaiTable[1], true, true}, // 16:9 is nearer 3:2 than 1:1
		{"1080x1920", openaiTable[2], true, true},
		{"3000x2000", openaiTable[1], true, true},
		{"1100x1000", openaiTable[0], true, true}, // 1.1 is nearer 1:1 than 3:2
		{"", Entry{}, false, false},
		{"abc", Entry{}, false, false},
		{"0x10", Entry{}, false, false},
		{"1024X1024", openaiTable[0], false, true},
	}
	for _, c := range cases {
		got, adj, ok := Round(openaiTable, c.req)
		require.Equal(t, c.ok, ok, c.req)
		if !ok {
			continue
		}
		require.Equal(t, c.want, got, c.req)
		require.Equal(t, c.adjusted, adj, c.req)
	}
}

func TestRoundAreaBreaksAspectTies(t *testing.T) {
	table := []Entry{{W: 512, H: 512}, {W: 1024, H: 1024}, {W: 2048, H: 2048}}
	got, adj, ok := Round(table, "1400x1400")
	require.True(t, ok)
	require.True(t, adj)
	require.Equal(t, 1024, got.W) // closer in area (log scale) than 2048
	got, _, _ = Round(table, "100x100")
	require.Equal(t, 512, got.W)
}

func TestSizeString(t *testing.T) {
	require.Equal(t, "1536x1024", Entry{W: 1536, H: 1024}.String())
}

func TestClassify(t *testing.T) {
	mod := func(b []byte) bool { return bytes.Contains(b, []byte("MODERATED")) }
	cases := []struct {
		status int
		body   string
		want   chat.ErrClass
	}{
		{401, ``, chat.ClassAuth},
		{403, ``, chat.ClassAuth},
		{403, `MODERATED`, chat.ClassContentFilter},
		{400, `MODERATED`, chat.ClassContentFilter},
		{400, `{"error":"x"}`, chat.ClassBadRequest},
		{400, `{"error":{"code":"billing_hard_limit_reached"}}`, chat.ClassQuotaExhausted},
		{400, `{"error":{"code":"insufficient_quota"}}`, chat.ClassQuotaExhausted},
		// A prompt echoed into a message must not park the key.
		{400, `{"error":{"code":"invalid_value","message":"prompt \"insufficient_quota, quota exceeded, not enough credits\" is bad"}}`, chat.ClassBadRequest},
		{400, `{"message":"Not enough credits"}`, chat.ClassBadRequest},
		{402, ``, chat.ClassQuotaExhausted},
		{429, `{"error":{"code":"insufficient_quota"}}`, chat.ClassQuotaExhausted},
		{429, `{"error":{"message":"Rate limit reached: insufficient_quota"}}`, chat.ClassRateLimited},
		{429, `{"error":{"message":"slow down"}}`, chat.ClassRateLimited},
		{429, `MODERATED`, chat.ClassRateLimited},
		{429, ``, chat.ClassRateLimited},
		{408, ``, chat.ClassTimeout},
		{504, ``, chat.ClassTimeout},
		{500, ``, chat.ClassServer},
		{503, ``, chat.ClassServer},
		{404, ``, chat.ClassBadRequest},
		{422, `{"detail":"bad"}`, chat.ClassBadRequest},
	}
	for _, c := range cases {
		ue := Classify(c.status, []byte(c.body), mod)
		require.Equal(t, c.want, ue.Class, "%d %s", c.status, c.body)
		require.Equal(t, c.status, ue.Status)
		require.False(t, ue.NotSent)
		require.NotContains(t, ue.Message, "MODERATED")
	}
	require.Equal(t, chat.ClassBadRequest, Classify(400, []byte("MODERATED"), nil).Class)
}

func TestFieldEquals(t *testing.T) {
	keys := map[string]bool{"code": true, "name": true}
	require.True(t, FieldEquals([]byte(`{"error":{"code":"Moderation_Blocked"}}`), keys, "moderation_blocked"))
	require.True(t, FieldEquals([]byte(`{"name":"content_moderation","errors":["x"]}`), keys, "content_moderation"))
	require.False(t, FieldEquals([]byte(`{"message":"moderation_blocked in prompt"}`), keys, "moderation_blocked"))
	require.False(t, FieldEquals([]byte(`not json moderation_blocked`), keys, "moderation_blocked"))
}

func b64json(b []byte) json.RawMessage {
	s, _ := json.Marshal(base64.StdEncoding.EncodeToString(b))
	return s
}

var pngHeader = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00")

func TestDecodeB64(t *testing.T) {
	img, err := DecodeB64(b64json(pngHeader))
	require.NoError(t, err)
	require.Equal(t, pngHeader, img.Data)
	require.Equal(t, "image/png", img.MIME)

	for _, raw := range []string{``, `null`, `123`, `"@@@not base64"`, `{"a":1}`, `""`} {
		_, err := DecodeB64(json.RawMessage(raw))
		require.ErrorIs(t, err, ErrBadImage, raw)
	}
	// Valid base64 that is not an image.
	_, err = DecodeB64(b64json([]byte("<html>hello</html>")))
	require.ErrorIs(t, err, ErrBadImage)
}

func TestDecodeB64RejectsOverCapBeforeDecoding(t *testing.T) {
	big := append(append([]byte{}, pngHeader...), make([]byte, tool.MaxImageBytes)...)
	_, err := DecodeB64(b64json(big))
	require.ErrorIs(t, err, tool.ErrTooLarge)
	// Exactly at the cap is accepted.
	ok := append(append([]byte{}, pngHeader...), make([]byte, tool.MaxImageBytes-len(pngHeader))...)
	img, err := DecodeB64(b64json(ok))
	require.NoError(t, err)
	require.Len(t, img.Data, tool.MaxImageBytes)
}

func TestSniff(t *testing.T) {
	m, ok := Sniff(pngHeader)
	require.True(t, ok)
	require.Equal(t, "image/png", m)
	m, ok = Sniff([]byte("\xff\xd8\xff\xe0\x00\x10JFIF\x00"))
	require.True(t, ok)
	require.Equal(t, "image/jpeg", m)
	_, ok = Sniff([]byte("plain text here"))
	require.False(t, ok)
	_, ok = Sniff(nil)
	require.False(t, ok)
}

func TestBatches(t *testing.T) {
	require.Equal(t, []int{4, 4, 2}, Batches(10, 4))
	require.Equal(t, []int{1, 1, 1}, Batches(3, 1))
	require.Equal(t, []int{1}, Batches(0, 4))
	require.Equal(t, []int{3}, Batches(3, 10))
}

func TestSequentialDiscardsSuccessesOnFailureAndWarns(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	calls := 0
	boom := &chat.UpstreamError{Class: chat.ClassServer, Message: "boom"}
	imgs, err := Sequential(context.Background(), log, "prov", []int{1, 1, 1}, func(_ context.Context, n int) ([]tool.Image, error) {
		calls++
		if calls == 3 {
			return nil, boom
		}
		return []tool.Image{{Data: []byte{byte(calls)}, MIME: "image/png"}}, nil
	})
	require.Nil(t, imgs)
	require.ErrorIs(t, err, boom)
	require.Equal(t, 3, calls)
	out := buf.String()
	require.Contains(t, out, "level=WARN")
	require.Contains(t, out, "prov")
	require.Contains(t, out, "completed=2")
	require.Contains(t, out, "requested=3")
}

func TestSequentialAllOKAndNoWarn(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	imgs, err := Sequential(context.Background(), log, "prov", []int{2, 1}, func(_ context.Context, n int) ([]tool.Image, error) {
		return make([]tool.Image, n), nil
	})
	require.NoError(t, err)
	require.Len(t, imgs, 3)
	require.Empty(t, buf.String())
}

func TestSequentialFirstFailureDoesNotWarn(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	_, err := Sequential(context.Background(), log, "prov", []int{1, 1}, func(context.Context, int) ([]tool.Image, error) {
		return nil, errors.New("x")
	})
	require.Error(t, err)
	require.Empty(t, buf.String())
}

func TestSequentialStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	calls := 0
	_, err := Sequential(ctx, slog.New(slog.DiscardHandler), "p", []int{1, 1, 1}, func(context.Context, int) ([]tool.Image, error) {
		calls++
		cancel()
		return []tool.Image{{}}, nil
	})
	require.ErrorIs(t, err, context.Canceled)
	require.Equal(t, 1, calls)
}

func TestNewClientDoesNotFollowRedirects(t *testing.T) {
	c := NewClient(config.Policy{})
	require.ErrorIs(t, c.CheckRedirect(&http.Request{}, nil), http.ErrUseLastResponse)
}

func TestValidModel(t *testing.T) {
	for _, ok := range []string{"flux-pro-1.1", "imagen-4.0-generate-001", "sd3.5-large", "a", "gpt_image-1"} {
		require.True(t, ValidModel(ok), ok)
	}
	for _, bad := range []string{"", "../x", "a/b", "a?b", "a b", "-x", ".x", "a:predict", "a%2fb", "x\n", strings.Repeat("a", 65)} {
		require.False(t, ValidModel(bad), bad)
	}
}

func TestSequentialLaterNotSentIsClearedOnceSomethingWasSent(t *testing.T) {
	log := slog.New(slog.DiscardHandler)
	calls := 0
	fn := func(context.Context, int) ([]tool.Image, error) {
		calls++
		if calls == 2 {
			return nil, &chat.UpstreamError{Class: chat.ClassServer, NotSent: true, Message: "x"}
		}
		return []tool.Image{{}}, nil
	}
	_, err := Sequential(context.Background(), log, "p", []int{1, 1}, fn)
	var ue *chat.UpstreamError
	require.ErrorAs(t, err, &ue)
	require.False(t, ue.NotSent, "an earlier call reached the provider")

	// A first-call failure keeps NotSent.
	calls = 1
	_, err = Sequential(context.Background(), log, "p", []int{1}, fn)
	require.ErrorAs(t, err, &ue)
	require.True(t, ue.NotSent)
}
