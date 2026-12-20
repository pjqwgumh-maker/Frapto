// SPDX-License-Identifier: Apache-2.0

package config

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MaxKeyValueChars is the longest key value (in characters) Relay stores.
const MaxKeyValueChars = 2048

// keyNameRe is the charset of the name of a key stored by Relay.
var keyNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// CheckKeyInput is the one validation of a key to store, shared by the Admin
// API and the CLI. It returns the value trimmed (a paste often brings a
// trailing newline) and, when the input is refused, a message that never
// repeats the value. Name charset, a name that looks like a credential (a
// name is shown and logged), and a value of 1 to MaxKeyValueChars characters
// without control characters are checked.
func CheckKeyInput(name, value string) (clean, problem string) {
	value = strings.TrimSpace(value)
	n := utf8.RuneCountInString(value)
	switch {
	case !keyNameRe.MatchString(name):
		return "", "name must be 1 to 64 characters: letters and digits, then letters, digits, '.', '_' or '-'"
	case n == 0:
		return "", "value must not be empty"
	case n > MaxKeyValueChars:
		return "", fmt.Sprintf("value must be at most %d characters", MaxKeyValueChars)
	case strings.IndexFunc(value, unicode.IsControl) >= 0:
		return "", "value must not contain control characters or line breaks"
	case SecretShapedName(name) || strings.Contains(name, value):
		return "", "name looks like a credential; a key's name is shown and logged, so it must not be a secret"
	}
	return value, ""
}
