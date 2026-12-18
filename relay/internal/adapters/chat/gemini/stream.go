// SPDX-License-Identifier: Apache-2.0
package gemini

import (
	"context"
	"encoding/json"
	"io"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/internal/streamutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

var errNoFinish = &chat.UpstreamError{Class: chat.ClassServer, Message: "stream ended before finishReason"}

// converter turns streamed GenerateContentResponse payloads into OpenAI
// chat.completion.chunk payloads.
type converter struct {
	model   string // client's requested model
	id      string
	created int64
	started bool
	emitted bool // any content, reasoning or tool call sent
	usage   ir.Usage
	ids     *ToolIDs
	calls   int
}

type toolDelta struct {
	Index    int    `json:"index"`
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
	ExtraContent *extraContent `json:"extra_content,omitempty"`
}

func (c *converter) chunk(delta any, finish *string, usage *oaUsage) []byte {
	ch := map[string]any{
		"id":      c.id,
		"object":  "chat.completion.chunk",
		"created": c.created,
		"model":   c.model,
		"choices": []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}},
	}
	if usage != nil {
		ch["usage"] = usage
	}
	return mustJSON(ch)
}

// convert returns the chunks for one payload, with io.EOF once the candidate
// has a finishReason, or an *chat.UpstreamError for an error payload or a
// safety block before any output.
func (c *converter) convert(data []byte) ([][]byte, error) {
	var ge gError
	if json.Unmarshal(data, &ge) == nil && ge.Error != nil {
		return nil, &chat.UpstreamError{Class: Classify(ge.Error.Code, data), Message: chat.TruncateMessage(ge.Error.Message)}
	}
	var r gResponse
	if err := json.Unmarshal(data, &r); err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid stream event from upstream"}
	}
	if c.id == "" {
		c.id = r.ResponseID
	}
	if r.UsageMetadata != nil {
		c.usage = *r.usage()
	}
	if !c.emitted {
		if err := r.blocked(); err != nil {
			return nil, err
		}
	}
	var out [][]byte
	emit := func(delta any) {
		if !c.started {
			c.started = true
			out = append(out, c.chunk(map[string]string{"role": "assistant", "content": ""}, nil, nil))
		}
		c.emitted = true
		out = append(out, c.chunk(delta, nil, nil))
	}
	if len(r.Candidates) == 0 {
		return out, nil
	}
	cand := r.Candidates[0]
	c.ids.setSeed(c.id, candidateContent(data))
	for _, p := range cand.Content.Parts {
		switch {
		case p.FunctionCall != nil:
			tc, err := toolCall(p, c.ids)
			if err != nil {
				return out, &chat.UpstreamError{Class: chat.ClassServer, Message: err.Error()}
			}
			td := toolDelta{Index: c.calls, ID: tc.ID, Type: "function"}
			td.Function.Name, td.Function.Arguments = tc.Function.Name, tc.Function.Arguments
			td.ExtraContent = tc.ExtraContent
			c.calls++
			emit(map[string]any{"tool_calls": []toolDelta{td}})
		case p.Thought:
			if p.Text != "" {
				emit(map[string]string{"reasoning": p.Text})
			}
		case p.Text != "":
			emit(map[string]string{"content": p.Text})
		}
	}
	if cand.FinishReason == "" {
		return out, nil
	}
	if !c.started {
		c.started = true
		out = append(out, c.chunk(map[string]string{"role": "assistant", "content": ""}, nil, nil))
	}
	fr := finishReason(cand.FinishReason, c.calls > 0)
	u := toOAUsage(&c.usage)
	out = append(out, c.chunk(map[string]any{}, &fr, &u))
	return out, io.EOF
}

// ChatStream sends a streaming request and returns once the first chunk has
// arrived. Cancelling ctx aborts the upstream request.
func (a *Adapter) ChatStream(ctx context.Context, t chat.Target, key secrets.Secret, req ir.ChatRequest) (ir.ChunkStream, error) {
	sctx, cancel := context.WithCancel(ctx)
	hr, err := a.newRequest(sctx, t, key, req, true)
	if err != nil {
		cancel()
		return nil, err
	}
	conv := &converter{model: req.Model, created: now().Unix(), ids: NewToolIDs()}
	return streamutil.Open(ctx, a.client, hr, cancel, streamutil.Config{
		TTFT:           a.policy.TTFTTimeout.Duration,
		Idle:           a.policy.StreamIdleTimeout.Duration,
		Convert:        conv.convert,
		EndErr:         errNoFinish,
		StatusError:    statusError,
		TransportError: transportError,
	})
}
