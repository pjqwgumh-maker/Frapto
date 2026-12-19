// SPDX-License-Identifier: Apache-2.0

// Package tavily implements the Tavily search adapter.
package tavily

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
const ProviderType = "tavily"

// Adapter is the Tavily search adapter.
//
// A request with RecencyDays > 0 is sent with topic "news" and days set,
// because Tavily only honours "days" for the news topic. Such searches
// therefore return news-index results rather than general web results.
type Adapter struct{ client *http.Client }

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter { return &Adapter{client: searchutil.NewClient(p)} }

type request struct {
	Query             string `json:"query"`
	MaxResults        int    `json:"max_results,omitempty"`
	IncludeRawContent bool   `json:"include_raw_content"`
	Topic             string `json:"topic,omitempty"`
	Days              int    `json:"days,omitempty"`
}

type response struct {
	Results []json.RawMessage `json:"results"`
}

// item is one result. Fields use searchutil.Str so an odd type in any of them
// cannot fail the whole response.
type item struct {
	Title         searchutil.Str `json:"title"`
	URL           searchutil.Str `json:"url"`
	Content       searchutil.Str `json:"content"`
	RawContent    searchutil.Str `json:"raw_content"`
	PublishedDate searchutil.Str `json:"published_date"`
}

// Search implements tool.SearchAdapter. The key travels in the Authorization
// header; the query only in the request body.
func (a *Adapter) Search(ctx context.Context, t chat.Target, key secrets.Secret, req tool.SearchRequest) ([]tool.SearchResult, error) {
	body := request{Query: req.Query, MaxResults: req.MaxResults, IncludeRawContent: req.IncludeContent}
	if req.RecencyDays > 0 {
		body.Topic, body.Days = "news", req.RecencyDays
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
		hr.Header.Set("Authorization", "Bearer "+key.Value)
	}
	var out response
	err = tool.DoJSON(ctx, a.client, hr, key, &out, func(r *http.Response, body []byte) *chat.UpstreamError {
		// 432: plan limit exceeded, 433: pay-as-you-go limit exceeded.
		return searchutil.Classify(r.StatusCode, body, 432, 433)
	})
	if err != nil {
		return nil, err
	}
	items := searchutil.DecodeItems[item](out.Results)
	res := make([]tool.SearchResult, 0, len(items))
	for _, r := range items {
		if req.MaxResults > 0 && len(res) >= req.MaxResults {
			break
		}
		sr := tool.SearchResult{Title: string(r.Title), URL: string(r.URL), Snippet: string(r.Content), PublishedAt: string(r.PublishedDate)}
		if req.IncludeContent && r.RawContent != "" {
			c := string(r.RawContent)
			sr.Content = &c
		}
		res = append(res, sr)
	}
	return res, nil
}
