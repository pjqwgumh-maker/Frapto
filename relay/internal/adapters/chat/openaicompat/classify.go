// SPDX-License-Identifier: Apache-2.0
package openaicompat

import (
	"bytes"
	"regexp"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
)

// authTerms marks 403 bodies that are about the caller (IP, account, key)
// rather than the content, even if they contain words like "blocked".
var authTerms = regexp.MustCompile(`(?i)\b(ip|account|api[ _-]?key)\b`)

var contextLengthMarkers = [][]byte{
	[]byte("context_length"),
	[]byte("maximum context length"),
	[]byte("too many tokens"),
}

// Classify maps an upstream HTTP status and body to an error class.
func Classify(status int, body []byte) chat.ErrClass {
	switch status {
	case 429:
		if chat.IsQuotaMessage(string(body)) {
			return chat.ClassQuotaExhausted
		}
		return chat.ClassRateLimited
	case 403:
		if chat.IsContentFilterMessage(string(body)) && !authTerms.Match(body) {
			return chat.ClassContentFilter
		}
		return chat.ClassAuth
	case 401:
		return chat.ClassAuth
	case 500, 502, 503, 504, 529:
		return chat.ClassServer
	}
	if status == 400 {
		lower := bytes.ToLower(body)
		for _, m := range contextLengthMarkers {
			if bytes.Contains(lower, m) {
				return chat.ClassContextLength
			}
		}
	}
	if status == 400 && chat.IsContentFilterMessage(string(body)) {
		return chat.ClassContentFilter
	}
	if status >= 400 && status < 500 {
		return chat.ClassBadRequest
	}
	return chat.ClassServer
}
