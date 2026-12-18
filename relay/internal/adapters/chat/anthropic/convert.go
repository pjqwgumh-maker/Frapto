// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// defaultMaxTokens is sent when the request sets no token limit.
const defaultMaxTokens = 4096

// now is replaced in tests.
var now = time.Now

type oaMessage struct {
	Role       string          `json:"role"`
	Content    json.RawMessage `json:"content"`
	ToolCalls  []oaToolCall    `json:"tool_calls"`
	ToolCallID string          `json:"tool_call_id"`
}

type oaToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type,omitempty"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type oaPart struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	ImageURL struct {
		URL string `json:"url"`
	} `json:"image_url"`
}

type aMessage struct {
	Role    string            `json:"role"`
	Content []json.RawMessage `json:"content"`
}

type aRequest struct {
	Model         string          `json:"model"`
	System        string          `json:"system,omitempty"`
	Messages      []aMessage      `json:"messages"`
	MaxTokens     int             `json:"max_tokens"`
	Temperature   json.RawMessage `json:"temperature,omitempty"`
	TopP          json.RawMessage `json:"top_p,omitempty"`
	StopSequences []string        `json:"stop_sequences,omitempty"`
	Tools         []aTool         `json:"tools,omitempty"`
	ToolChoice    json.RawMessage `json:"tool_choice,omitempty"`
	Stream        bool            `json:"stream,omitempty"`
}

type aTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"input_schema"`
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

// contentParts decodes OpenAI message content (string, parts array or null).
func contentParts(raw json.RawMessage) ([]oaPart, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	if raw[0] == '"' {
		var s string
		if err := json.Unmarshal(raw, &s); err != nil {
			return nil, err
		}
		return []oaPart{{Type: "text", Text: s}}, nil
	}
	var parts []oaPart
	if err := json.Unmarshal(raw, &parts); err != nil {
		return nil, errors.New("invalid message content")
	}
	return parts, nil
}

// contentText joins the text parts of OpenAI message content.
func contentText(raw json.RawMessage, sep string) (string, error) {
	parts, err := contentParts(raw)
	if err != nil {
		return "", err
	}
	var texts []string
	for _, p := range parts {
		if p.Type == "text" {
			texts = append(texts, p.Text)
		}
	}
	return strings.Join(texts, sep), nil
}

func imageBlock(url string) (json.RawMessage, error) {
	if rest, ok := strings.CutPrefix(url, "data:"); ok {
		meta, data, ok := strings.Cut(rest, ",")
		mediaType, isB64 := strings.CutSuffix(meta, ";base64")
		if !ok || !isB64 {
			return nil, errors.New("unsupported image data URL")
		}
		return mustJSON(map[string]any{"type": "image", "source": map[string]string{"type": "base64", "media_type": mediaType, "data": data}}), nil
	}
	if strings.HasPrefix(url, "http://") || strings.HasPrefix(url, "https://") {
		return mustJSON(map[string]any{"type": "image", "source": map[string]string{"type": "url", "url": url}}), nil
	}
	return nil, errors.New("unsupported image URL")
}

func userBlocks(raw json.RawMessage) ([]json.RawMessage, error) {
	parts, err := contentParts(raw)
	if err != nil {
		return nil, err
	}
	var out []json.RawMessage
	for _, p := range parts {
		switch p.Type {
		case "text":
			if p.Text != "" {
				out = append(out, mustJSON(map[string]string{"type": "text", "text": p.Text}))
			}
		case "image_url":
			b, err := imageBlock(p.ImageURL.URL)
			if err != nil {
				return nil, err
			}
			out = append(out, b)
		}
	}
	return out, nil
}

func assistantBlocks(m oaMessage) ([]json.RawMessage, error) {
	out, err := userBlocks(m.Content)
	if err != nil {
		return nil, err
	}
	for _, tc := range m.ToolCalls {
		input := json.RawMessage("{}")
		if strings.TrimSpace(tc.Function.Arguments) != "" {
			var buf bytes.Buffer
			if err := json.Compact(&buf, []byte(tc.Function.Arguments)); err != nil {
				return nil, fmt.Errorf("invalid arguments in tool call %q", tc.ID)
			}
			input = buf.Bytes()
		}
		out = append(out, mustJSON(struct {
			Type  string          `json:"type"`
			ID    string          `json:"id"`
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
		}{"tool_use", tc.ID, tc.Function.Name, input}))
	}
	return out, nil
}

func convertTools(raw json.RawMessage) ([]aTool, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var tools []struct {
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		} `json:"function"`
	}
	if err := json.Unmarshal(raw, &tools); err != nil {
		return nil, errors.New("invalid tools")
	}
	out := make([]aTool, 0, len(tools))
	for _, t := range tools {
		schema := t.Function.Parameters
		if len(schema) == 0 || string(schema) == "null" {
			schema = json.RawMessage(`{"type":"object"}`)
		}
		out = append(out, aTool{Name: t.Function.Name, Description: t.Function.Description, InputSchema: schema})
	}
	return out, nil
}

// convertToolChoice returns the Anthropic tool_choice; none is true for "none",
// which takes no disable_parallel_tool_use.
func convertToolChoice(raw json.RawMessage) (out json.RawMessage, none bool, err error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, false, nil
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		switch s {
		case "auto":
			return json.RawMessage(`{"type":"auto"}`), false, nil
		case "required":
			return json.RawMessage(`{"type":"any"}`), false, nil
		case "none":
			return json.RawMessage(`{"type":"none"}`), true, nil
		}
		return nil, false, fmt.Errorf("unsupported tool_choice %q", s)
	}
	var obj struct {
		Function struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil || obj.Function.Name == "" {
		return nil, false, errors.New("unsupported tool_choice")
	}
	return mustJSON(map[string]string{"type": "tool", "name": obj.Function.Name}), false, nil
}

func maxTokens(extra map[string]json.RawMessage) (int, error) {
	for _, name := range []string{"max_tokens", "max_completion_tokens"} {
		if v, ok := extra[name]; ok && string(v) != "null" {
			var n int
			if err := json.Unmarshal(v, &n); err != nil {
				return 0, fmt.Errorf("invalid %s", name)
			}
			return n, nil
		}
	}
	return defaultMaxTokens, nil
}

func stopSequences(raw json.RawMessage) ([]string, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return []string{s}, nil
	}
	var ss []string
	if err := json.Unmarshal(raw, &ss); err != nil {
		return nil, errors.New("invalid stop")
	}
	return ss, nil
}

func nonNull(raw json.RawMessage) json.RawMessage {
	if string(raw) == "null" {
		return nil
	}
	return raw
}

// clampTemperature limits temperature to Anthropic's range [0, 1].
func clampTemperature(raw json.RawMessage) (json.RawMessage, error) {
	raw = nonNull(raw)
	if raw == nil {
		return nil, nil
	}
	var f float64
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, errors.New("invalid temperature")
	}
	switch {
	case f < 0:
		return json.RawMessage("0"), nil
	case f > 1:
		return json.RawMessage("1"), nil
	}
	return raw, nil
}

// ToAnthropic converts an OpenAI-shaped request into a Messages API body for
// model. Fields the Messages API has no counterpart for are dropped.
func ToAnthropic(req ir.ChatRequest, model string) ([]byte, error) {
	out := aRequest{Model: model, Stream: req.Stream, Messages: []aMessage{}}
	var system []string
	for i, rawMsg := range req.Messages {
		var m oaMessage
		if err := json.Unmarshal(rawMsg, &m); err != nil {
			return nil, errors.New("invalid message")
		}
		var role string
		var blocks []json.RawMessage
		var err error
		switch m.Role {
		case "system", "developer":
			text, err := contentText(m.Content, "\n\n")
			if err != nil {
				return nil, err
			}
			system = append(system, text)
			continue
		case "user":
			role = "user"
			blocks, err = userBlocks(m.Content)
		case "assistant":
			role = "assistant"
			blocks, err = assistantBlocks(m)
		case "tool":
			role = "user"
			var text string
			text, err = contentText(m.Content, "")
			blocks = []json.RawMessage{mustJSON(map[string]string{"type": "tool_result", "tool_use_id": m.ToolCallID, "content": text})}
		default:
			return nil, fmt.Errorf("unsupported message role %q", m.Role)
		}
		if err != nil {
			return nil, err
		}
		if len(blocks) == 0 && (role != "assistant" || i != len(req.Messages)-1) {
			continue // Anthropic rejects empty messages
		}
		if n := len(out.Messages); n > 0 && out.Messages[n-1].Role == role {
			out.Messages[n-1].Content = append(out.Messages[n-1].Content, blocks...)
			continue
		}
		out.Messages = append(out.Messages, aMessage{Role: role, Content: blocks})
	}
	for i := range out.Messages {
		if out.Messages[i].Content == nil {
			out.Messages[i].Content = []json.RawMessage{}
		}
	}
	out.System = strings.Join(system, "\n\n")

	var err error
	if out.MaxTokens, err = maxTokens(req.Extra); err != nil {
		return nil, err
	}
	if out.Temperature, err = clampTemperature(req.Extra["temperature"]); err != nil {
		return nil, err
	}
	out.TopP = nonNull(req.Extra["top_p"])
	if out.StopSequences, err = stopSequences(req.Extra["stop"]); err != nil {
		return nil, err
	}
	choice, none, err := convertToolChoice(req.Extra["tool_choice"])
	if err != nil {
		return nil, err
	}
	if out.Tools, err = convertTools(req.Tools); err != nil {
		return nil, err
	}
	if len(out.Tools) > 0 {
		if !none && string(req.Extra["parallel_tool_calls"]) == "false" {
			if choice, err = disableParallelToolUse(choice); err != nil {
				return nil, err
			}
		}
		out.ToolChoice = choice
	}
	return json.Marshal(out)
}

type aResponse struct {
	ID         string   `json:"id"`
	Content    []aBlock `json:"content"`
	StopReason string   `json:"stop_reason"`
	Usage      aUsage   `json:"usage"`
}

type aBlock struct {
	Type     string          `json:"type"`
	Text     string          `json:"text"`
	Thinking string          `json:"thinking"`
	ID       string          `json:"id"`
	Name     string          `json:"name"`
	Input    json.RawMessage `json:"input"`
}

type aUsage struct {
	InputTokens  int `json:"input_tokens"`
	OutputTokens int `json:"output_tokens"`
}

type oaUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

func toOAUsage(u *ir.Usage) oaUsage {
	return oaUsage{u.PromptTokens, u.CompletionTokens, u.PromptTokens + u.CompletionTokens}
}

// finishReason maps an Anthropic stop_reason to an OpenAI finish_reason.
func finishReason(s string) string {
	switch s {
	case "end_turn", "stop_sequence", "":
		return "stop"
	case "max_tokens":
		return "length"
	case "tool_use":
		return "tool_calls"
	case "refusal":
		return "content_filter"
	}
	return "stop"
}

// FromAnthropic converts a Messages API response into an OpenAI
// chat.completion whose model is clientModel.
func FromAnthropic(body []byte, clientModel string) ([]byte, *ir.Usage, error) {
	var r aResponse
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, nil, errors.New("invalid JSON from upstream")
	}
	var text, reasoning strings.Builder
	var calls []oaToolCall
	for _, b := range r.Content {
		switch b.Type {
		case "text":
			text.WriteString(b.Text)
		case "thinking":
			reasoning.WriteString(b.Thinking)
		case "tool_use":
			args := "{}"
			if len(b.Input) > 0 {
				var buf bytes.Buffer
				if err := json.Compact(&buf, b.Input); err != nil {
					return nil, nil, errors.New("invalid tool input from upstream")
				}
				args = buf.String()
			}
			tc := oaToolCall{ID: b.ID, Type: "function"}
			tc.Function.Name, tc.Function.Arguments = b.Name, args
			calls = append(calls, tc)
		}
	}
	msg := struct {
		Role      string       `json:"role"`
		Content   *string      `json:"content"`
		Reasoning string       `json:"reasoning,omitempty"`
		ToolCalls []oaToolCall `json:"tool_calls,omitempty"`
	}{Role: "assistant", Reasoning: reasoning.String(), ToolCalls: calls}
	if s := text.String(); s != "" || len(calls) == 0 {
		msg.Content = &s
	}
	usage := &ir.Usage{PromptTokens: r.Usage.InputTokens, CompletionTokens: r.Usage.OutputTokens}
	out, err := json.Marshal(map[string]any{
		"id":      r.ID,
		"object":  "chat.completion",
		"created": now().Unix(),
		"model":   clientModel,
		"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": finishReason(r.StopReason)}},
		"usage":   toOAUsage(usage),
	})
	if err != nil {
		return nil, nil, err
	}
	return out, usage, nil
}

// disableParallelToolUse adds disable_parallel_tool_use to the Anthropic
// tool_choice object choice (auto when nil).
func disableParallelToolUse(choice json.RawMessage) (json.RawMessage, error) {
	if choice == nil {
		choice = json.RawMessage(`{"type":"auto"}`)
	}
	var c map[string]any
	if err := json.Unmarshal(choice, &c); err != nil || c == nil {
		return nil, errors.New("invalid tool_choice")
	}
	c["disable_parallel_tool_use"] = true
	return mustJSON(c), nil
}
