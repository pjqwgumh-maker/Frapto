// SPDX-License-Identifier: Apache-2.0
package gemini

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// maxModelPages bounds pagination of the model list.
const maxModelPages = 20

// ListModels returns the models from GET /v1beta/models that support
// generateContent, with the "models/" prefix removed. The key is sent in the
// x-goog-api-key header, never in the URL.
func (a *Adapter) ListModels(ctx context.Context, p *config.Provider, key secrets.Secret) ([]string, error) {
	base := p.BaseURL
	if base == "" {
		base = DefaultBaseURL
	}
	base = strings.TrimRight(base, "/") + "/v1beta/models?pageSize=1000"
	var out []string
	token := ""
	for page := 0; page < maxModelPages; page++ {
		u := base
		if token != "" {
			u += "&pageToken=" + url.QueryEscape(token)
		}
		var body struct {
			Models []struct {
				Name    string   `json:"name"`
				Methods []string `json:"supportedGenerationMethods"`
			} `json:"models"`
			NextPageToken string `json:"nextPageToken"`
		}
		if err := a.getJSON(ctx, u, p, key, &body); err != nil {
			return nil, err
		}
		for _, m := range body.Models {
			if m.Name == "" || (len(m.Methods) > 0 && !slices.Contains(m.Methods, "generateContent")) {
				continue
			}
			out = append(out, strings.TrimPrefix(m.Name, "models/"))
		}
		if body.NextPageToken == "" {
			break
		}
		token = body.NextPageToken
	}
	return out, nil
}

func (a *Adapter) getJSON(ctx context.Context, u string, p *config.Provider, key secrets.Secret, v any) error {
	hr, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid upstream request"}
	}
	for k, val := range p.Headers {
		hr.Header.Set(k, val)
	}
	if key.Value != "" {
		hr.Header.Set("x-goog-api-key", key.Value)
	}
	resp, err := a.client.Do(hr)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return transportError(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return statusError(resp)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxBodyLen)).Decode(v); err != nil {
		return &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "invalid JSON from upstream"}
	}
	return nil
}
