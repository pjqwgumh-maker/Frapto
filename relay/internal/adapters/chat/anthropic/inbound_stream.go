// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"encoding/json"
	"io"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// StreamEncoder turns OpenAI chat.completion.chunk payloads into the
// Messages API's SSE events. It is not safe for concurrent use.
type StreamEncoder struct {
	w       io.Writer
	flush   func()
	model   string
	started bool
	open    bool   // a content block is open
	kind    string // "text", "thinking" or "tool_use" for the open block
	index   int    // index of the open block; next block is index+1
	tool    int    // OpenAI tool_calls index of the open tool_use block
	stop    string
	usage   ir.Usage
}

// NewStreamEncoder writes events to w, calling flush (if non-nil) after each.
// model is the client's requested model.
func NewStreamEncoder(w io.Writer, flush func(), model string) *StreamEncoder {
	return &StreamEncoder{w: w, flush: flush, model: model, index: -1}
}

type chunkDelta struct {
	Content          string            `json:"content"`
	Reasoning        string            `json:"reasoning"`
	ReasoningContent string            `json:"reasoning_content"`
	ToolCalls        []json.RawMessage `json:"tool_calls"`
}

type oaChunk struct {
	ID      string `json:"id"`
	Choices []struct {
		Delta        chunkDelta `json:"delta"`
		FinishReason *string    `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		PromptTokens     *int `json:"prompt_tokens"`
		CompletionTokens *int `json:"completion_tokens"`
	} `json:"usage"`
}

func (e *StreamEncoder) event(name string, v any) error {
	b, err := marshal(v)
	if err != nil {
		return err
	}
	if _, err := io.WriteString(e.w, "event: "+name+"\ndata: "); err != nil {
		return err
	}
	if _, err := e.w.Write(b); err != nil {
		return err
	}
	if _, err := io.WriteString(e.w, "\n\n"); err != nil {
		return err
	}
	if e.flush != nil {
		e.flush()
	}
	return nil
}

func (e *StreamEncoder) start(id string) error {
	if e.started {
		return nil
	}
	e.started = true
	return e.event("message_start", map[string]any{"type": "message_start", "message": map[string]any{
		"id": messageID(id), "type": "message", "role": "assistant", "model": e.model,
		"content": []any{}, "stop_reason": nil, "stop_sequence": nil,
		"usage": aUsage{InputTokens: e.usage.PromptTokens},
	}})
}

func (e *StreamEncoder) closeBlock() error {
	if !e.open {
		return nil
	}
	e.open = false
	return e.event("content_block_stop", map[string]any{"type": "content_block_stop", "index": e.index})
}

func (e *StreamEncoder) openBlock(kind string, block any) error {
	if err := e.closeBlock(); err != nil {
		return err
	}
	e.open, e.kind = true, kind
	e.index++
	return e.event("content_block_start", map[string]any{"type": "content_block_start", "index": e.index, "content_block": block})
}

func (e *StreamEncoder) delta(d any) error {
	return e.event("content_block_delta", map[string]any{"type": "content_block_delta", "index": e.index, "delta": d})
}

func (e *StreamEncoder) text(kind, s string) error {
	if s == "" {
		return nil
	}
	if !e.open || e.kind != kind {
		block := map[string]string{"type": kind, kind: ""}
		if kind == "thinking" {
			block["signature"] = ""
		}
		if err := e.openBlock(kind, block); err != nil {
			return err
		}
	}
	if kind == "thinking" {
		return e.delta(map[string]string{"type": "thinking_delta", "thinking": s})
	}
	return e.delta(map[string]string{"type": "text_delta", "text": s})
}

func (e *StreamEncoder) toolCall(raw json.RawMessage) error {
	var tc struct {
		Index    int    `json:"index"`
		ID       string `json:"id"`
		Function struct {
			Arguments string `json:"arguments"`
		} `json:"function"`
	}
	if err := json.Unmarshal(raw, &tc); err != nil {
		return err
	}
	switch {
	case tc.ID != "": // a new tool call
		b, err := toolUseBlock(raw)
		if err != nil {
			return err
		}
		b["input"] = json.RawMessage("{}")
		if err := e.openBlock("tool_use", b); err != nil {
			return err
		}
		e.tool = tc.Index
	case !e.open || e.kind != "tool_use" || e.tool != tc.Index:
		// Arguments for a call whose block is already closed: Anthropic
		// blocks cannot interleave, so they are dropped.
		return nil
	}
	if tc.Function.Arguments == "" {
		return nil
	}
	return e.delta(map[string]string{"type": "input_json_delta", "partial_json": tc.Function.Arguments})
}

// Chunk converts one OpenAI chunk payload into zero or more events.
func (e *StreamEncoder) Chunk(data []byte) error {
	var c oaChunk
	if err := json.Unmarshal(data, &c); err != nil {
		return nil // nothing usable for the client
	}
	if c.Usage != nil {
		if c.Usage.PromptTokens != nil {
			e.usage.PromptTokens = *c.Usage.PromptTokens
		}
		if c.Usage.CompletionTokens != nil {
			e.usage.CompletionTokens = *c.Usage.CompletionTokens
		}
	}
	if len(c.Choices) == 0 {
		return nil
	}
	if err := e.start(c.ID); err != nil {
		return err
	}
	ch := c.Choices[0]
	if err := e.text("thinking", ch.Delta.Reasoning+ch.Delta.ReasoningContent); err != nil {
		return err
	}
	if err := e.text("text", ch.Delta.Content); err != nil {
		return err
	}
	for _, tc := range ch.Delta.ToolCalls {
		if err := e.toolCall(tc); err != nil {
			return err
		}
	}
	if ch.FinishReason != nil && *ch.FinishReason != "" {
		e.stop = stopReason(*ch.FinishReason)
	}
	return nil
}

// Finish closes the open block and ends the message. usage, if non-nil,
// overrides the usage seen in the chunks.
func (e *StreamEncoder) Finish(usage *ir.Usage) error {
	if usage != nil {
		e.usage = *usage
	}
	if err := e.start(""); err != nil {
		return err
	}
	if err := e.closeBlock(); err != nil {
		return err
	}
	stop := e.stop
	if stop == "" {
		stop = "end_turn"
	}
	if err := e.event("message_delta", map[string]any{
		"type":  "message_delta",
		"delta": map[string]any{"stop_reason": stop, "stop_sequence": nil},
		"usage": map[string]int{"output_tokens": e.usage.CompletionTokens},
	}); err != nil {
		return err
	}
	return e.event("message_stop", map[string]string{"type": "message_stop"})
}

// Error sends an "error" event; the stream must end after it.
func (e *StreamEncoder) Error(kind, msg string) error {
	return e.event("error", map[string]any{"type": "error", "error": map[string]string{"type": kind, "message": msg}})
}
