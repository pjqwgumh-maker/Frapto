// SPDX-License-Identifier: Apache-2.0

// Package searchutil holds the HTTP client, error classification and small
// helpers shared by the search adapters.
package searchutil

import (
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// RequestTimeout bounds one search request.
const RequestTimeout = 30 * time.Second

// NewClient returns an http.Client whose dial timeout is p.ConnectTimeout.
// Redirects are not followed: a search API has no reason to redirect, and a
// redirect must never carry the key to another host.
func NewClient(p config.Policy) *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DialContext = (&net.Dialer{Timeout: p.ConnectTimeout.Duration, KeepAlive: 30 * time.Second}).DialContext
	return &http.Client{
		Transport:     tr,
		Timeout:       RequestTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// MaxFieldBytes caps each text field taken from a search response.
const MaxFieldBytes = 64 << 10

// Cap truncates s to MaxFieldBytes on a UTF-8 boundary.
func Cap(s string) string {
	if len(s) <= MaxFieldBytes {
		return s
	}
	n := MaxFieldBytes
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// Str is a string field that tolerates any JSON type: strings are kept (capped
// to MaxFieldBytes), numbers keep their literal text, everything else becomes
// empty. One odd field therefore never fails a whole response.
type Str string

// UnmarshalJSON implements json.Unmarshaler. It never returns an error.
func (s *Str) UnmarshalJSON(b []byte) error {
	*s = ""
	if len(b) == 0 {
		return nil
	}
	switch c := b[0]; {
	case c == '"':
		var v string
		if json.Unmarshal(b, &v) == nil {
			*s = Str(Cap(v))
		}
	case c == '-' || (c >= '0' && c <= '9'):
		*s = Str(Cap(string(b)))
	}
	return nil
}

// DecodeItems decodes each raw element into T, skipping elements that are not
// decodable (for example a string or null where an object is expected).
func DecodeItems[T any](raws []json.RawMessage) []T {
	out := make([]T, 0, len(raws))
	for _, r := range raws {
		var v T
		if len(r) == 0 || r[0] != '{' || json.Unmarshal(r, &v) != nil {
			continue
		}
		out = append(out, v)
	}
	return out
}

// errorTextKeys are the JSON keys whose string values describe an error.
var errorTextKeys = map[string]bool{"code": true, "message": true, "error": true, "detail": true, "msg": true, "description": true}

// errorStrings returns the values of the code/message-like string fields of a
// JSON error body, skipping "meta" objects (which carry plan numbers such as
// quota_limit and say nothing about why the request failed). Non-JSON bodies
// yield nothing.
func errorStrings(body []byte) []string {
	var v any
	if json.Unmarshal(body, &v) != nil {
		return nil
	}
	var out []string
	var walk func(v any, key string)
	walk = func(v any, key string) {
		switch t := v.(type) {
		case map[string]any:
			for k, val := range t {
				lk := strings.ToLower(k)
				if lk == "meta" {
					continue
				}
				walk(val, lk)
			}
		case []any:
			for _, e := range t {
				walk(e, key)
			}
		case string:
			if errorTextKeys[key] {
				out = append(out, t)
			}
		}
	}
	walk(v, "")
	return out
}

// quotaPhrases are unambiguous signs of exhausted credits or quota.
var quotaPhrases = []string{"not enough credits", "insufficient credits", "out of credits", "credits exhausted", "insufficient_quota", "quota exhausted", "quota exceeded"}

// rateWords mark a message as a transient rate limit even if it mentions quota.
var rateWords = []string{"rate limit", "per second", "per minute", "too many requests"}

// IsQuotaBody reports whether an error body says the plan or credits ran out.
// Only the code/message-like string fields of a JSON body are inspected, and
// anything ambiguous is not quota (a wrong "quota" verdict parks the key until
// UTC midnight). Brave codes QUOTA_LIMITED and RATE_LIMITED are authoritative.
func IsQuotaBody(body []byte) bool {
	strs := errorStrings(body)
	for _, s := range strs {
		switch strings.ToUpper(strings.TrimSpace(s)) {
		case "QUOTA_LIMITED":
			return true
		case "RATE_LIMITED":
			return false
		}
	}
	for _, s := range strs {
		m := strings.ToLower(s)
		rate := false
		for _, w := range rateWords {
			if strings.Contains(m, w) {
				rate = true
				break
			}
		}
		if rate {
			continue
		}
		for _, p := range quotaPhrases {
			if strings.Contains(m, p) {
				return true
			}
		}
	}
	return false
}

// Classify maps a non-2xx status and body to an UpstreamError using the shared
// classes. quotaStatuses lists provider-specific statuses that always mean the
// plan is exhausted (e.g. Tavily 432/433). The message is fixed so the upstream
// body (which may echo the query) never reaches an error.
func Classify(status int, body []byte, quotaStatuses ...int) *chat.UpstreamError {
	for _, q := range quotaStatuses {
		if status == q {
			return ue(chat.ClassQuotaExhausted, status, "search plan limit reached")
		}
	}
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return ue(chat.ClassAuth, status, "search provider rejected the credentials")
	case status == http.StatusTooManyRequests:
		if IsQuotaBody(body) {
			return ue(chat.ClassQuotaExhausted, status, "search quota exhausted")
		}
		return ue(chat.ClassRateLimited, status, "search provider rate limited the request")
	case status == http.StatusPaymentRequired:
		return ue(chat.ClassQuotaExhausted, status, "search quota exhausted")
	case status >= 500:
		return ue(chat.ClassServer, status, "search provider error")
	case status >= 400:
		// Serper reports exhausted credits as 400.
		if status == http.StatusBadRequest && IsQuotaBody(body) {
			return ue(chat.ClassQuotaExhausted, status, "search quota exhausted")
		}
		return ue(chat.ClassBadRequest, status, "search provider rejected the request")
	}
	return ue(chat.ClassServer, status, "unexpected search provider status")
}

func ue(c chat.ErrClass, status int, msg string) *chat.UpstreamError {
	return &chat.UpstreamError{Class: c, Status: status, Message: msg}
}

// RecencyBucket maps recency days to 0 (none), 1 (day), 7 (week), 31 (month)
// or 365 (year): the smallest bucket that covers the request.
func RecencyBucket(days int) int {
	switch {
	case days <= 0:
		return 0
	case days <= 1:
		return 1
	case days <= 7:
		return 7
	case days <= 31:
		return 31
	}
	return 365
}
