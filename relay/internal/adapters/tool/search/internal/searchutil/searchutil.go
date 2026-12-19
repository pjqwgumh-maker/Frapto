// SPDX-License-Identifier: Apache-2.0

// Package searchutil holds the HTTP client, error classification and small
// helpers shared by the search adapters.
package searchutil

import (
	"net"
	"net/http"
	"strings"
	"time"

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

// IsQuotaBody reports whether an error body says the plan or credits ran out.
func IsQuotaBody(body []byte) bool {
	s := string(body)
	if chat.IsQuotaMessage(s) {
		return true
	}
	m := strings.ToLower(s)
	return strings.Contains(m, "not enough credits") || strings.Contains(m, "out of credits") ||
		strings.Contains(m, "credits exhausted") || strings.Contains(m, "plan limit") ||
		strings.Contains(m, "usage limit")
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
