// SPDX-License-Identifier: Apache-2.0

// Package tool defines the search, image and video adapter interfaces and the
// helpers they share. Errors use chat.UpstreamError so that the router's
// health tracking and breakers treat tools and chat alike.
package tool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// MaxResponseBytes caps a JSON response body read by DoJSON (32 MiB).
const MaxResponseBytes = 32 << 20

// MaxErrorBodyBytes caps a non-2xx body passed to classify (64 KiB).
const MaxErrorBodyBytes = 64 << 10

// ErrTooLarge is returned when an upstream body exceeds its size cap.
var ErrTooLarge = errors.New("upstream response too large")

// MaxDownloadBytes caps a media body returned by VideoAdapter.Download (512 MiB).
const MaxDownloadBytes = 512 << 20

// SearchRequest is a provider-neutral web search.
type SearchRequest struct {
	Query          string
	MaxResults     int
	RecencyDays    int
	IncludeContent bool
}

// SearchResult is one hit.
type SearchResult struct {
	Title, URL, Snippet string
	Content             *string
	PublishedAt         string
}

// ImageRequest is a provider-neutral image generation request.
type ImageRequest struct {
	Prompt  string
	N       int
	Size    string
	Quality string
}

// Image is one generated image.
type Image struct {
	Data []byte
	MIME string
}

// ImageResponse holds the images and any request fields the adapter rounded,
// e.g. "size": "1024x1024".
type ImageResponse struct {
	Images   []Image
	Adjusted map[string]string
}

// VideoRequest is a provider-neutral video generation request.
type VideoRequest struct {
	Prompt      string
	DurationSec int
	AspectRatio string
	Resolution  string
}

// Video job states.
const (
	StateQueued    = "queued"
	StateRunning   = "running"
	StateSucceeded = "succeeded"
	StateFailed    = "failed"
)

// VideoStatus is the upstream state of a video job. DownloadURL may be a
// signed URL: it must never be stored, logged or returned to clients.
type VideoStatus struct {
	State       string // queued|running|succeeded|failed
	Progress    float64
	DownloadURL string
	Err         *chat.UpstreamError
}

// SearchAdapter talks to one kind of search provider.
type SearchAdapter interface {
	Search(ctx context.Context, t chat.Target, key secrets.Secret, req SearchRequest) ([]SearchResult, error)
}

// ImageAdapter talks to one kind of image provider.
type ImageAdapter interface {
	Generate(ctx context.Context, t chat.Target, key secrets.Secret, req ImageRequest) (*ImageResponse, error)
}

// VideoAdapter talks to one kind of video provider.
type VideoAdapter interface {
	Submit(ctx context.Context, t chat.Target, key secrets.Secret, req VideoRequest) (upstreamID string, err error)
	Poll(ctx context.Context, t chat.Target, key secrets.Secret, upstreamID string) (VideoStatus, error)
	// Download returns the media body, capped at MaxDownloadBytes, and its MIME type.
	Download(ctx context.Context, t chat.Target, key secrets.Secret, st VideoStatus) (io.ReadCloser, string, error)
}

// DurationRounder is implemented by video adapters that bill a different
// duration than the one requested (a provider that only makes 5 s or 9 s
// clips). EffectiveDuration returns the seconds Submit really asks for, and
// must be the same function Submit uses: the router prices a job with it so
// that the cost hold and the job's estimated cost match what is billed.
type DurationRounder interface {
	EffectiveDuration(sec int) int
}

// Scrub replaces every occurrence of the key value in msg with "***" and then
// truncates it to chat.MaxMessageLen characters.
func Scrub(msg string, key secrets.Secret) string {
	if key.Value != "" {
		msg = strings.ReplaceAll(msg, key.Value, "***")
	}
	return chat.TruncateMessage(msg)
}

// ScrubErr scrubs the key value out of e.Message (see Scrub). It returns a
// copy; nil stays nil. Use it on VideoStatus.Err before storing or logging.
func ScrubErr(e *chat.UpstreamError, key secrets.Secret) *chat.UpstreamError {
	if e == nil {
		return nil
	}
	c := *e
	c.Message = Scrub(c.Message, key)
	return &c
}

// LimitDownload wraps rc so that reading more than MaxDownloadBytes from it
// fails with ErrTooLarge instead of truncating silently.
func LimitDownload(rc io.ReadCloser) io.ReadCloser { return limitDownload(rc, MaxDownloadBytes) }

// LimitDownloadN is LimitDownload with a cap of n bytes, clamped to
// MaxDownloadBytes: it can only lower the cap. It exists so that tests can
// exercise the oversize path without a 512 MiB body; production code uses
// LimitDownload.
func LimitDownloadN(rc io.ReadCloser, n int64) io.ReadCloser {
	return limitDownload(rc, min(n, MaxDownloadBytes))
}

func limitDownload(rc io.ReadCloser, n int64) io.ReadCloser { return &capReader{rc: rc, left: n} }

type capReader struct {
	rc   io.ReadCloser
	left int64 // bytes still allowed
}

func (c *capReader) Read(p []byte) (int, error) {
	if c.left < 0 {
		return 0, ErrTooLarge
	}
	// Allow one byte past the cap so that an exact-size body ends with EOF.
	if int64(len(p)) > c.left+1 {
		p = p[:c.left+1]
	}
	n, err := c.rc.Read(p)
	c.left -= int64(n)
	if c.left < 0 {
		return n + int(c.left), ErrTooLarge
	}
	return n, err
}

func (c *capReader) Close() error { return c.rc.Close() }

// MaxImageBytes caps one generated image, decoded or downloaded (32 MiB).
const MaxImageBytes = 32 << 20

// DoJSON sends req and decodes a 2xx JSON body (at most MaxResponseBytes)
// into out (nil skips decoding). A non-2xx response becomes a
// *chat.UpstreamError from classify, which sees at most MaxErrorBodyBytes of
// the body, or from a status-based default when classify is nil or returns
// nil; Retry-After is copied into it. Every error message is passed through
// Scrub with key, and errors never contain the request URL. A cancelled or expired
// ctx is returned as ctx.Err() so that it is not counted as an upstream failure.
func DoJSON(ctx context.Context, c *http.Client, req *http.Request, key secrets.Secret, out any, classify func(*http.Response, []byte) *chat.UpstreamError) error {
	body, _, status, tooLarge, err := doBody(ctx, c, req, key, MaxResponseBytes, classify)
	if err != nil {
		return err
	}
	if tooLarge {
		return &chat.UpstreamError{Class: chat.ClassServer, Status: status, Message: ErrTooLarge.Error()}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		return &chat.UpstreamError{Class: chat.ClassServer, Status: status, Message: "invalid upstream response"}
	}
	return nil
}

// DoBytes is DoJSON for a binary body: it returns the 2xx body and its
// headers. A body longer than limit bytes (checked from Content-Length first,
// then while reading) is rejected with a fixed ErrTooLarge message, never
// truncated. Errors are classified and scrubbed exactly as in DoJSON.
func DoBytes(ctx context.Context, c *http.Client, req *http.Request, key secrets.Secret, limit int64, classify func(*http.Response, []byte) *chat.UpstreamError) ([]byte, http.Header, error) {
	body, hdr, status, tooLarge, err := doBody(ctx, c, req, key, limit, classify)
	if err != nil {
		return nil, nil, err
	}
	if tooLarge {
		return nil, nil, &chat.UpstreamError{Class: chat.ClassServer, Status: status, Message: ErrTooLarge.Error()}
	}
	return body, hdr, nil
}

// doBody sends req and returns a 2xx body of at most okLimit bytes (tooLarge
// reports a longer one). Non-2xx responses and transport failures come back as
// the errors documented on DoJSON.
func doBody(ctx context.Context, c *http.Client, req *http.Request, key secrets.Secret, okLimit int64, classify func(*http.Response, []byte) *chat.UpstreamError) (body []byte, hdr http.Header, status int, tooLarge bool, err error) {
	resp, err := c.Do(req.WithContext(ctx))
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, nil, 0, false, ctxErr
		}
		var oe *net.OpError
		if errors.As(err, &oe) && oe.Op == "dial" {
			// Never connected: the provider certainly did not see the request.
			return nil, nil, 0, false, &chat.UpstreamError{Class: chat.ClassServer, NotSent: true, Message: "upstream connection failed"}
		}
		var ne interface{ Timeout() bool }
		if errors.As(err, &ne) && ne.Timeout() {
			return nil, nil, 0, false, &chat.UpstreamError{Class: chat.ClassTimeout, Message: "upstream request timed out"}
		}
		return nil, nil, 0, false, &chat.UpstreamError{Class: chat.ClassServer, Message: "upstream request failed"}
	}
	defer func() { _ = resp.Body.Close() }()
	ok := resp.StatusCode >= 200 && resp.StatusCode <= 299
	limit := int64(MaxErrorBodyBytes)
	if ok {
		limit = okLimit
		if resp.ContentLength > limit {
			return nil, resp.Header, resp.StatusCode, true, nil
		}
	}
	body, err = io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, nil, 0, false, ctxErr
		}
		return nil, nil, 0, false, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "reading upstream response failed"}
	}
	tooLarge = int64(len(body)) > limit
	if tooLarge {
		body = body[:limit]
	}
	if !ok {
		var ue *chat.UpstreamError
		if classify != nil {
			ue = classify(resp, body)
		}
		if ue == nil {
			ue = classifyStatus(resp.StatusCode)
		}
		if ue.Status == 0 {
			ue.Status = resp.StatusCode
		}
		if ue.RetryAfter == "" {
			ue.RetryAfter = resp.Header.Get("Retry-After")
		}
		return nil, nil, resp.StatusCode, false, ScrubErr(ue, key)
	}
	return body, resp.Header, resp.StatusCode, tooLarge, nil
}

func classifyStatus(status int) *chat.UpstreamError {
	var class chat.ErrClass
	switch {
	case status == http.StatusTooManyRequests:
		class = chat.ClassRateLimited
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		class = chat.ClassAuth
	case status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout:
		class = chat.ClassTimeout
	case status >= 500:
		class = chat.ClassServer
	default:
		class = chat.ClassBadRequest
	}
	return &chat.UpstreamError{Class: class, Status: status, Message: fmt.Sprintf("upstream returned status %d", status)}
}
