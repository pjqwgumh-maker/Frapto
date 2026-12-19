// SPDX-License-Identifier: Apache-2.0

// Package imageutil holds the HTTP client, size rounding, error
// classification, image decoding and multi-call sequencing shared by the image
// adapters.
package imageutil

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/internal/errbody"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// RequestTimeout is a backstop for one HTTP request; the real bound is the
// request context (spec §5.1: image_wait).
const RequestTimeout = 5 * time.Minute

// NewClient returns an http.Client whose dial timeout is p.ConnectTimeout.
// Redirects are never followed: a followed redirect could carry the key to
// another host, so a 3xx is returned to the caller as a failed response.
func NewClient(p config.Policy) *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DialContext = (&net.Dialer{Timeout: p.ConnectTimeout.Duration, KeepAlive: 30 * time.Second}).DialContext
	return &http.Client{
		Transport:     tr,
		Timeout:       RequestTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// Entry is one size a provider supports. Label is an optional provider
// token for it (an aspect ratio such as "16:9").
type Entry struct {
	W, H  int
	Label string
}

// String returns the entry as "WxH".
func (e Entry) String() string { return fmt.Sprintf("%dx%d", e.W, e.H) }

// ParseSize reads "WxH" (either case of x); anything else is not ok.
func ParseSize(s string) (w, h int, ok bool) {
	a, b, found := strings.Cut(strings.ToLower(strings.TrimSpace(s)), "x")
	if !found {
		return 0, 0, false
	}
	w, err1 := strconv.Atoi(a)
	h, err2 := strconv.Atoi(b)
	if err1 != nil || err2 != nil || w <= 0 || h <= 0 {
		return 0, 0, false
	}
	return w, h, true
}

// Round picks the entry of table whose aspect ratio is nearest to the request
// (compared on a log scale), and among equal aspects the nearest area. ok is
// false when req is empty or unparsable (nothing to round: the provider
// default applies). adjusted reports that the chosen entry is not exactly the
// requested size.
func Round(table []Entry, req string) (e Entry, adjusted, ok bool) {
	w, h, parsed := ParseSize(req)
	if !parsed || len(table) == 0 {
		return Entry{}, false, false
	}
	const eps = 1e-9
	wantAspect := math.Log(float64(w) / float64(h))
	wantArea := math.Log(float64(w) * float64(h))
	best, bestA, bestS := table[0], math.Inf(1), math.Inf(1)
	for _, c := range table {
		da := math.Abs(math.Log(float64(c.W)/float64(c.H)) - wantAspect)
		ds := math.Abs(math.Log(float64(c.W)*float64(c.H)) - wantArea)
		if da < bestA-eps || (da <= bestA+eps && ds < bestS) {
			best, bestA, bestS = c, da, ds
		}
	}
	return best, best.W != w || best.H != h, true
}

// Classify maps a non-2xx image API response to an UpstreamError. moderated
// (may be nil) says whether a 4xx body is a content-moderation refusal. The
// message is fixed: an upstream body can echo the prompt.
func Classify(status int, body []byte, moderated func([]byte) bool) *chat.UpstreamError {
	mk := func(c chat.ErrClass, msg string) *chat.UpstreamError {
		return &chat.UpstreamError{Class: c, Status: status, Message: msg}
	}
	if moderated != nil && status >= 400 && status < 500 && status != http.StatusUnauthorized &&
		status != http.StatusPaymentRequired && status != http.StatusTooManyRequests && moderated(body) {
		return mk(chat.ClassContentFilter, "image provider refused the prompt (content policy)")
	}
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return mk(chat.ClassAuth, "image provider rejected the credentials")
	case status == http.StatusPaymentRequired:
		return mk(chat.ClassQuotaExhausted, "image provider credits exhausted")
	case status == http.StatusTooManyRequests:
		if errbody.IsQuotaBody(body) {
			return mk(chat.ClassQuotaExhausted, "image provider quota exhausted")
		}
		return mk(chat.ClassRateLimited, "image provider rate limited the request")
	case status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout:
		return mk(chat.ClassTimeout, "image provider timed out")
	case status >= 500:
		return mk(chat.ClassServer, "image provider error")
	case status >= 400:
		if status == http.StatusBadRequest && errbody.IsQuotaBody(body) {
			return mk(chat.ClassQuotaExhausted, "image provider quota exhausted")
		}
		return mk(chat.ClassBadRequest, "image provider rejected the request")
	}
	return mk(chat.ClassServer, "unexpected image provider status")
}

// FieldEquals reports whether any string under one of keys in the JSON body
// equals (case-insensitively) one of values. Free text is never searched, so a
// prompt echoed into a message cannot trigger it.
func FieldEquals(body []byte, keys map[string]bool, values ...string) bool {
	for _, s := range errbody.Fields(body, keys) {
		s = strings.TrimSpace(s)
		for _, v := range values {
			if strings.EqualFold(s, v) {
				return true
			}
		}
	}
	return false
}

// FieldContains is FieldEquals with a substring match on the (lower-cased)
// field values, for providers that signal moderation in a message.
func FieldContains(body []byte, keys map[string]bool, phrases ...string) bool {
	for _, s := range errbody.Fields(body, keys) {
		s = strings.ToLower(s)
		for _, p := range phrases {
			if strings.Contains(s, p) {
				return true
			}
		}
	}
	return false
}

// ErrBadImage marks a payload that is not a usable image (not base64, not an
// image format). Callers skip such elements.
var ErrBadImage = errors.New("not a valid image")

// Sniff returns the MIME type of data when it is a PNG, JPEG, WebP or GIF.
func Sniff(data []byte) (string, bool) {
	if len(data) == 0 {
		return "", false
	}
	m := http.DetectContentType(data)
	switch m {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return m, true
	}
	return "", false
}

// MakeImage wraps image bytes after sniffing their type. It returns
// tool.ErrTooLarge for more than tool.MaxImageBytes and ErrBadImage when the
// bytes are not an image.
func MakeImage(data []byte) (tool.Image, error) {
	if len(data) > tool.MaxImageBytes {
		return tool.Image{}, tool.ErrTooLarge
	}
	m, ok := Sniff(data)
	if !ok {
		return tool.Image{}, ErrBadImage
	}
	return tool.Image{Data: data, MIME: m}, nil
}

// DecodeB64 decodes a JSON string holding a base64 image. The size is checked
// before the payload is unquoted and again before it is decoded, so an
// oversized value is rejected (tool.ErrTooLarge), never truncated and never
// fully materialised. Anything else wrong gives ErrBadImage.
func DecodeB64(raw json.RawMessage) (tool.Image, error) {
	maxEnc := base64.StdEncoding.EncodedLen(tool.MaxImageBytes)
	if len(raw) < 2 || raw[0] != '"' {
		return tool.Image{}, ErrBadImage
	}
	if len(raw) > 2*maxEnc+2 { // generous: JSON may escape "/" as "\/"
		return tool.Image{}, tool.ErrTooLarge
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return tool.Image{}, ErrBadImage
	}
	if len(s) > maxEnc {
		return tool.Image{}, tool.ErrTooLarge
	}
	data, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		data, err = base64.RawStdEncoding.DecodeString(s)
		if err != nil {
			return tool.Image{}, ErrBadImage
		}
	}
	return MakeImage(data)
}

// Batches splits n images into calls of at most per images each. n < 1 counts
// as one image.
func Batches(n, per int) []int {
	n = max(n, 1)
	per = max(per, 1)
	var out []int
	for n > 0 {
		k := min(n, per)
		out = append(out, k)
		n -= k
	}
	return out
}

// Sequential runs fn once per batch size, in order, and joins the images. If
// any call fails the images already produced are discarded and the error is
// returned; the calls that did succeed were billed, so that is logged as a
// warning (provider ID and counts only, never prompt, key or URLs). A ctx that
// ends between calls stops the sequence with ctx.Err().
func Sequential(ctx context.Context, log *slog.Logger, providerID string, batches []int, fn func(ctx context.Context, n int) ([]tool.Image, error)) ([]tool.Image, error) {
	var out []tool.Image
	total, done := 0, 0
	for _, b := range batches {
		total += b
	}
	for _, b := range batches {
		err := ctx.Err()
		var imgs []tool.Image
		if err == nil {
			imgs, err = fn(ctx, b)
		}
		if err != nil {
			if done > 0 {
				if log == nil {
					log = slog.Default()
				}
				log.Warn("image generation failed after earlier calls succeeded; results discarded, earlier calls were billed",
					"provider", providerID, "completed", done, "requested", total)
				// The provider did receive earlier calls: "never sent" no longer holds.
				var ue *chat.UpstreamError
				if errors.As(err, &ue) && ue.NotSent {
					c := *ue
					c.NotSent = false
					err = &c
				}
			}
			return nil, err
		}
		out = append(out, imgs...)
		done += b
	}
	return out, nil
}

// ValidModel reports whether model is safe to place in a URL path segment:
// 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit.
func ValidModel(model string) bool {
	if model == "" || len(model) > 64 {
		return false
	}
	for i := 0; i < len(model); i++ {
		c := model[i]
		alnum := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
		if !alnum && (i == 0 || (c != '.' && c != '_' && c != '-')) {
			return false
		}
	}
	return true
}
