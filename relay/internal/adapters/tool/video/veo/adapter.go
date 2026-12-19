// SPDX-License-Identifier: Apache-2.0

// Package veo implements the Google Veo video adapter on the Generative
// Language API: a long-running operation (predictLongRunning) that is polled
// by its operation name, and a result file downloaded with the same key.
//
// The key goes in the x-goog-api-key header only, never in a URL. It is sent
// to the configured base_url and to the result URI the provider returns, and
// only if that URI is https on generativelanguage.googleapis.com with no
// userinfo, no key query parameter and no custom port. Redirects are never
// followed, so the header cannot be forwarded to another host.
package veo

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/video/internal/videoutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "veo"

const (
	defaultModel   = "veo-3.0-generate-001"
	defaultBaseURL = "https://generativelanguage.googleapis.com"
	downloadHost   = "generativelanguage.googleapis.com"
	keyHeader      = "x-goog-api-key"
)

// durations are the clip lengths in seconds Veo accepts. Unverified against
// the live API: see the manual acceptance checklist.
var durations = []int{4, 6, 8}

// RoundDuration returns the clip length in seconds Veo will produce for a
// request of sec seconds: the nearest of 4, 6 and 8, a tie going up.
func RoundDuration(sec int) int { return videoutil.Nearest(sec, durations...) }

// EffectiveDuration implements tool.DurationRounder: it is the duration Submit
// puts on the wire and the provider bills.
func (*Adapter) EffectiveDuration(sec int) int { return RoundDuration(sec) }

// opRe is the shape of an operation name: models/<model>/operations/<id>.
// "." and ".." segments are rejected separately.
var opRe = regexp.MustCompile(`^models/[A-Za-z0-9._-]+/operations/[A-Za-z0-9._-]+$`)

// ValidOperation reports whether name is an operation name that is safe to
// place in a URL path.
func ValidOperation(name string) bool {
	if len(name) > 256 || !opRe.MatchString(name) {
		return false
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == "." || seg == ".." || strings.Contains(seg, "..") {
			return false
		}
	}
	return true
}

// strictURLs accepts https URLs on generativelanguage.googleapis.com only.
var strictURLs = videoutil.URLPolicy{HostOK: func(h string) bool { return h == downloadHost }}

// Adapter is the Veo adapter.
type Adapter struct {
	client      *http.Client
	dl          *http.Client
	urls        videoutil.URLPolicy
	maxDownload int64
}

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter {
	return &Adapter{client: videoutil.NewClient(p), dl: videoutil.NewDownloadClient(p), urls: strictURLs, maxDownload: tool.MaxDownloadBytes}
}

type submitRequest struct {
	Instances  []instance `json:"instances"`
	Parameters parameters `json:"parameters"`
}

type instance struct {
	Prompt string `json:"prompt"`
}

type parameters struct {
	AspectRatio     string `json:"aspectRatio,omitempty"`
	DurationSeconds int    `json:"durationSeconds"`
	Resolution      string `json:"resolution,omitempty"`
}

// blockKeys are the structured fields in which Google names why something was
// blocked; blockValues are the values that mean a safety or policy block.
var (
	blockKeys   = map[string]bool{"reason": true, "status": true}
	blockValues = []string{"SAFETY", "BLOCKED", "PROHIBITED_CONTENT", "RAI_FILTERED", "RAI_MEDIA_FILTERED", "BLOCKED_REASON_SAFETY"}
	reasonKeys  = map[string]bool{"reason": true}
	quotaIDKeys = map[string]bool{"quotaid": true, "quotametric": true}
)

func isBlocked(body []byte) bool { return videoutil.FieldEquals(body, blockKeys, blockValues...) }

// isQuota reports whether a body names a per-day quota in a structured
// field (QuotaFailure.violations[].quotaId), or says credits ran out.
func isQuota(body []byte) bool {
	if videoutil.IsQuotaBody(body) {
		return true
	}
	return fieldContains(body, quotaIDKeys, "perday")
}

func fieldContains(body []byte, keys map[string]bool, sub string) bool {
	for _, s := range videoutil.Fields(body, keys) {
		if strings.Contains(strings.ToLower(s), sub) {
			return true
		}
	}
	return false
}

func classify(r *http.Response, body []byte) *chat.UpstreamError {
	return videoutil.Classify(r.StatusCode, body, func(status int, body []byte) *chat.UpstreamError {
		mk := func(c chat.ErrClass, msg string) *chat.UpstreamError {
			return &chat.UpstreamError{Class: c, Status: status, Message: msg}
		}
		switch {
		case status == http.StatusBadRequest && videoutil.FieldEquals(body, reasonKeys, "API_KEY_INVALID"):
			// Google reports a bad key as 400, not 401.
			return mk(chat.ClassAuth, "video provider rejected the credentials")
		case status == http.StatusTooManyRequests:
			if isQuota(body) {
				return mk(chat.ClassQuotaExhausted, "video provider quota exhausted")
			}
			return mk(chat.ClassRateLimited, "video provider rate limited the request")
		case status >= 400 && status < 500 && status != http.StatusUnauthorized && status != http.StatusForbidden &&
			status != http.StatusPaymentRequired && isBlocked(body):
			return mk(chat.ClassContentFilter, "video provider refused the prompt (content policy)")
		}
		return nil
	})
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
		hr.Header.Set(keyHeader, key.Value)
	}
	return hr, nil
}

// Submit implements tool.VideoAdapter. The duration is rounded to 4, 6 or 8
// seconds (RoundDuration). It returns the operation name, which is validated
// before it is returned.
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
		Instances: []instance{{Prompt: req.Prompt}},
		Parameters: parameters{
			AspectRatio: req.AspectRatio, DurationSeconds: a.EffectiveDuration(req.DurationSec), Resolution: req.Resolution,
		},
	})
	if err != nil {
		return "", &chat.UpstreamError{Class: chat.ClassBadRequest, NotSent: true, Message: "invalid video request"}
	}
	hr, err := a.apiRequest(ctx, t, key, http.MethodPost, base(t)+"/v1beta/models/"+model+":predictLongRunning", b)
	if err != nil {
		return "", err
	}
	var out struct {
		Name json.RawMessage `json:"name"`
	}
	if err := tool.DoJSON(ctx, a.client, hr, key, &out, classify); err != nil {
		return "", videoutil.Submitted(err)
	}
	name := videoutil.Str(out.Name)
	if !ValidOperation(name) {
		// The provider answered 2xx: it may have started (and bill) a job.
		return "", &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid upstream response"}
	}
	return name, nil
}

// operation is the long-running operation resource returned by a poll.
type operation struct {
	Done     json.RawMessage `json:"done"`
	Error    json.RawMessage `json:"error"`
	Response json.RawMessage `json:"response"`
}

type opError struct {
	Code    json.RawMessage `json:"code"`
	Message json.RawMessage `json:"message"`
	Status  json.RawMessage `json:"status"`
}

type videoResponse struct {
	Generate json.RawMessage `json:"generateVideoResponse"`
}

type generateResponse struct {
	Samples        json.RawMessage `json:"generatedSamples"`
	FilteredCount  json.RawMessage `json:"raiMediaFilteredCount"`
	FilteredReason json.RawMessage `json:"raiMediaFilteredReasons"`
}

type sample struct {
	Video json.RawMessage `json:"video"`
}

// Poll implements tool.VideoAdapter. done=false is running; done=true with a
// video URI is succeeded; an error, a block (raiMediaFilteredCount) or a
// completed operation without a video is failed. Transport and 5xx errors are
// returned as errors (the caller keeps polling).
func (a *Adapter) Poll(ctx context.Context, t chat.Target, key secrets.Secret, upstreamID string) (tool.VideoStatus, error) {
	if !ValidOperation(upstreamID) {
		return tool.VideoStatus{}, badRequest("invalid upstream operation name")
	}
	hr, err := a.apiRequest(ctx, t, key, http.MethodGet, base(t)+"/v1beta/"+upstreamID, nil)
	if err != nil {
		return tool.VideoStatus{}, err
	}
	var op operation
	if err := tool.DoJSON(ctx, a.client, hr, key, &op, classify); err != nil {
		return tool.VideoStatus{}, videoutil.PollError(err)
	}
	if videoutil.Obj(op.Error) {
		return tool.VideoStatus{State: tool.StateFailed, Err: operationError(op.Error, key)}, nil
	}
	if string(bytes.TrimSpace(op.Done)) != "true" {
		return tool.VideoStatus{State: tool.StateRunning}, nil
	}
	var vr videoResponse
	var gr generateResponse
	if videoutil.Obj(op.Response) {
		_ = json.Unmarshal(op.Response, &vr)
	}
	if videoutil.Obj(vr.Generate) {
		_ = json.Unmarshal(vr.Generate, &gr)
	}
	if uri := firstURI(gr.Samples); uri != "" {
		return tool.VideoStatus{State: tool.StateSucceeded, Progress: 1, DownloadURL: uri}, nil
	}
	if filtered(gr) {
		return fail(chat.ClassContentFilter, "video provider refused the prompt (content policy)"), nil
	}
	return fail(chat.ClassServer, "the provider reported success without a video"), nil
}

func fail(c chat.ErrClass, msg string) tool.VideoStatus {
	return tool.VideoStatus{State: tool.StateFailed, Err: &chat.UpstreamError{Class: c, Message: msg}}
}

// firstURI returns the first usable video URI among the generated samples,
// skipping malformed entries.
func firstURI(raw json.RawMessage) string {
	if len(raw) == 0 || raw[0] != '[' {
		return ""
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return ""
	}
	for _, it := range items {
		var s sample
		if !videoutil.Obj(it) || json.Unmarshal(it, &s) != nil || !videoutil.Obj(s.Video) {
			continue
		}
		var v struct {
			URI json.RawMessage `json:"uri"`
		}
		if json.Unmarshal(s.Video, &v) != nil {
			continue
		}
		if u := videoutil.Str(v.URI); u != "" {
			return u
		}
	}
	return ""
}

// filtered reports whether the response says samples were removed by the
// responsible-AI filter: a positive count, or any listed reason.
func filtered(g generateResponse) bool {
	var n float64
	if len(g.FilteredCount) > 0 && g.FilteredCount[0] != '"' && json.Unmarshal(g.FilteredCount, &n) == nil && n > 0 {
		return true
	}
	var reasons []json.RawMessage
	return len(g.FilteredReason) > 0 && g.FilteredReason[0] == '[' && json.Unmarshal(g.FilteredReason, &reasons) == nil && len(reasons) > 0
}

// rpcStatus maps google.rpc.Code numbers to their canonical status names.
var rpcStatus = map[int]string{
	2: "UNKNOWN", 3: "INVALID_ARGUMENT", 4: "DEADLINE_EXCEEDED", 5: "NOT_FOUND", 7: "PERMISSION_DENIED",
	8: "RESOURCE_EXHAUSTED", 9: "FAILED_PRECONDITION", 10: "ABORTED", 13: "INTERNAL", 14: "UNAVAILABLE", 16: "UNAUTHENTICATED",
}

// operationError classifies the error of a failed operation from its
// structured fields (status, code, details[].reason), never from free text.
// Its message is the upstream message, scrubbed, URL-free and capped, unless
// the operation was blocked by policy, which gets a fixed message.
func operationError(raw json.RawMessage, key secrets.Secret) *chat.UpstreamError {
	var e opError
	_ = json.Unmarshal(raw, &e)
	status := strings.ToUpper(strings.TrimSpace(videoutil.Str(e.Status)))
	if status == "" {
		var n int
		if len(e.Code) > 0 && e.Code[0] != '"' && json.Unmarshal(e.Code, &n) == nil {
			status = rpcStatus[n]
		}
	}
	if isBlocked(raw) {
		return &chat.UpstreamError{Class: chat.ClassContentFilter, Message: "video provider refused the prompt (content policy)"}
	}
	var class chat.ErrClass
	switch status {
	case "RESOURCE_EXHAUSTED":
		class = chat.ClassRateLimited
		if isQuota(raw) {
			class = chat.ClassQuotaExhausted
		}
	case "UNAUTHENTICATED", "PERMISSION_DENIED":
		class = chat.ClassAuth
	case "DEADLINE_EXCEEDED":
		class = chat.ClassTimeout
	case "INVALID_ARGUMENT", "FAILED_PRECONDITION", "NOT_FOUND":
		class = chat.ClassBadRequest
	default:
		class = chat.ClassServer
	}
	msg := videoutil.Reason(videoutil.Str(e.Message), key)
	if msg == "" {
		msg = "video generation failed upstream"
	}
	return &chat.UpstreamError{Class: class, Message: msg}
}

// checkDownloadURL validates the result URI. The key is sent to it, so it
// must be on the API host, carry no userinfo and no key of its own.
func (a *Adapter) checkDownloadURL(raw string) (string, error) {
	u, err := a.urls.Check(raw)
	if err != nil {
		return "", err
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return "", videoutil.ErrBadURL
	}
	for name := range q {
		switch strings.ToLower(name) {
		case "key", "api_key", "apikey", "access_token":
			return "", videoutil.ErrBadURL
		}
	}
	return u.String(), nil
}

// keyHostOK reports whether the key may go to the result URI's host: only if
// the provider's base_url is itself on that host. A key configured for a
// gateway or proxy is never sent to Google, and the Google key is never sent
// to a URI the gateway handed out. It uses the same host rule as the result
// URI, so a test policy that relaxes one relaxes the other.
func (a *Adapter) keyHostOK(t chat.Target) bool {
	u, err := url.Parse(base(t))
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	return host != "" && (a.urls.HostOK == nil || a.urls.HostOK(host))
}

// Download implements tool.VideoAdapter. The result URI must be https on
// generativelanguage.googleapis.com and the provider's base_url must be on
// that host too (see keyHostOK). The key goes in the x-goog-api-key header only. The body is capped at tool.MaxDownloadBytes.
func (a *Adapter) Download(ctx context.Context, t chat.Target, key secrets.Secret, st tool.VideoStatus) (io.ReadCloser, string, error) {
	u, err := a.checkDownloadURL(st.DownloadURL)
	if err != nil {
		return nil, "", &chat.UpstreamError{Class: chat.ClassServer, Message: "provider returned an unacceptable download location"}
	}
	if !a.keyHostOK(t) {
		return nil, "", &chat.UpstreamError{Class: chat.ClassServer, Message: "download is not available through this provider base_url"}
	}
	var hdr map[string]string
	if key.Value != "" {
		hdr = map[string]string{keyHeader: key.Value}
	}
	return videoutil.Download(ctx, a.dl, u, hdr, key, a.maxDownload, true)
}
