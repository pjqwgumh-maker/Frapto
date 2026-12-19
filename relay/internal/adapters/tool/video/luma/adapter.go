// SPDX-License-Identifier: Apache-2.0

// Package luma implements the Luma Dream Machine video adapter: submit a
// generation, poll it by id, download the finished asset.
//
// The key (Authorization: Bearer) goes only to the configured base_url. The
// asset URL the provider returns is on a CDN: it is validated (https, no
// userinfo, no IP literal, port 443) and fetched with no credentials and no
// custom headers at all. Redirects are never followed.
package luma

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/video/internal/videoutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "luma"

const (
	defaultModel   = "ray-2"
	defaultBaseURL = "https://api.lumalabs.ai"
	generationsAPI = "/dream-machine/v1/generations"
)

// durations are the clip lengths in seconds the API accepts. Unverified
// against the live API: see the manual acceptance checklist.
var durations = []int{5, 9}

// RoundDuration returns the clip length in seconds Luma will produce for a
// request of sec seconds: the nearest of 5 and 9, a tie going up.
func RoundDuration(sec int) int { return videoutil.Nearest(sec, durations...) }

// EffectiveDuration implements tool.DurationRounder: it is the duration Submit
// puts on the wire and the provider bills.
func (*Adapter) EffectiveDuration(sec int) int { return RoundDuration(sec) }

var idRe = regexp.MustCompile(`^[A-Za-z0-9-]{1,64}$`)

// Adapter is the Luma adapter.
type Adapter struct {
	client      *http.Client
	dl          *http.Client
	urls        videoutil.URLPolicy
	maxDownload int64
}

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter {
	return &Adapter{client: videoutil.NewClient(p), dl: videoutil.NewDownloadClient(p), maxDownload: tool.MaxDownloadBytes}
}

type submitRequest struct {
	Prompt      string `json:"prompt"`
	Model       string `json:"model"`
	Duration    string `json:"duration"`
	AspectRatio string `json:"aspect_ratio,omitempty"`
	Resolution  string `json:"resolution,omitempty"`
}

type submitResponse struct {
	ID json.RawMessage `json:"id"`
}

type pollResponse struct {
	State         json.RawMessage `json:"state"`
	FailureReason json.RawMessage `json:"failure_reason"`
	Assets        json.RawMessage `json:"assets"`
}

func classify(r *http.Response, body []byte) *chat.UpstreamError {
	return videoutil.Classify(r.StatusCode, body, nil)
}

func badRequest(msg string) error {
	return &chat.UpstreamError{Class: chat.ClassBadRequest, NotSent: true, Message: msg}
}

func base(t chat.Target) string {
	if t.Provider != nil && t.Provider.BaseURL != "" {
		return strings.TrimRight(t.Provider.BaseURL, "/")
	}
	return defaultBaseURL
}

func (a *Adapter) apiRequest(ctx context.Context, t chat.Target, key secrets.Secret, method, url string, body []byte) (*http.Request, error) {
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	hr, err := http.NewRequestWithContext(ctx, method, url, rd)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, NotSent: true, Message: "invalid provider base_url"}
	}
	hr.Header.Set("Accept", "application/json")
	if body != nil {
		hr.Header.Set("Content-Type", "application/json")
	}
	if t.Provider != nil {
		for k, v := range t.Provider.Headers {
			hr.Header.Set(k, v)
		}
	}
	if key.Value != "" {
		hr.Header.Set("Authorization", "Bearer "+key.Value)
	}
	return hr, nil
}

// Submit implements tool.VideoAdapter. The duration is rounded to 5 or 9
// seconds (RoundDuration). It returns the generation id.
func (a *Adapter) Submit(ctx context.Context, t chat.Target, key secrets.Secret, req tool.VideoRequest) (string, error) {
	model := t.Model
	if model == "" {
		model = defaultModel
	}
	if !videoutil.ValidModel(model) {
		return "", badRequest("invalid video model name")
	}
	if req.AspectRatio != "" && !videoutil.ValidToken(req.AspectRatio) || req.Resolution != "" && !videoutil.ValidToken(req.Resolution) {
		return "", badRequest("invalid video parameter")
	}
	b, err := json.Marshal(submitRequest{
		Prompt: req.Prompt, Model: model,
		Duration:    fmt.Sprintf("%ds", a.EffectiveDuration(req.DurationSec)),
		AspectRatio: req.AspectRatio, Resolution: req.Resolution,
	})
	if err != nil {
		return "", &chat.UpstreamError{Class: chat.ClassBadRequest, NotSent: true, Message: "invalid video request"}
	}
	hr, err := a.apiRequest(ctx, t, key, http.MethodPost, base(t)+generationsAPI, b)
	if err != nil {
		return "", err
	}
	var out submitResponse
	if err := tool.DoJSON(ctx, a.client, hr, key, &out, classify); err != nil {
		return "", videoutil.Submitted(err)
	}
	id := videoutil.Str(out.ID)
	if !idRe.MatchString(id) {
		// The provider answered 2xx: it may have started (and bill) a job.
		return "", &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid upstream response"}
	}
	return id, nil
}

// Poll implements tool.VideoAdapter. queued and dreaming map to queued and
// running, completed to succeeded, failed to failed; any other state keeps the
// job running. Transport and 5xx errors are returned as errors (the caller
// keeps polling); a failed job is a terminal status with a scrubbed reason.
func (a *Adapter) Poll(ctx context.Context, t chat.Target, key secrets.Secret, upstreamID string) (tool.VideoStatus, error) {
	if !idRe.MatchString(upstreamID) {
		return tool.VideoStatus{}, badRequest("invalid upstream job id")
	}
	hr, err := a.apiRequest(ctx, t, key, http.MethodGet, base(t)+generationsAPI+"/"+upstreamID, nil)
	if err != nil {
		return tool.VideoStatus{}, err
	}
	var out pollResponse
	if err := tool.DoJSON(ctx, a.client, hr, key, &out, classify); err != nil {
		return tool.VideoStatus{}, videoutil.PollError(err)
	}
	switch strings.ToLower(strings.TrimSpace(videoutil.Str(out.State))) {
	case "queued":
		return tool.VideoStatus{State: tool.StateQueued}, nil
	case "completed":
		var assets struct {
			Video json.RawMessage `json:"video"`
		}
		if videoutil.Obj(out.Assets) {
			_ = json.Unmarshal(out.Assets, &assets)
		}
		u := videoutil.Str(assets.Video)
		if u == "" {
			return failed(chat.ClassServer, "the provider reported success without a video"), nil
		}
		return tool.VideoStatus{State: tool.StateSucceeded, Progress: 1, DownloadURL: u}, nil
	case "failed":
		msg := videoutil.Reason(videoutil.Str(out.FailureReason), key)
		if msg == "" {
			msg = "video generation failed upstream"
		}
		return failed(chat.ClassServer, msg), nil
	}
	// dreaming, and any state we do not know: the job is not over.
	return tool.VideoStatus{State: tool.StateRunning}, nil
}

func failed(c chat.ErrClass, msg string) tool.VideoStatus {
	return tool.VideoStatus{State: tool.StateFailed, Err: &chat.UpstreamError{Class: c, Message: msg}}
}

// Download implements tool.VideoAdapter. The asset URL must be https on a
// plain host (no userinfo, IP literal or non-443 port). It is fetched with no
// Authorization header and no configured headers: the host is a CDN, not the
// API. The body is capped at tool.MaxDownloadBytes.
func (a *Adapter) Download(ctx context.Context, _ chat.Target, key secrets.Secret, st tool.VideoStatus) (io.ReadCloser, string, error) {
	u, err := a.urls.Check(st.DownloadURL)
	if err != nil {
		return nil, "", &chat.UpstreamError{Class: chat.ClassServer, Message: "provider returned an unacceptable download location"}
	}
	return videoutil.Download(ctx, a.dl, u.String(), nil, key, a.maxDownload, false)
}
