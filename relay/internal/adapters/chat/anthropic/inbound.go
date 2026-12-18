// SPDX-License-Identifier: Apache-2.0
package anthropic

// Inbound conversion: Anthropic Messages API requests from clients into the
// OpenAI-shaped IR, and IR responses back into Messages API responses.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

type inRequest struct {
	Model         string          `json:"model"`
	System        json.RawMessage `json:"system"`
	Messages      []inMessage     `json:"messages"`
	MaxTokens     json.RawMessage `json:"max_tokens"`
	Temperature   json.RawMessage `json:"temperature"`
	TopP          json.RawMessage `json:"top_p"`
	StopSequences json.RawMessage `json:"stop_sequences"`
	Stream        bool            `json:"stream"`
	Tools         []inTool        `json:"tools"`
	ToolChoice    json.RawMessage `json:"tool_choice"`
}

type inMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

type inTool struct {
	Type        string          `json:"type"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"input_schema"`
}

type inBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	Thinking  string          `json:"thinking"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	IsError   bool            `json:"is_error"`
	Content   json.RawMessage `json:"content"`
	Source    struct {
		Type      string `json:"type"`
		MediaType string `json:"media_type"`
		Data      string `json:"data"`
		URL       string `json:"url"`
	} `json:"source"`
}

// toolUseKnown are the tool_use block fields with an OpenAI counterpart;
// any other field is carried onto the tool call unchanged.
var toolUseKnown = map[string]bool{"type": true, "id": true, "name": true, "input": true, "cache_control": true}

// toolCallKnown are the OpenAI tool call fields with an Anthropic counterpart.
var toolCallKnown = map[string]bool{"id": true, "type": true, "function": true, "index": true}

// marshal encodes v without HTML escaping so tool input stays byte-faithful.
func marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

func mustMarshal(v any) json.RawMessage {
	b, _ := marshal(v)
	return b
}

func isNull(raw json.RawMessage) bool {
	raw = bytes.TrimSpace(raw)
	return len(raw) == 0 || string(raw) == "null"
}

// compact returns tool input as compact JSON text: only insignificant
// whitespace changes; keys, order and values keep their bytes.
func compact(raw json.RawMessage) (string, error) {
	if isNull(raw) {
		return "{}", nil
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil {
		return "", err
	}
	return buf.String(), nil
}

// blocks decodes Anthropic content: a string becomes one text block.
func blocks(raw json.RawMessage) ([]inBlock, []json.RawMessage, error) {
	if isNull(raw) {
		return nil, nil, nil
	}
	if bytes.TrimSpace(raw)[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return nil, nil, err
		}
		return []inBlock{{Type: "text", Text: s}}, []json.RawMessage{nil}, nil
	}
	var raws []json.RawMessage
	if err := json.Unmarshal(raw, &raws); err != nil {
		return nil, nil, errors.New("invalid message content")
	}
	out := make([]inBlock, len(raws))
	for i, r := range raws {
		if err := json.Unmarshal(r, &out[i]); err != nil {
			return nil, nil, errors.New("invalid content block")
		}
	}
	return out, raws, nil
}

func imagePart(b inBlock) (any, error) {
	var url string
	switch b.Source.Type {
	case "base64":
		url = "data:" + b.Source.MediaType + ";base64," + b.Source.Data
	case "url":
		url = b.Source.URL
	default:
		return nil, fmt.Errorf("unsupported image source %q", b.Source.Type)
	}
	return map[string]any{"type": "image_url", "image_url": map[string]string{"url": url}}, nil
}

// userContent is a plain string for a single text part, else a parts array.
func userContent(parts []any) any {
	if len(parts) == 1 {
		if p, ok := parts[0].(map[string]string); ok {
			return p["text"]
		}
	}
	return parts
}

// userMessages converts a user turn. OpenAI requires tool messages to
// follow the assistant's tool calls directly, so every tool_result becomes a
// tool message first, and the turn's text and images (including images from
// tool results, which tool messages cannot carry) follow in one user message.
func userMessages(content json.RawMessage) ([]json.RawMessage, error) {
	bs, _, err := blocks(content)
	if err != nil {
		return nil, err
	}
	var out []json.RawMessage
	var parts []any
	for _, b := range bs {
		switch b.Type {
		case "text":
			parts = append(parts, map[string]string{"type": "text", "text": b.Text})
		case "image":
			p, err := imagePart(b)
			if err != nil {
				return nil, err
			}
			parts = append(parts, p)
		case "tool_result":
			text, images, err := toolResult(b.Content)
			if err != nil {
				return nil, err
			}
			if b.IsError {
				text = "Error: " + text
			}
			out = append(out, mustMarshal(map[string]string{"role": "tool", "tool_call_id": b.ToolUseID, "content": text}))
			parts = append(parts, images...)
		default:
			return nil, fmt.Errorf("unsupported user content block %q", b.Type)
		}
	}
	if len(parts) > 0 || len(out) == 0 {
		var c any = ""
		if len(parts) > 0 {
			c = userContent(parts)
		}
		out = append(out, mustMarshal(map[string]any{"role": "user", "content": c}))
	}
	return out, nil
}

// toolResult returns a tool_result's joined text and its images as
// image_url parts.
func toolResult(raw json.RawMessage) (string, []any, error) {
	bs, _, err := blocks(raw)
	if err != nil {
		return "", nil, err
	}
	var sb strings.Builder
	var images []any
	for _, b := range bs {
		switch b.Type {
		case "text":
			sb.WriteString(b.Text)
		case "image":
			p, err := imagePart(b)
			if err != nil {
				return "", nil, err
			}
			images = append(images, p)
		default:
			return "", nil, fmt.Errorf("unsupported tool_result content block %q", b.Type)
		}
	}
	return sb.String(), images, nil
}

func assistantMessage(content json.RawMessage) (json.RawMessage, error) {
	bs, raws, err := blocks(content)
	if err != nil {
		return nil, err
	}
	var text, reasoning strings.Builder
	var calls []json.RawMessage
	for i, b := range bs {
		switch b.Type {
		case "text":
			text.WriteString(b.Text)
		case "thinking":
			reasoning.WriteString(b.Thinking)
		case "redacted_thinking":
		case "tool_use":
			args, err := compact(b.Input)
			if err != nil {
				return nil, fmt.Errorf("invalid input in tool_use %q", b.ID)
			}
			tc := map[string]json.RawMessage{}
			var all map[string]json.RawMessage
			_ = json.Unmarshal(raws[i], &all)
			for k, v := range all {
				if !toolUseKnown[k] {
					tc[k] = v
				}
			}
			tc["id"] = mustMarshal(b.ID)
			tc["type"] = json.RawMessage(`"function"`)
			tc["function"] = mustMarshal(map[string]string{"name": b.Name, "arguments": args})
			calls = append(calls, mustMarshal(tc))
		default:
			return nil, fmt.Errorf("unsupported assistant content block %q", b.Type)
		}
	}
	msg := map[string]any{"role": "assistant"}
	if s := text.String(); s != "" || len(calls) == 0 {
		msg["content"] = s
	} else {
		msg["content"] = nil
	}
	if s := reasoning.String(); s != "" {
		msg["reasoning"] = s
	}
	if len(calls) > 0 {
		msg["tool_calls"] = calls
	}
	return marshal(msg)
}

func systemMessages(raw json.RawMessage) ([]json.RawMessage, error) {
	bs, _, err := blocks(raw)
	if err != nil {
		return nil, errors.New("invalid system")
	}
	var out []json.RawMessage
	for _, b := range bs {
		if b.Type != "text" {
			return nil, fmt.Errorf("unsupported system block %q", b.Type)
		}
		out = append(out, mustMarshal(map[string]string{"role": "system", "content": b.Text}))
	}
	return out, nil
}

func irTools(tools []inTool) (json.RawMessage, error) {
	if len(tools) == 0 {
		return nil, nil
	}
	out := make([]any, 0, len(tools))
	for _, t := range tools {
		if t.Type != "" && t.Type != "custom" {
			return nil, fmt.Errorf("unsupported tool type %q", t.Type)
		}
		fn := map[string]any{"name": t.Name}
		if t.Description != "" {
			fn["description"] = t.Description
		}
		if !isNull(t.InputSchema) {
			fn["parameters"] = t.InputSchema
		}
		out = append(out, map[string]any{"type": "function", "function": fn})
	}
	return marshal(out)
}

// irToolChoice returns the OpenAI tool_choice and whether parallel tool
// use was disabled.
func irToolChoice(raw json.RawMessage) (json.RawMessage, bool, error) {
	if isNull(raw) {
		return nil, false, nil
	}
	var c struct {
		Type                   string `json:"type"`
		Name                   string `json:"name"`
		DisableParallelToolUse bool   `json:"disable_parallel_tool_use"`
	}
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, false, errors.New("invalid tool_choice")
	}
	switch c.Type {
	case "auto":
		return json.RawMessage(`"auto"`), c.DisableParallelToolUse, nil
	case "any":
		return json.RawMessage(`"required"`), c.DisableParallelToolUse, nil
	case "none":
		return json.RawMessage(`"none"`), false, nil
	case "tool":
		return mustMarshal(map[string]any{"type": "function", "function": map[string]string{"name": c.Name}}), c.DisableParallelToolUse, nil
	}
	return nil, false, fmt.Errorf("unsupported tool_choice type %q", c.Type)
}

// RequestToIR converts a Messages API request body into an OpenAI-shaped
// chat request. A missing max_tokens becomes 4096.
func RequestToIR(body []byte) (ir.ChatRequest, error) {
	var in inRequest
	if err := json.Unmarshal(body, &in); err != nil {
		return ir.ChatRequest{}, errors.New("request body is not valid JSON")
	}
	out := ir.ChatRequest{Model: in.Model, Stream: in.Stream, Extra: map[string]json.RawMessage{}}
	sys, err := systemMessages(in.System)
	if err != nil {
		return ir.ChatRequest{}, err
	}
	out.Messages = append(out.Messages, sys...)
	for _, m := range in.Messages {
		switch m.Role {
		case "user":
			ms, err := userMessages(m.Content)
			if err != nil {
				return ir.ChatRequest{}, err
			}
			out.Messages = append(out.Messages, ms...)
		case "assistant":
			msg, err := assistantMessage(m.Content)
			if err != nil {
				return ir.ChatRequest{}, err
			}
			out.Messages = append(out.Messages, msg)
		default:
			return ir.ChatRequest{}, fmt.Errorf("unsupported message role %q", m.Role)
		}
	}
	if out.Tools, err = irTools(in.Tools); err != nil {
		return ir.ChatRequest{}, err
	}
	choice, noParallel, err := irToolChoice(in.ToolChoice)
	if err != nil {
		return ir.ChatRequest{}, err
	}
	if choice != nil {
		out.Extra["tool_choice"] = choice
	}
	if noParallel {
		out.Extra["parallel_tool_calls"] = json.RawMessage("false")
	}
	out.Extra["max_tokens"] = json.RawMessage(fmt.Sprint(defaultMaxTokens))
	if !isNull(in.MaxTokens) {
		out.Extra["max_tokens"] = in.MaxTokens
	}
	if !isNull(in.Temperature) {
		out.Extra["temperature"] = in.Temperature
	}
	if !isNull(in.TopP) {
		out.Extra["top_p"] = in.TopP
	}
	if !isNull(in.StopSequences) {
		out.Extra["stop"] = in.StopSequences
	}
	if in.Stream {
		// Ask OpenAI-compatible upstreams for a final usage chunk.
		out.Extra["stream_options"] = json.RawMessage(`{"include_usage":true}`)
	}
	return out, nil
}

type irResponse struct {
	ID      string `json:"id"`
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Message      struct {
			Content          json.RawMessage   `json:"content"`
			Reasoning        string            `json:"reasoning"`
			ReasoningContent string            `json:"reasoning_content"`
			ToolCalls        []json.RawMessage `json:"tool_calls"`
		} `json:"message"`
	} `json:"choices"`
	Usage *oaUsage `json:"usage"`
}

// stopReason maps an OpenAI finish_reason to an Anthropic stop_reason.
func stopReason(s string) string {
	switch s {
	case "length":
		return "max_tokens"
	case "tool_calls", "function_call":
		return "tool_use"
	case "content_filter":
		return "refusal"
	}
	return "end_turn"
}

func messageID(id string) string {
	if strings.HasPrefix(id, "msg_") {
		return id
	}
	return "msg_" + id
}

// toolUseBlock converts one OpenAI tool call into an Anthropic tool_use
// block, carrying unknown tool call fields (such as Gemini's extra_content)
// onto the block.
func toolUseBlock(raw json.RawMessage) (map[string]json.RawMessage, error) {
	var tc struct {
		ID       string `json:"id"`
		Function struct {
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"function"`
	}
	var all map[string]json.RawMessage
	if json.Unmarshal(raw, &tc) != nil || json.Unmarshal(raw, &all) != nil {
		return nil, errors.New("invalid tool call from upstream")
	}
	input := json.RawMessage("{}")
	// Arguments are compacted: only insignificant whitespace changes.
	if strings.TrimSpace(tc.Function.Arguments) != "" {
		var buf bytes.Buffer
		if err := json.Compact(&buf, []byte(tc.Function.Arguments)); err != nil {
			return nil, errors.New("invalid tool arguments from upstream")
		}
		input = buf.Bytes()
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
	b["input"] = input
	return b, nil
}

func contentString(raw json.RawMessage) (string, error) {
	if isNull(raw) {
		return "", nil
	}
	return contentText(raw, "")
}

// ResponseFromIR converts an OpenAI chat.completion body into a Messages API
// response whose model is model.
func ResponseFromIR(openaiBody []byte, model string) ([]byte, error) {
	var r irResponse
	if err := json.Unmarshal(openaiBody, &r); err != nil {
		return nil, errors.New("invalid JSON from upstream")
	}
	if len(r.Choices) == 0 {
		return nil, errors.New("upstream response has no choices")
	}
	c := r.Choices[0]
	content := []any{}
	if s := c.Message.Reasoning + c.Message.ReasoningContent; s != "" {
		content = append(content, map[string]string{"type": "thinking", "thinking": s, "signature": ""})
	}
	text, err := contentString(c.Message.Content)
	if err != nil {
		return nil, err
	}
	if text != "" {
		content = append(content, map[string]string{"type": "text", "text": text})
	}
	for _, raw := range c.Message.ToolCalls {
		b, err := toolUseBlock(raw)
		if err != nil {
			return nil, err
		}
		content = append(content, b)
	}
	var usage aUsage
	if r.Usage != nil {
		usage = aUsage{InputTokens: r.Usage.PromptTokens, OutputTokens: r.Usage.CompletionTokens}
	}
	return marshal(map[string]any{
		"id":            messageID(r.ID),
		"type":          "message",
		"role":          "assistant",
		"model":         model,
		"content":       content,
		"stop_reason":   stopReason(c.FinishReason),
		"stop_sequence": nil,
		"usage":         usage,
	})
}
