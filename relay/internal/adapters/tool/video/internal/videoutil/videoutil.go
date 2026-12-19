// SPDX-License-Identifier: Apache-2.0

// Package videoutil holds what the video adapters share: HTTP clients that
// never follow redirects, provider-URL validation, a size-capped download that
// never sends more than the caller asks for, error classification, failure
// text scrubbing and duration rounding.
package videoutil

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/internal/errbody"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// RequestTimeout is a backstop for one submit or poll request. The job manager
// bounds each call with its own context as well.
const RequestTimeout = 2 * time.Minute

// MaxURLLen bounds a provider-supplied URL.
const MaxURLLen = 2048

// MaxFieldBytes bounds each string field read from a response.
const MaxFieldBytes = 4 << 10

// MaxReasonRunes bounds a failure reason kept from an upstream job.
const MaxReasonRunes = 200

func transport(p config.Policy) *http.Transport {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DialContext = (&net.Dialer{Timeout: p.ConnectTimeout.Duration, KeepAlive: 30 * time.Second}).DialContext
	return tr
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// NewClient returns the client for API calls: dial timeout from p, an overall
// backstop timeout, and no redirects (a redirect must never carry the key to
// another host; a 3xx comes back as a failed response).
func NewClient(p config.Policy) *http.Client {
	return &http.Client{Transport: transport(p), Timeout: RequestTimeout, CheckRedirect: noRedirect}
}

// NewDownloadClient returns the client for media downloads. It has no overall
// timeout (a large body may take a while; the caller's context bounds it) but
// does bound the wait for response headers. It never follows redirects.
func NewDownloadClient(p config.Policy) *http.Client {
	tr := transport(p)
	tr.ResponseHeaderTimeout = time.Minute
	return &http.Client{Transport: tr, CheckRedirect: noRedirect}
}

// URLPolicy says which provider-supplied URLs are acceptable. The zero value
// is the strict one: https, no userinfo, no IP literal, port 443 only, no
// single-label or local-only name (localhost, *.local, *.internal), any other
// host. Adapters set HostOK to narrow the host; tests relax the rest to reach
// httptest servers.
type URLPolicy struct {
	AllowHTTP bool                   // accept http as well as https
	AllowIP   bool                   // accept IP literals, non-443 ports and local names (tests)
	HostOK    func(host string) bool // host is lower-case, without port or trailing dot; nil accepts any
}

// ErrBadURL is the only error a rejected URL produces: it never echoes the URL.
var ErrBadURL = errors.New("unacceptable url")

// Check validates a provider-supplied URL and returns it parsed.
func (p URLPolicy) Check(raw string) (*url.URL, error) {
	if raw == "" || len(raw) > MaxURLLen {
		return nil, ErrBadURL
	}
	for i := 0; i < len(raw); i++ {
		if c := raw[i]; c <= ' ' || c == 0x7f || c == '\\' {
			return nil, ErrBadURL
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Opaque != "" {
		return nil, ErrBadURL
	}
	if u.Scheme != "https" && (!p.AllowHTTP || u.Scheme != "http") {
		return nil, ErrBadURL
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || (p.HostOK != nil && !p.HostOK(host)) {
		return nil, ErrBadURL
	}
	if !p.AllowIP {
		if net.ParseIP(host) != nil || strings.ContainsAny(host, "[]%") {
			return nil, ErrBadURL
		}
		if port := u.Port(); port != "" && port != "443" {
			return nil, ErrBadURL
		}
		if internalName(host) {
			return nil, ErrBadURL
		}
	}
	return u, nil
}

// internalName reports whether host (lower case, no trailing dot) is a name
// that cannot be a public CDN: a single label ("intranet", "localhost") or a
// name under a local-only suffix.
func internalName(host string) bool {
	if !strings.Contains(host, ".") {
		return true
	}
	for _, suffix := range []string{".localhost", ".local", ".internal"} {
		if strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}

// Str reads a JSON string field leniently: anything else is empty, long values
// are cut at MaxFieldBytes.
func Str(raw json.RawMessage) string {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return ""
	}
	if len(s) > MaxFieldBytes {
		return s[:MaxFieldBytes]
	}
	return s
}

// Obj reports whether raw is a JSON object.
func Obj(raw json.RawMessage) bool { return len(raw) > 0 && raw[0] == '{' }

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

var tokenRe = regexp.MustCompile(`^[A-Za-z0-9:._-]{1,32}$`)

// ValidToken reports whether s is safe to forward as a request parameter such
// as an aspect ratio ("16:9") or a resolution ("720p").
func ValidToken(s string) bool { return tokenRe.MatchString(s) }

// Nearest returns the option closest to n; between two equally close options
// it picks the larger one. options must be ascending and non-empty.
func Nearest(n int, options ...int) int {
	best := options[0]
	for _, o := range options[1:] {
		if abs(o-n) <= abs(best-n) {
			best = o
		}
	}
	return best
}

func abs(n int) int {
	if n < 0 {
		return -n
	}
	return n
}

// NotNotSent clears NotSent on an error from a step after the provider has
// received the request.
func NotNotSent(err error) error {
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.NotSent {
		c := *ue
		c.NotSent = false
		return &c
	}
	return err
}

// PollError post-processes an error from a poll request. A poll is not a
// submit, so NotSent is cleared. A quota or credits answer becomes a rate
// limit: the job is already running (and billed) upstream, and the job manager
// ends a job on a non-transient class but keeps polling on a rate limit.
// Authentication failures and unknown jobs still end it.
func PollError(err error) error {
	err = NotNotSent(err)
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.Class == chat.ClassQuotaExhausted {
		c := *ue
		c.Class = chat.ClassRateLimited
		return &c
	}
	return err
}

// Submitted post-processes an error from the submit request. Router fallback
// treats "Status != 0" as "the provider answered and did not accept", so an
// error on a 2xx answer (an unreadable body, an id we cannot use) must not
// carry the status: the provider did accept and may bill the job.
func Submitted(err error) error {
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.Status >= 200 && ue.Status < 300 {
		c := *ue
		c.Status = 0
		c.NotSent = false
		return &c
	}
	return err
}

var (
	urlRe = regexp.MustCompile(`(?i)\b(?:[a-z][a-z0-9+.-]*://|www\.)\S*`)
	// hostPathRe catches bare "host.tld/path" forms.
	hostPathRe = regexp.MustCompile(`(?i)\b[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?/\S*`)
)

// Reason makes an upstream failure text fit to store: the key value is masked,
// anything URL-like becomes "[url]", control characters and runs of white
// space collapse to one space, and the result is cut to MaxReasonRunes.
func Reason(s string, key secrets.Secret) string {
	if key.Value != "" {
		s = strings.ReplaceAll(s, key.Value, "***")
	}
	s = urlRe.ReplaceAllString(s, "[url]")
	s = hostPathRe.ReplaceAllString(s, "[url]")
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return ' '
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if r := []rune(s); len(r) > MaxReasonRunes {
		s = string(r[:MaxReasonRunes])
	}
	return tool.Scrub(s, key)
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

// Fields returns the string values found under any of keys (lower case)
// anywhere in a JSON body.
func Fields(body []byte, keys map[string]bool) []string { return errbody.Fields(body, keys) }

// IsQuotaBody reports whether an error body says credits or plan quota ran out.
func IsQuotaBody(body []byte) bool { return errbody.IsQuotaBody(body) }

var quotaCodeKeys = map[string]bool{"code": true}

// Classify maps a non-2xx video API response to an UpstreamError. extra (may
// be nil) sees the response first and may return its own verdict. The message
// is fixed: an upstream body can echo the prompt.
func Classify(status int, body []byte, extra func(status int, body []byte) *chat.UpstreamError) *chat.UpstreamError {
	if extra != nil {
		if ue := extra(status, body); ue != nil {
			if ue.Status == 0 {
				ue.Status = status
			}
			return ue
		}
	}
	mk := func(c chat.ErrClass, msg string) *chat.UpstreamError {
		return &chat.UpstreamError{Class: c, Status: status, Message: msg}
	}
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return mk(chat.ClassAuth, "video provider rejected the credentials")
	case status == http.StatusPaymentRequired:
		return mk(chat.ClassQuotaExhausted, "video provider credits exhausted")
	case status == http.StatusTooManyRequests:
		if errbody.IsQuotaBody(body) {
			return mk(chat.ClassQuotaExhausted, "video provider quota exhausted")
		}
		return mk(chat.ClassRateLimited, "video provider rate limited the request")
	case status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout:
		return mk(chat.ClassTimeout, "video provider timed out")
	case status >= 500:
		return mk(chat.ClassServer, "video provider error")
	case status >= 400:
		// A 400 is quota only when its code field says so: its message can
		// echo the prompt, and a wrong verdict would park the key.
		if status == http.StatusBadRequest && FieldEquals(body, quotaCodeKeys, "billing_hard_limit_reached", "insufficient_quota") {
			return mk(chat.ClassQuotaExhausted, "video provider quota exhausted")
		}
		return mk(chat.ClassBadRequest, "video provider rejected the request")
	}
	return mk(chat.ClassServer, "unexpected video provider status")
}

// Download GETs rawURL (already validated by the caller) with exactly the
// headers in hdr and returns the body, capped at limit bytes, and its MIME
// type. A body that is longer fails with tool.ErrTooLarge, up front when
// Content-Length says so and otherwise while it is read; it is never silently
// truncated. When authStatus is true, 401 and 403 answers are auth failures
// (the key was sent); otherwise every failure is a plain server error, since a
// refused or expired signed URL says nothing about the key. Errors never
// contain the URL.
func Download(ctx context.Context, c *http.Client, rawURL string, hdr map[string]string, key secrets.Secret, limit int64, authStatus bool) (io.ReadCloser, string, error) {
	limit = min(limit, tool.MaxDownloadBytes) // a caller can lower the cap, never raise it
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "", &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid download location"}
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := c.Do(req)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, "", ctxErr
		}
		var ne interface{ Timeout() bool }
		if errors.As(err, &ne) && ne.Timeout() {
			return nil, "", &chat.UpstreamError{Class: chat.ClassTimeout, Message: "video download timed out"}
		}
		return nil, "", &chat.UpstreamError{Class: chat.ClassServer, Message: "video download failed"}
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, tool.MaxErrorBodyBytes))
		_ = resp.Body.Close()
		class := chat.ClassServer
		switch {
		case authStatus && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden):
			class = chat.ClassAuth
		case resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode == http.StatusGatewayTimeout:
			class = chat.ClassTimeout
		}
		return nil, "", tool.ScrubErr(&chat.UpstreamError{Class: class, Status: resp.StatusCode, Message: "video download failed"}, key)
	}
	if resp.ContentLength > limit {
		_ = resp.Body.Close()
		return nil, "", tool.ErrTooLarge
	}
	mt, ok := videoMIME(resp.Header.Get("Content-Type"))
	if !ok {
		_ = resp.Body.Close()
		return nil, "", &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "video download was not a video"}
	}
	return tool.LimitDownloadN(resp.Body, limit), mt, nil
}

// videoMIME accepts video/* and a generic binary type (taken to be MP4).
func videoMIME(ct string) (string, bool) {
	if strings.TrimSpace(ct) == "" {
		return "video/mp4", true
	}
	mt, _, err := mime.ParseMediaType(ct)
	if err != nil {
		return "", false
	}
	switch {
	case strings.HasPrefix(mt, "video/"):
		return mt, true
	case mt == "application/octet-stream" || mt == "binary/octet-stream":
		return "video/mp4", true
	}
	return "", false
}
