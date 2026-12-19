// SPDX-License-Identifier: Apache-2.0
package router

import (
	"context"
	"errors"
	"io"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// failVideo fails Submit on provider v1 with err and succeeds on v2.
type failVideo struct {
	err    error
	submit atomic.Int32
	second atomic.Int32
}

func (f *failVideo) Submit(_ context.Context, t chat.Target, _ secrets.Secret, _ tool.VideoRequest) (string, error) {
	f.submit.Add(1)
	if t.Provider.ID == "v1" {
		return "", f.err
	}
	f.second.Add(1)
	return "up-2", nil
}

func (f *failVideo) Poll(context.Context, chat.Target, secrets.Secret, string) (tool.VideoStatus, error) {
	return tool.VideoStatus{}, nil
}

func (f *failVideo) Download(context.Context, chat.Target, secrets.Secret, tool.VideoStatus) (io.ReadCloser, string, error) {
	return nil, "", nil
}

func TestSubmitVideoFallsBackOnlyWhenNonAcceptanceIsCertain(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		fallback bool
	}{
		{"http 500", &chat.UpstreamError{Class: chat.ClassServer, Status: 500, Message: "x"}, true},
		{"http 429", &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, Message: "x"}, true},
		{"http 400 is bad_request: stops anyway", &chat.UpstreamError{Class: chat.ClassBadRequest, Status: 400, Message: "x"}, false},
		{"dial error", &chat.UpstreamError{Class: chat.ClassServer, NotSent: true, Message: "x"}, true},
		{"read timeout", &chat.UpstreamError{Class: chat.ClassTimeout, Message: "timed out"}, false},
		{"transport error after send", &chat.UpstreamError{Class: chat.ClassServer, Message: "failed"}, false},
		{"unclassified error", errors.New("boom"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newToolEnv(t, nil, nil)
			fv := &failVideo{err: tc.err}
			reg := tool.NewRegistry()
			reg.RegisterVideo("fake", fv)
			e.r.SetTools(reg, e.led)
			res, err := e.r.SubmitVideo(context.Background(), "", tool.VideoRequest{Prompt: "p", DurationSec: 5}, 0)
			if tc.fallback {
				require.NoError(t, err)
				defer res.Reservation.Release()
				require.Equal(t, "v2/m", res.Target)
				require.GreaterOrEqual(t, fv.submit.Load(), int32(2)) // 429 also tries the second key
				return
			}
			var af *AllFailedError
			require.ErrorAs(t, err, &af)
			require.Len(t, af.Attempts, 1)
			require.EqualValues(t, 1, fv.submit.Load(), "no second target is tried")
			require.Zero(t, fv.second.Load())
		})
	}
}

// imageFail shows image fallback is unchanged: a timeout still falls back.
type imageFail struct{ calls atomic.Int32 }

func (f *imageFail) Generate(_ context.Context, t chat.Target, _ secrets.Secret, _ tool.ImageRequest) (*tool.ImageResponse, error) {
	f.calls.Add(1)
	if t.Provider.ID == "i1" {
		return nil, &chat.UpstreamError{Class: chat.ClassTimeout, Message: "timed out"}
	}
	return &tool.ImageResponse{Images: []tool.Image{{Data: []byte("x"), MIME: "image/png"}}}, nil
}

func TestImageFallbackOnTimeoutUnchanged(t *testing.T) {
	e := newToolEnv(t, nil, nil)
	f := &imageFail{}
	reg := tool.NewRegistry()
	reg.RegisterImage("fake", f)
	e.r.SetTools(reg, e.led)
	res, err := e.r.Image(context.Background(), "", tool.ImageRequest{Prompt: "p", N: 1}, 0)
	require.NoError(t, err)
	defer res.Reservation.Release()
	require.Equal(t, "i2/m", res.Target)
	require.EqualValues(t, 2, f.calls.Load())
}
