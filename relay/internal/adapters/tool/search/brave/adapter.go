// SPDX-License-Identifier: Apache-2.0

// Package brave implements the Brave Search adapter.
package brave

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/search/internal/searchutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "brave"

// maxCount is the largest "count" Brave accepts for web search.
const maxCount = 20

// Adapter is the Brave search adapter.
type Adapter struct{ client *http.Client }

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter { return &Adapter{client: searchutil.NewClient(p)} }

type response struct {
	Web struct {
		Results []json.RawMessage `json:"results"`
	} `json:"web"`
}

// item is one result; searchutil.Str tolerates odd field types.
type item struct {
	Title       searchutil.Str `json:"title"`
	URL         searchutil.Str `json:"url"`
	Description searchutil.Str `json:"description"`
	PageAge     searchutil.Str `json:"page_age"`
}

// Search implements tool.SearchAdapter. Brave's API is GET-only, so the query
// is in the URL; DoJSON never puts the URL in an error. The key is sent in the
// X-Subscription-Token header, never in the URL. include_content is not
// supported by Brave: Content stays nil.
func (a *Adapter) Search(ctx context.Context, t chat.Target, key secrets.Secret, req tool.SearchRequest) ([]tool.SearchResult, error) {
	q := url.Values{"q": {req.Query}}
	count := req.MaxResults
	if count > maxCount {
		count = maxCount
	}
	if count > 0 {
		q.Set("count", strconv.Itoa(count))
	}
	switch searchutil.RecencyBucket(req.RecencyDays) {
	case 1:
		q.Set("freshness", "pd")
	case 7:
		q.Set("freshness", "pw")
	case 31:
		q.Set("freshness", "pm")
	case 365:
		q.Set("freshness", "py")
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(t.Provider.BaseURL, "/")+"/res/v1/web/search?"+q.Encode(), nil)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid provider base_url"}
	}
	hr.Header.Set("Accept", "application/json")
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("X-Subscription-Token", key.Value)
	}
	var out response
	err = tool.DoJSON(ctx, a.client, hr, key, &out, func(r *http.Response, body []byte) *chat.UpstreamError {
		return searchutil.Classify(r.StatusCode, body)
	})
	if err != nil {
		return nil, err
	}
	items := searchutil.DecodeItems[item](out.Web.Results)
	res := make([]tool.SearchResult, 0, len(items))
	for _, r := range items {
		if req.MaxResults > 0 && len(res) >= req.MaxResults {
			break
		}
		res = append(res, tool.SearchResult{Title: string(r.Title), URL: string(r.URL), Snippet: string(r.Description), PublishedAt: string(r.PageAge)})
	}
	return res, nil
}
