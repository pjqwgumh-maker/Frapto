// SPDX-License-Identifier: Apache-2.0
package gemini

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
)

type gError struct {
	Error *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
		Status  string `json:"status"`
	} `json:"error"`
}

// isDailyQuota reports whether a RESOURCE_EXHAUSTED body names a per-day quota.
func isDailyQuota(body []byte) bool {
	m := bytes.ToLower(body)
	if !bytes.Contains(m, []byte("quota")) {
		return false
	}
	for _, s := range []string{"perday", "per day", "daily"} {
		if bytes.Contains(m, []byte(s)) {
			return true
		}
	}
	return false
}

// Classify maps an upstream HTTP status and Gemini error body to an error class.
func Classify(status int, body []byte) chat.ErrClass {
	var ge gError
	_ = json.Unmarshal(body, &ge)
	var gstatus string
	if ge.Error != nil {
		gstatus = ge.Error.Status
	}
	if bytes.Contains(body, []byte("API_KEY_INVALID")) {
		return chat.ClassAuth
	}
	switch {
	case status == 429 || gstatus == "RESOURCE_EXHAUSTED":
		if isDailyQuota(body) {
			return chat.ClassQuotaExhausted
		}
		return chat.ClassRateLimited
	case status == 401 || status == 403 || gstatus == "PERMISSION_DENIED" || gstatus == "UNAUTHENTICATED":
		return chat.ClassAuth
	case status >= 500 || gstatus == "UNAVAILABLE" || gstatus == "INTERNAL":
		return chat.ClassServer
	case status == 400:
		if strings.Contains(strings.ToLower(string(body)), "exceeds the maximum number of tokens") {
			return chat.ClassContextLength
		}
		return chat.ClassBadRequest
	case status >= 400:
		return chat.ClassBadRequest
	}
	return chat.ClassServer
}
