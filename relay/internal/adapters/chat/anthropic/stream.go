// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"context"
	"encoding/json"
	"io"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/internal/streamutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

var errNoMessageStop = &chat.UpstreamError{Class: chat.ClassServer, Message: "stream ended before message_stop"}

// converter turns Anthropic stream events into OpenAI chat.completion.chunk payloads.
type converter struct {
	model    string // client's requested model
	id       string
	created  int64
	usage    ir.Usage
	tools    map[int]int // Anthropic block index -> OpenAI tool_calls index
	nextTool int
}

type streamEvent struct {
	Type    string `json:"type"`
	Index   int    `json:"index"`
	Message struct {
		ID    string `json:"id"`
		Usage aUsage `json:"usage"`
	} `json:"message"`
	ContentBlock aBlock `json:"content_block"`
	Delta        struct {
		Type        string `json:"type"`
		Text        string `json:"text"`
		Thinking    string `json:"thinking"`
		PartialJSON string `json:"partial_json"`
		StopReason  string `json:"stop_reason"`
	} `json:"delta"`
	Usage *aUsage `json:"usage"`
	Error struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	} `json:"error"`
}

type toolDelta struct {
	Index    int    `json:"index"`
	ID       string `json:"id,omitempty"`
	Type     string `json:"type,omitempty"`
	Function struct {
		Name      string  `json:"name,omitempty"`
		Arguments *string `json:"arguments,omitempty"`
	} `json:"function"`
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

// convert returns the chunks for one event, io.EOF at message_stop, or an
// *chat.UpstreamError for an "error" event.
func (c *converter) convert(data []byte) ([][]byte, error) {
	var ev streamEvent
	if err := json.Unmarshal(data, &ev); err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid stream event from upstream"}
	}
	switch ev.Type {
	case "message_start":
		c.id = ev.Message.ID
		c.usage.PromptTokens = ev.Message.Usage.InputTokens
		c.usage.CompletionTokens = ev.Message.Usage.OutputTokens
		return [][]byte{c.chunk(map[string]string{"role": "assistant", "content": ""}, nil, nil)}, nil
	case "content_block_start":
		switch ev.ContentBlock.Type {
		case "text":
			if ev.ContentBlock.Text != "" {
				return [][]byte{c.chunk(map[string]string{"content": ev.ContentBlock.Text}, nil, nil)}, nil
			}
		case "tool_use":
			i := c.nextTool
			c.nextTool++
			c.tools[ev.Index] = i
			empty := ""
			td := toolDelta{Index: i, ID: ev.ContentBlock.ID, Type: "function"}
			td.Function.Name, td.Function.Arguments = ev.ContentBlock.Name, &empty
			return [][]byte{c.chunk(map[string]any{"tool_calls": []toolDelta{td}}, nil, nil)}, nil
		}
	case "content_block_delta":
		switch ev.Delta.Type {
		case "text_delta":
			return [][]byte{c.chunk(map[string]string{"content": ev.Delta.Text}, nil, nil)}, nil
		case "thinking_delta":
			return [][]byte{c.chunk(map[string]string{"reasoning": ev.Delta.Thinking}, nil, nil)}, nil
		case "input_json_delta":
			i, ok := c.tools[ev.Index]
			if !ok {
				return nil, nil
			}
			args := ev.Delta.PartialJSON
			td := toolDelta{Index: i}
			td.Function.Arguments = &args
			return [][]byte{c.chunk(map[string]any{"tool_calls": []toolDelta{td}}, nil, nil)}, nil
		}
	case "message_delta":
		if ev.Usage != nil {
			c.usage.CompletionTokens = ev.Usage.OutputTokens
		}
		if ev.Delta.StopReason == "" {
			return nil, nil
		}
		fr := finishReason(ev.Delta.StopReason)
		u := toOAUsage(&c.usage)
		return [][]byte{c.chunk(map[string]any{}, &fr, &u)}, nil
	case "message_stop":
		return nil, io.EOF
	case "error":
		return nil, &chat.UpstreamError{
			Class:   classifyStreamError(ev.Error.Type, ev.Error.Message),
			Message: chat.TruncateMessage(ev.Error.Message),
		}
	}
	// ping, content_block_stop and unknown events carry nothing for the client.
	return nil, nil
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
	conv := &converter{model: req.Model, created: now().Unix(), tools: map[int]int{}}
	return streamutil.Open(ctx, a.client, hr, cancel, streamutil.Config{
		TTFT:           a.policy.TTFTTimeout.Duration,
		Idle:           a.policy.StreamIdleTimeout.Duration,
		Convert:        conv.convert,
		EndErr:         errNoMessageStop,
		StatusError:    statusError,
		TransportError: transportError,
	})
}
