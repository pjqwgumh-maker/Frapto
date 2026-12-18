// SPDX-License-Identifier: Apache-2.0
package chat

import (
	"fmt"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ResolveHeaders returns p with every header value of the form keychain:,
// env: or file: replaced by the secret it names. p itself (part of the
// immutable config snapshot) is never modified; p is returned as is when no
// header is a reference. Errors name the header, never a value.
func ResolveHeaders(res *secrets.Resolver, p *config.Provider) (*config.Provider, error) {
	var out map[string]string
	for k, v := range p.Headers {
		if !config.IsSecretRef(v) {
			continue
		}
		if out == nil {
			out = make(map[string]string, len(p.Headers))
			for k2, v2 := range p.Headers {
				out[k2] = v2
			}
		}
		pr, err := secrets.ParseRef(v)
		if err != nil {
			return nil, fmt.Errorf("header %s: %w", k, err)
		}
		s, err := res.Resolve(pr)
		if err != nil {
			return nil, fmt.Errorf("header %s: %w", k, err)
		}
		out[k] = s.Value
	}
	if out == nil {
		return p, nil
	}
	cp := *p
	cp.Headers = out
	return &cp, nil
}
