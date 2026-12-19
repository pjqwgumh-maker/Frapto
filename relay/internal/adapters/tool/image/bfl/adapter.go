// SPDX-License-Identifier: Apache-2.0

// Package bfl implements the Black Forest Labs (FLUX) image adapter: submit a
// task, poll it until Ready, download the signed result.
//
// The key (header x-key) goes only to the configured base_url and to the
// polling_url the provider returns, and only if that URL is https on bfl.ai or
// a subdomain. The signed download URL is validated the same way but is
// fetched with no credentials and no custom headers at all. Redirects are
// never followed.
package bfl

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/image/internal/imageutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "bfl"

// defaultModel is used when the target names no model.
const defaultModel = "flux-pro-1.1"

// defaultPollInterval is the delay between status polls.
const defaultPollInterval = time.Second

// maxTransientPolls is how many consecutive poll failures that look transient
// (5xx, timeouts, rate limits, "Task not found") are retried before giving up.
const maxTransientPolls = 3

// maxURLLen bounds a provider-supplied URL.
const maxURLLen = 2048

// maxFieldBytes bounds each string field read from a status response.
const maxFieldBytes = 4 << 10

// sizes are the width x height pairs requested for FLUX (multiples of 32, at
// most 1440). Unverified against the live API: see the manual acceptance
// checklist.
var sizes = []imageutil.Entry{
	{W: 512, H: 512}, {W: 768, H: 768}, {W: 1024, H: 1024},
	{W: 1344, H: 768}, {W: 768, H: 1344},
	{W: 1152, H: 864}, {W: 864, H: 1152},
	{W: 1440, H: 960}, {W: 960, H: 1440},
}

// urlPolicy says which provider-supplied URLs are acceptable. Production uses
// strictPolicy; tests relax it to reach httptest servers.
type urlPolicy struct {
	allowHTTP bool                   // accept http as well as https
	allowIP   bool                   // accept IP literals and non-443 ports
	hostOK    func(host string) bool // host is lower-case, without port or trailing dot
}

// strictPolicy accepts https URLs on bfl.ai and its subdomains only.
var strictPolicy = urlPolicy{hostOK: func(h string) bool { return h == "bfl.ai" || strings.HasSuffix(h, ".bfl.ai") }}

// errBadURL is the only error a rejected URL produces: it never echoes the URL.
var errBadURL = errors.New("unacceptable url")

// check validates a provider-supplied URL.
func (p urlPolicy) check(raw string) error {
	if raw == "" || len(raw) > maxURLLen {
		return errBadURL
	}
	for i := 0; i < len(raw); i++ {
		if c := raw[i]; c <= ' ' || c == 0x7f || c == '\\' {
			return errBadURL
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" {
		return errBadURL
	}
	if u.Scheme != "https" && (!p.allowHTTP || u.Scheme != "http") {
		return errBadURL
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || !p.hostOK(host) {
		return errBadURL
	}
	if !p.allowIP {
		if net.ParseIP(host) != nil || strings.ContainsAny(host, "[]%") {
			return errBadURL
		}
		if port := u.Port(); port != "" && port != "443" {
			return errBadURL
		}
	}
	return nil
}

// Adapter is the BFL adapter.
type Adapter struct {
	client       *http.Client
	log          *slog.Logger
	pollInterval time.Duration
	urls         urlPolicy
}

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter {
	return &Adapter{client: imageutil.NewClient(p), log: slog.Default(), pollInterval: defaultPollInterval, urls: strictPolicy}
}

type submitRequest struct {
	Prompt       string `json:"prompt"`
	Width        int    `json:"width,omitempty"`
	Height       int    `json:"height,omitempty"`
	OutputFormat string `json:"output_format"`
}

type submitResponse struct {
	ID         json.RawMessage `json:"id"`
	PollingURL json.RawMessage `json:"polling_url"`
}

type pollResponse struct {
	Status json.RawMessage `json:"status"`
	Result json.RawMessage `json:"result"`
}

// str reads a JSON string field leniently: anything else is empty, long
// values are cut at maxFieldBytes (a URL that long is rejected later anyway).
func str(raw json.RawMessage) string {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return ""
	}
	if len(s) > maxFieldBytes {
		return s[:maxFieldBytes]
	}
	return s
}

func classify(r *http.Response, body []byte) *chat.UpstreamError {
	return imageutil.Classify(r.StatusCode, body, nil)
}

// downloadError makes any failed download a plain server error: an expired or
// refused signed URL says nothing about the API key and must not park it.
func downloadError(r *http.Response, _ []byte) *chat.UpstreamError {
	return &chat.UpstreamError{Class: chat.ClassServer, Status: r.StatusCode, Message: "image download failed"}
}

func serverErr(msg string) *chat.UpstreamError {
	return &chat.UpstreamError{Class: chat.ClassServer, Message: msg}
}

// Generate implements tool.ImageAdapter. The API makes one image per task, so
// N images are N sequential tasks under the one request context (image_wait):
// a large N can hit that deadline after earlier tasks were billed; their
// images are discarded and a warning is logged. The size is rounded to the nearest
// supported width x height.
func (a *Adapter) Generate(ctx context.Context, t chat.Target, key secrets.Secret, req tool.ImageRequest) (*tool.ImageResponse, error) {
	model := t.Model
	if model == "" {
		model = defaultModel
	}
	if !imageutil.ValidModel(model) {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, NotSent: true, Message: "invalid image model name"}
	}
	res := &tool.ImageResponse{}
	body := submitRequest{Prompt: req.Prompt, OutputFormat: "png"}
	if e, adjusted, ok := imageutil.Round(sizes, req.Size); ok {
		body.Width, body.Height = e.W, e.H
		if adjusted {
			res.Adjusted = map[string]string{"size": e.String()}
		}
	}
	imgs, err := imageutil.Sequential(ctx, a.log, t.Provider.ID, imageutil.Batches(req.N, 1), func(ctx context.Context, _ int) ([]tool.Image, error) {
		img, err := a.one(ctx, t, key, model, body)
		if err != nil {
			return nil, err
		}
		return []tool.Image{img}, nil
	})
	if err != nil {
		return nil, err
	}
	res.Images = imgs
	return res, nil
}

// one runs a single task: submit, poll, download.
func (a *Adapter) one(ctx context.Context, t chat.Target, key secrets.Secret, model string, body submitRequest) (tool.Image, error) {
	base := strings.TrimRight(t.Provider.BaseURL, "/")
	pollURL, err := a.submit(ctx, t, key, base, model, body)
	if err != nil {
		return tool.Image{}, err
	}
	// From here on the provider has the task: nothing below is "not sent".
	sample, err := a.poll(ctx, key, pollURL)
	if err != nil {
		return tool.Image{}, sent(err)
	}
	img, err := a.download(ctx, key, sample)
	return img, sent(err)
}

// sent clears NotSent on an error from a step after the submit was accepted.
func sent(err error) error {
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.NotSent {
		c := *ue
		c.NotSent = false
		return &c
	}
	return err
}

func (a *Adapter) submit(ctx context.Context, t chat.Target, key secrets.Secret, base, model string, body submitRequest) (string, error) {
	b, err := json.Marshal(body)
	if err != nil {
		return "", &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid image request"}
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/v1/"+model, bytes.NewReader(b))
	if err != nil {
		return "", &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid provider base_url"}
	}
	hr.Header.Set("Content-Type", "application/json")
	hr.Header.Set("Accept", "application/json")
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("x-key", key.Value)
	}
	var out submitResponse
	if err := tool.DoJSON(ctx, a.client, hr, key, &out, classify); err != nil {
		return "", err
	}
	if polling := str(out.PollingURL); polling != "" {
		// The key goes to this URL: it must be on the provider's own domain.
		if a.urls.check(polling) != nil {
			return "", sent(serverErr("provider returned an unacceptable polling location"))
		}
		return polling, nil
	}
	id := str(out.ID)
	if id == "" {
		return "", serverErr("invalid upstream response")
	}
	return base + "/v1/get_result?id=" + url.QueryEscape(id), nil
}

// pollState is what one status poll found.
type pollState int

const (
	statePending  pollState = iota // keep polling
	stateReady                     // the result is ready
	stateNotFound                  // "Task not found": may not be visible yet
	stateFinal                     // terminal failure: err says which
	stateHTTP                      // the poll request itself failed: err says how
)

// poll waits for the task to finish and returns the result's download URL.
// Polling runs until the task ends or ctx does (the caller's image_wait). A
// poll that fails in a way that looks transient, or a task that is not found,
// is retried up to maxTransientPolls times in a row.
func (a *Adapter) poll(ctx context.Context, key secrets.Secret, pollURL string) (string, error) {
	timer := time.NewTimer(a.pollInterval)
	defer timer.Stop()
	transient := 0
	for {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-timer.C:
		}
		sample, st, err := a.pollOnce(ctx, key, pollURL)
		switch st {
		case stateReady:
			return sample, nil
		case stateFinal:
			return "", err
		case statePending:
			transient = 0
		case stateNotFound:
			if transient++; transient > maxTransientPolls {
				return "", serverErr("image task not found upstream")
			}
		case stateHTTP:
			var ue *chat.UpstreamError
			if !errors.As(err, &ue) || !retryable(ue) {
				return "", err
			}
			if transient++; transient > maxTransientPolls {
				return "", err
			}
		}
		timer.Reset(a.pollInterval)
	}
}

func retryable(ue *chat.UpstreamError) bool {
	return ue.Class == chat.ClassServer || ue.Class == chat.ClassTimeout || ue.Class == chat.ClassRateLimited
}

// pollOnce fetches the task status once. Only the Ready, moderated and failed
// statuses end the task; "Pending" and any unknown status keep it going.
func (a *Adapter) pollOnce(ctx context.Context, key secrets.Secret, pollURL string) (string, pollState, error) {
	hr, err := http.NewRequestWithContext(ctx, http.MethodGet, pollURL, nil)
	if err != nil {
		return "", stateFinal, serverErr("invalid polling location")
	}
	hr.Header.Set("Accept", "application/json")
	if key.Value != "" {
		hr.Header.Set("x-key", key.Value)
	}
	var out pollResponse
	if err := tool.DoJSON(ctx, a.client, hr, key, &out, classify); err != nil {
		return "", stateHTTP, err
	}
	switch strings.ToLower(strings.TrimSpace(str(out.Status))) {
	case "ready":
		var res struct {
			Sample json.RawMessage `json:"sample"`
		}
		if len(out.Result) == 0 || out.Result[0] != '{' || json.Unmarshal(out.Result, &res) != nil || str(res.Sample) == "" {
			return "", stateFinal, serverErr("invalid upstream response")
		}
		return str(res.Sample), stateReady, nil
	case "content moderated", "request moderated":
		return "", stateFinal, &chat.UpstreamError{Class: chat.ClassContentFilter, Message: "image provider refused the prompt (content policy)"}
	case "error", "failed":
		return "", stateFinal, serverErr("image generation failed upstream")
	case "task not found":
		return "", stateNotFound, nil
	}
	return "", statePending, nil
}

// download fetches the signed result URL. No credentials and no configured
// headers are sent: that host is not the API.
func (a *Adapter) download(ctx context.Context, key secrets.Secret, raw string) (tool.Image, error) {
	if a.urls.check(raw) != nil {
		return tool.Image{}, serverErr("provider returned an unacceptable download location")
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return tool.Image{}, serverErr("invalid download location")
	}
	body, _, err := tool.DoBytes(ctx, a.client, hr, key, tool.MaxImageBytes, downloadError)
	if err != nil {
		return tool.Image{}, err
	}
	img, err := imageutil.MakeImage(body)
	if err != nil {
		return tool.Image{}, serverErr("invalid upstream response")
	}
	return img, nil
}
