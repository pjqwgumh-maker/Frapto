// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"bytes"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
)

var contextLengthMarkers = [][]byte{
	[]byte("prompt is too long"),
	[]byte("context limit"),
	[]byte("context window"),
}

// Classify maps an upstream HTTP status and body to an error class.
func Classify(status int, body []byte) chat.ErrClass {
	switch status {
	case 429:
		if chat.IsQuotaMessage(string(body)) {
			return chat.ClassQuotaExhausted
		}
		return chat.ClassRateLimited
	case 401, 403:
		return chat.ClassAuth
	case 500, 502, 503, 504, 529:
		return chat.ClassServer
	case 400:
		lower := bytes.ToLower(body)
		for _, m := range contextLengthMarkers {
			if bytes.Contains(lower, m) {
				return chat.ClassContextLength
			}
		}
		return chat.ClassBadRequest
	}
	if status >= 400 && status < 500 {
		return chat.ClassBadRequest
	}
	return chat.ClassServer
}

// classifyStreamError maps the error type of an in-stream "error" event.
func classifyStreamError(typ, msg string) chat.ErrClass {
	switch typ {
	case "rate_limit_error":
		if chat.IsQuotaMessage(msg) {
			return chat.ClassQuotaExhausted
		}
		return chat.ClassRateLimited
	case "authentication_error", "permission_error":
		return chat.ClassAuth
	case "invalid_request_error":
		return Classify(400, []byte(msg))
	}
	return chat.ClassServer
}
