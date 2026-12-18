// SPDX-License-Identifier: Apache-2.0
package openaicompat

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ListModels returns the IDs from GET {base_url}/models.
func (a *Adapter) ListModels(ctx context.Context, p *config.Provider, key secrets.Secret) ([]string, error) {
	hr, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(p.BaseURL, "/")+"/models", nil)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid upstream request"}
	}
	for k, v := range p.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("Authorization", "Bearer "+key.Value)
	}
	resp, err := a.client.Do(hr)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &chat.UpstreamError{Class: chat.ClassTimeout, Message: "upstream connection failed"}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, statusError(resp)
	}
	var body struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxBodyLen)).Decode(&body); err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "invalid JSON from upstream"}
	}
	out := make([]string, 0, len(body.Data))
	for _, m := range body.Data {
		if m.ID != "" {
			out = append(out, m.ID)
		}
	}
	return out, nil
}
