// SPDX-License-Identifier: Apache-2.0

// Package serper implements the Serper (Google results) search adapter.
package serper

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/search/internal/searchutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "serper"

// Adapter is the Serper search adapter.
type Adapter struct{ client *http.Client }

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter { return &Adapter{client: searchutil.NewClient(p)} }

type request struct {
	Q   string `json:"q"`
	Num int    `json:"num,omitempty"`
	TBS string `json:"tbs,omitempty"`
}

type response struct {
	Organic []json.RawMessage `json:"organic"`
}

// item is one result; searchutil.Str tolerates odd field types.
type item struct {
	Title   searchutil.Str `json:"title"`
	Link    searchutil.Str `json:"link"`
	Snippet searchutil.Str `json:"snippet"`
	Date    searchutil.Str `json:"date"`
}

// Search implements tool.SearchAdapter. The key travels in the X-API-KEY
// header; the query only in the body. include_content is not supported by
// Serper: Content stays nil.
func (a *Adapter) Search(ctx context.Context, t chat.Target, key secrets.Secret, req tool.SearchRequest) ([]tool.SearchResult, error) {
	body := request{Q: req.Query, Num: req.MaxResults}
	switch searchutil.RecencyBucket(req.RecencyDays) {
	case 1:
		body.TBS = "qdr:d"
	case 7:
		body.TBS = "qdr:w"
	case 31:
		body.TBS = "qdr:m"
	case 365:
		body.TBS = "qdr:y"
	}
	b, err := json.Marshal(body)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid search request"}
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(t.Provider.BaseURL, "/")+"/search", bytes.NewReader(b))
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid provider base_url"}
	}
	hr.Header.Set("Content-Type", "application/json")
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("X-API-KEY", key.Value)
	}
	var out response
	err = tool.DoJSON(ctx, a.client, hr, key, &out, func(r *http.Response, body []byte) *chat.UpstreamError {
		return searchutil.Classify(r.StatusCode, body)
	})
	if err != nil {
		return nil, err
	}
	items := searchutil.DecodeItems[item](out.Organic)
	res := make([]tool.SearchResult, 0, len(items))
	for _, r := range items {
		if req.MaxResults > 0 && len(res) >= req.MaxResults {
			break
		}
		res = append(res, tool.SearchResult{Title: string(r.Title), URL: string(r.Link), Snippet: string(r.Snippet), PublishedAt: string(r.Date)})
	}
	return res, nil
}
