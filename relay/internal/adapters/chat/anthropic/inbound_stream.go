// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"encoding/json"
	"errors"
	"io"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// WriteError wraps a failure to write to the client (the client went away),
// as opposed to an upstream chunk that could not be converted.
type WriteError struct{ Err error }

func (e *WriteError) Error() string { return "write to client: " + e.Err.Error() }
func (e *WriteError) Unwrap() error { return e.Err }

// StreamEncoder turns OpenAI chat.completion.chunk payloads into the
// Messages API's SSE events. It is not safe for concurrent use.
//
// Anthropic content blocks cannot interleave, while OpenAI tool call deltas
// can. The first tool call streams live; a tool call that starts while
// another is open is held, with its argument fragments, and emitted as its
// own block at Finish. Once a tool block has opened, it stays open until
// Finish, and later text or reasoning is held and emitted after the tool
// blocks, so no fragment is ever dropped.
type StreamEncoder struct {
	w       io.Writer
	flush   func()
	model   string
	started bool
	open    bool   // a content block is open
	kind    string // "text", "thinking" or "tool_use" for the open block
	index   int    // index of the open block; the next block is index+1
	current int    // OpenAI tool_calls index of the open tool_use block, -1 if none
	tools   map[int]*heldTool
	held    []int     // OpenAI indexes of tool calls held for Finish, in order
	after   []textRun // text and reasoning that arrived after a tool block opened
	stop    string
	usage   ir.Usage
}

type heldTool struct {
	block map[string]json.RawMessage
	args  strings.Builder
}

type textRun struct{ kind, text string }

// NewStreamEncoder writes events to w, calling flush (if non-nil) after each.
// model is the client's requested model.
func NewStreamEncoder(w io.Writer, flush func(), model string) *StreamEncoder {
	return &StreamEncoder{w: w, flush: flush, model: model, index: -1, current: -1, tools: map[int]*heldTool{}}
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
	for _, p := range [][]byte{[]byte("event: " + name + "\ndata: "), b, []byte("\n\n")} {
		if _, err := e.w.Write(p); err != nil {
			return &WriteError{err}
		}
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
	e.open, e.current = false, -1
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
	if len(e.tools) > 0 {
		if n := len(e.after); n > 0 && e.after[n-1].kind == kind {
			e.after[n-1].text += s
		} else {
			e.after = append(e.after, textRun{kind, s})
		}
		return nil
	}
	return e.writeText(kind, s)
}

func (e *StreamEncoder) writeText(kind, s string) error {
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

func (e *StreamEncoder) argsDelta(s string) error {
	return e.delta(map[string]string{"type": "input_json_delta", "partial_json": s})
}

// toolStartBlock is the content_block_start of a tool call: id, name and
// unknown fields only; its arguments follow as input_json_delta.
func toolStartBlock(raw json.RawMessage) (map[string]json.RawMessage, error) {
	var tc struct {
		ID       string `json:"id"`
		Function struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	var all map[string]json.RawMessage
	if json.Unmarshal(raw, &tc) != nil || json.Unmarshal(raw, &all) != nil {
		return nil, errors.New("invalid tool call delta from upstream")
	}
	b := map[string]json.RawMessage{}
	for k, v := range all {
		if !toolCallKnown[k] {
			b[k] = v
		}
	}
	b["type"] = json.RawMessage(`"tool_use"`)
	b["id"] = mustMarshal(tc.ID)
	b["name"] = mustMarshal(tc.Function.Name)
	b["input"] = json.RawMessage("{}")
	return b, nil
}

func (e *StreamEncoder) toolCall(raw json.RawMessage) error {
	var tc struct {
		Index    int `json:"index"`
		Function struct {
			Arguments string `json:"arguments"`
		} `json:"function"`
	}
	if err := json.Unmarshal(raw, &tc); err != nil {
		return errors.New("invalid tool call delta from upstream")
	}
	t, seen := e.tools[tc.Index]
	if !seen { // a new tool call: a new index, whatever its id
		b, err := toolStartBlock(raw)
		if err != nil {
			return err
		}
		first := len(e.tools) == 0
		t = &heldTool{block: b}
		e.tools[tc.Index] = t
		if first {
			if err := e.openBlock("tool_use", b); err != nil {
				return err
			}
			e.current = tc.Index
		} else {
			e.held = append(e.held, tc.Index)
		}
	}
	if tc.Function.Arguments == "" {
		return nil
	}
	if e.open && e.current == tc.Index {
		return e.argsDelta(tc.Function.Arguments)
	}
	t.args.WriteString(tc.Function.Arguments)
	return nil
}

// Chunk converts one OpenAI chunk payload into zero or more events. An
// error that is not a *WriteError means the chunk could not be converted.
func (e *StreamEncoder) Chunk(data []byte) error {
	var c oaChunk
	if err := json.Unmarshal(data, &c); err != nil {
		return errors.New("invalid stream chunk from upstream")
	}
	if c.Usage != nil {
		if c.Usage.PromptTokens != nil {
			e.usage.PromptTokens = *c.Usage.PromptTokens
		}
		if c.Usage.CompletionTokens != nil {
			e.usage.CompletionTokens = *c.Usage.CompletionTokens
		}
	}
	if len(c.Choices) == 0 { // e.g. the final usage-only chunk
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

// flushHeld emits the held tool calls and the text that followed tool use.
func (e *StreamEncoder) flushHeld() error {
	for _, i := range e.held {
		t := e.tools[i]
		if err := e.openBlock("tool_use", t.block); err != nil {
			return err
		}
		if t.args.Len() > 0 {
			if err := e.argsDelta(t.args.String()); err != nil {
				return err
			}
		}
	}
	e.held = nil
	for _, r := range e.after {
		if err := e.writeText(r.kind, r.text); err != nil {
			return err
		}
	}
	e.after = nil
	return nil
}

// Finish emits held blocks, closes the open block and ends the message.
// usage, if non-nil, overrides the usage seen in the chunks.
func (e *StreamEncoder) Finish(usage *ir.Usage) error {
	if usage != nil {
		e.usage = *usage
	}
	if err := e.start(""); err != nil {
		return err
	}
	if err := e.flushHeld(); err != nil {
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
		"usage": map[string]int{"input_tokens": e.usage.PromptTokens, "output_tokens": e.usage.CompletionTokens},
	}); err != nil {
		return err
	}
	return e.event("message_stop", map[string]string{"type": "message_stop"})
}

// Error sends an "error" event; the stream must end after it.
func (e *StreamEncoder) Error(kind, msg string) error {
	return e.event("error", map[string]any{"type": "error", "error": map[string]string{"type": kind, "message": msg}})
}
