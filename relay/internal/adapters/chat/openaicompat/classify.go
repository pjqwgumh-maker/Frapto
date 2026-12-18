// SPDX-License-Identifier: Apache-2.0
package openaicompat

import (
	"bytes"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
)

var contextLengthMarkers = [][]byte{
	[]byte("context_length"),
	[]byte("maximum context length"),
	[]byte("too many tokens"),
}

// Classify maps an upstream HTTP status and body to an error class.
func Classify(status int, body []byte) chat.ErrClass {
	switch status {
	case 429:
		return chat.ClassRateLimited
	case 401, 403:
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
	if status >= 400 && status < 500 {
		return chat.ClassBadRequest
	}
	return chat.ClassServer
}
