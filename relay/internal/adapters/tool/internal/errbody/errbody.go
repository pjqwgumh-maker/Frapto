// SPDX-License-Identifier: Apache-2.0

// Package errbody inspects the JSON error bodies of tool providers. Only the
// values of named string fields are ever looked at, never free text, so a
// prompt or query echoed into a body cannot steer a classification.
package errbody

import (
	"encoding/json"
	"strings"
)

// errorTextKeys are the JSON keys whose string values describe an error.
var errorTextKeys = map[string]bool{"code": true, "message": true, "error": true, "detail": true, "msg": true, "description": true}

// Fields returns the string values found under any of keys (compared in lower
// case) anywhere in a JSON body, including inside arrays. Objects named "meta"
// are skipped: they carry plan numbers such as quota_limit and say nothing
// about why the request failed. Non-JSON bodies yield nothing.
func Fields(body []byte, keys map[string]bool) []string {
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
			if keys[key] {
				out = append(out, t)
			}
		}
	}
	walk(v, "")
	return out
}

// Strings is Fields for the code/message-like keys.
func Strings(body []byte) []string { return Fields(body, errorTextKeys) }

// quotaPhrases are unambiguous signs of exhausted credits or quota.
var quotaPhrases = []string{"not enough credits", "insufficient credits", "out of credits", "credits exhausted", "insufficient_quota", "billing_hard_limit_reached", "quota exhausted", "quota exceeded"}

// rateWords mark a message as a transient rate limit even if it mentions quota.
var rateWords = []string{"rate limit", "per second", "per minute", "too many requests"}

// IsQuotaBody reports whether an error body says the plan or credits ran out.
// Only the code/message-like string fields of a JSON body are inspected, and
// anything ambiguous is not quota (a wrong "quota" verdict parks the key until
// UTC midnight). Brave codes QUOTA_LIMITED and RATE_LIMITED are authoritative.
func IsQuotaBody(body []byte) bool {
	strs := Strings(body)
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
