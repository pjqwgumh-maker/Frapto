// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const maxClientLen = 64

// usageScan watches response bodies and stream chunks for a top-level
// "usage" object (the last one wins) and counts output characters so token
// usage can be estimated when the upstream reports none.
type usageScan struct {
	usage *ir.Usage
	chars int
}

type scanned struct {
	Usage *struct {
		PromptTokens     *int `json:"prompt_tokens"`
		CompletionTokens *int `json:"completion_tokens"`
	} `json:"usage"`
	Choices []struct {
		Delta   struct{ Content string } `json:"delta"`
		Message struct{ Content string } `json:"message"`
	} `json:"choices"`
}

var (
	usageKey   = []byte(`"usage"`)
	contentKey = []byte(`"content"`)
)

func (u *usageScan) observe(data []byte) {
	hasUsage := bytes.Contains(data, usageKey)
	if !hasUsage && !bytes.Contains(data, contentKey) {
		return
	}
	var s scanned
	if json.Unmarshal(data, &s) != nil {
		return
	}
	if s.Usage != nil && (s.Usage.PromptTokens != nil || s.Usage.CompletionTokens != nil) {
		var us ir.Usage
		if s.Usage.PromptTokens != nil {
			us.PromptTokens = *s.Usage.PromptTokens
		}
		if s.Usage.CompletionTokens != nil {
			us.CompletionTokens = *s.Usage.CompletionTokens
		}
		u.usage = &us
	}
	for _, c := range s.Choices {
		u.chars += utf8.RuneCountInString(c.Delta.Content) + utf8.RuneCountInString(c.Message.Content)
	}
}

// estimateTokens is a rough 4-characters-per-token estimate.
func estimateTokens(chars int) int { return (chars + 3) / 4 }

// requestChars counts the bytes of the raw request messages. Only the
// count is used; the text itself is never kept.
func requestChars(req ir.ChatRequest) int {
	n := 0
	for _, m := range req.Messages {
		n += len(m)
	}
	return n
}

// clientName returns the first 64 characters of the User-Agent.
func clientName(r *http.Request) string {
	ua := r.UserAgent()
	if utf8.RuneCountInString(ua) <= maxClientLen {
		return ua
	}
	return string([]rune(ua)[:maxClientLen])
}

func attemptRecords(as []router.Attempt) []store.AttemptRecord {
	out := make([]store.AttemptRecord, len(as))
	for i, a := range as {
		out[i] = store.AttemptRecord{Seq: i + 1, Target: a.Target, KeyName: a.KeyName, Class: string(a.Class), Duration: a.Duration}
	}
	return out
}

// record prices rec and hands it to the recorder. It never blocks and never
// fails the request.
func (s *server) record(rec store.RequestRecord) {
	if s.Recorder == nil {
		return
	}
	if !rec.Tool { // tool requests arrive priced by their ledger reservation
		rec.CostUSD = s.cost(rec)
	}
	s.Recorder.Record(rec)
}

// cost prices rec's tokens with the catalog entry of its final target's
// provider type and model; unknown models cost 0.
func (s *server) cost(rec store.RequestRecord) float64 {
	pid, model, ok := strings.Cut(rec.Target, "/")
	if !ok || s.Catalog == nil {
		return 0
	}
	p, ok := s.Store.Current().Provider(pid)
	if !ok {
		return 0
	}
	info, ok := s.Catalog.Lookup(p.Type, model)
	if !ok {
		return 0
	}
	return catalog.CostUSD(info, rec.PromptTokens, rec.CompletionTokens)
}

// applyUsage fills the token fields from the scan, estimating when the
// upstream reported nothing.
func applyUsage(rec *store.RequestRecord, u *usageScan, req ir.ChatRequest, fallback *ir.Usage) {
	us, est := finalUsage(u, req, fallback)
	rec.PromptTokens, rec.CompletionTokens, rec.UsageEstimated = us.PromptTokens, us.CompletionTokens, est
}

// finalUsage is the scanned usage, else fallback, else an estimate
// (estimated is then true).
func finalUsage(u *usageScan, req ir.ChatRequest, fallback *ir.Usage) (usage ir.Usage, estimated bool) {
	switch {
	case u.usage != nil:
		return *u.usage, false
	case fallback != nil:
		return *fallback, false
	}
	return ir.Usage{PromptTokens: estimateTokens(requestChars(req)), CompletionTokens: estimateTokens(u.chars)}, true
}

// failureRecord describes a request the router could not serve.
func (s *server) failureRecord(base store.RequestRecord, req ir.ChatRequest, err error, status int) store.RequestRecord {
	base.Status = status
	if res, rerr := router.Resolve(s.Store.Current(), req.Model); rerr == nil && res.Route != nil {
		base.Route = res.Route.Name
	}
	var af *router.AllFailedError
	switch {
	case errors.Is(err, router.ErrUnknownModel):
		base.Class = "model_not_found"
	case errors.As(err, &af):
		base.Attempts = attemptRecords(af.Attempts)
		base.Class = "all_targets_failed"
		if af.Last != nil && af.Last.Class == chat.ClassBadRequest {
			base.Class = string(chat.ClassBadRequest)
		}
	case status == 499:
		base.Class = "client_canceled"
	default:
		base.Class = "upstream_error"
	}
	return base
}
