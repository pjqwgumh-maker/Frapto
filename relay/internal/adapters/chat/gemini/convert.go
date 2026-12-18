// SPDX-License-Identifier: Apache-2.0
package gemini

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

// now is replaced in tests.
var now = time.Now

// ToolIDs assigns OpenAI tool-call IDs to Gemini function calls, which carry
// none. An ID is "call_" plus 19 hex characters of a SHA-256 over the
// response's responseId (or, when absent, a hash of the candidate content), the
// candidate index, the call's position among the response's function calls, the function
// name and its compact arguments, so the same response always gets the same
// IDs and the relay keeps no state between requests. A later request maps the
// ID back to the name from its own assistant tool_calls.
type ToolIDs struct {
	seed  string
	n     int
	names map[string]string
}

// NewToolIDs returns an empty ID assigner for one response.
func NewToolIDs() *ToolIDs { return &ToolIDs{names: map[string]string{}} }

// next returns the ID of the next function call of candidate 0.
func (t *ToolIDs) next(name, args string) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%s:%d:%d:%s:%s", t.seed, 0, t.n, name, args))
	t.n++
	id := "call_" + hex.EncodeToString(sum[:])[:19]
	t.names[id] = name
	return id
}

// setSeed fixes the per-response part of the hash input once.
func (t *ToolIDs) setSeed(responseID string, content json.RawMessage) {
	if t.seed != "" {
		return
	}
	if responseID != "" {
		t.seed = responseID
		return
	}
	sum := sha256.Sum256(content)
	t.seed = "content-" + hex.EncodeToString(sum[:])
}

// Name returns the function name an assigned ID belongs to.
func (t *ToolIDs) Name(id string) (string, bool) {
	n, ok := t.names[id]
	return n, ok
}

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
	ExtraContent *extraContent `json:"extra_content,omitempty"`
}

// extraContent carries Gemini's thoughtSignature on an OpenAI tool call, in the
// same shape as Google's own OpenAI-compatible endpoint, so the relay stays
// stateless across turns.
type extraContent struct {
	Google struct {
		ThoughtSignature string `json:"thought_signature,omitempty"`
	} `json:"google"`
}

// skipThoughtSignature is Gemini's documented placeholder for a function call
// whose signature is unknown (e.g. a turn produced by another model).
const skipThoughtSignature = "skip_thought_signature_validator"

func signatureExtra(sig string) *extraContent {
	if sig == "" {
		return nil
	}
	e := &extraContent{}
	e.Google.ThoughtSignature = sig
	return e
}

type oaPart struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	ImageURL struct {
		URL string `json:"url"`
	} `json:"image_url"`
}

type gPart struct {
	Text             string         `json:"text,omitempty"`
	Thought          bool           `json:"thought,omitempty"`
	ThoughtSignature string         `json:"thoughtSignature,omitempty"`
	InlineData       *gInlineData   `json:"inlineData,omitempty"`
	FunctionCall     *gFuncCall     `json:"functionCall,omitempty"`
	FunctionResponse *gFuncResponse `json:"functionResponse,omitempty"`
}

type gInlineData struct {
	MimeType string `json:"mimeType"`
	Data     string `json:"data"`
}

type gFuncCall struct {
	Name string          `json:"name"`
	Args json.RawMessage `json:"args,omitempty"`
}

type gFuncResponse struct {
	Name     string `json:"name"`
	Response struct {
		Content string `json:"content"`
	} `json:"response"`
}

type gContent struct {
	Role  string  `json:"role,omitempty"`
	Parts []gPart `json:"parts"`
}

type gFuncDecl struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

type gTool struct {
	FunctionDeclarations []gFuncDecl `json:"functionDeclarations"`
}

type gGenConfig struct {
	MaxOutputTokens  *int            `json:"maxOutputTokens,omitempty"`
	Temperature      json.RawMessage `json:"temperature,omitempty"`
	TopP             json.RawMessage `json:"topP,omitempty"`
	StopSequences    []string        `json:"stopSequences,omitempty"`
	ResponseMimeType string          `json:"responseMimeType,omitempty"`
}

type gRequest struct {
	SystemInstruction *gContent       `json:"systemInstruction,omitempty"`
	Contents          []gContent      `json:"contents"`
	Tools             []gTool         `json:"tools,omitempty"`
	ToolConfig        json.RawMessage `json:"toolConfig,omitempty"`
	GenerationConfig  *gGenConfig     `json:"generationConfig,omitempty"`
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func nonNull(raw json.RawMessage) json.RawMessage {
	if string(bytes.TrimSpace(raw)) == "null" {
		return nil
	}
	return raw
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

func userParts(raw json.RawMessage) ([]gPart, error) {
	parts, err := contentParts(raw)
	if err != nil {
		return nil, err
	}
	var out []gPart
	for _, p := range parts {
		switch p.Type {
		case "text":
			if p.Text != "" {
				out = append(out, gPart{Text: p.Text})
			}
		case "image_url":
			rest, ok := strings.CutPrefix(p.ImageURL.URL, "data:")
			meta, data, ok2 := strings.Cut(rest, ",")
			mime, isB64 := strings.CutSuffix(meta, ";base64")
			if !ok || !ok2 || !isB64 {
				return nil, errors.New("unsupported image URL: only base64 data URLs are supported")
			}
			out = append(out, gPart{InlineData: &gInlineData{MimeType: mime, Data: data}})
		}
	}
	return out, nil
}

func compactArgs(s string) (json.RawMessage, error) {
	if strings.TrimSpace(s) == "" {
		return json.RawMessage("{}"), nil
	}
	var buf bytes.Buffer
	if err := json.Compact(&buf, []byte(s)); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func convertTools(raw json.RawMessage) ([]gTool, error) {
	raw = nonNull(raw)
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
	if len(tools) == 0 {
		return nil, nil
	}
	decls := make([]gFuncDecl, 0, len(tools))
	for _, t := range tools {
		d := gFuncDecl{Name: t.Function.Name, Description: t.Function.Description}
		if p := nonNull(t.Function.Parameters); len(p) > 0 {
			s, err := SanitizeSchema(p)
			if err != nil {
				return nil, fmt.Errorf("tool %q: %w", t.Function.Name, err)
			}
			// Gemini rejects an object schema with no properties; a function
			// without parameters is declared by omitting them.
			var probe struct {
				Type       string         `json:"type"`
				Properties map[string]any `json:"properties"`
			}
			_ = json.Unmarshal(s, &probe)
			if probe.Type != "object" || len(probe.Properties) > 0 {
				d.Parameters = s
			}
		}
		decls = append(decls, d)
	}
	return []gTool{{FunctionDeclarations: decls}}, nil
}

func convertToolChoice(raw json.RawMessage) (json.RawMessage, error) {
	raw = nonNull(raw)
	if len(raw) == 0 {
		return nil, nil
	}
	cfg := func(mode string, names ...string) json.RawMessage {
		c := map[string]any{"mode": mode}
		if len(names) > 0 {
			c["allowedFunctionNames"] = names
		}
		return mustJSON(map[string]any{"functionCallingConfig": c})
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		switch s {
		case "auto":
			return cfg("AUTO"), nil
		case "required":
			return cfg("ANY"), nil
		case "none":
			return cfg("NONE"), nil
		}
		return nil, fmt.Errorf("unsupported tool_choice %q", s)
	}
	var obj struct {
		Function struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil || obj.Function.Name == "" {
		return nil, errors.New("unsupported tool_choice")
	}
	return cfg("ANY", obj.Function.Name), nil
}

func generationConfig(extra map[string]json.RawMessage) (*gGenConfig, error) {
	var g gGenConfig
	set := false
	for _, name := range []string{"max_tokens", "max_completion_tokens"} {
		if v := nonNull(extra[name]); v != nil {
			var n int
			if err := json.Unmarshal(v, &n); err != nil {
				return nil, fmt.Errorf("invalid %s", name)
			}
			g.MaxOutputTokens, set = &n, true
			break
		}
	}
	if v := nonNull(extra["temperature"]); v != nil {
		g.Temperature, set = v, true
	}
	if v := nonNull(extra["top_p"]); v != nil {
		g.TopP, set = v, true
	}
	if v := nonNull(extra["stop"]); v != nil {
		var s string
		if json.Unmarshal(v, &s) == nil {
			g.StopSequences = []string{s}
		} else if err := json.Unmarshal(v, &g.StopSequences); err != nil {
			return nil, errors.New("invalid stop")
		}
		set = set || len(g.StopSequences) > 0
	}
	if v := nonNull(extra["response_format"]); v != nil {
		var rf struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(v, &rf); err != nil {
			return nil, errors.New("invalid response_format")
		}
		if rf.Type == "json_object" {
			g.ResponseMimeType, set = "application/json", true
		}
	}
	if !set {
		return nil, nil
	}
	return &g, nil
}

// ToGemini converts an OpenAI-shaped request into a generateContent body. The
// model goes in the URL, not the body. A tool message's function name is taken
// from the tool_calls of an earlier assistant message in the same request.
func ToGemini(req ir.ChatRequest) ([]byte, error) {
	out := gRequest{Contents: []gContent{}}
	var system []string
	names := map[string]string{} // tool_call_id -> function name
	for _, rawMsg := range req.Messages {
		var m oaMessage
		if err := json.Unmarshal(rawMsg, &m); err != nil {
			return nil, errors.New("invalid message")
		}
		var role string
		var parts []gPart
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
			parts, err = userParts(m.Content)
		case "assistant":
			role = "model"
			parts, err = userParts(m.Content)
			for i, tc := range m.ToolCalls {
				args, cerr := compactArgs(tc.Function.Arguments)
				if cerr != nil {
					return nil, fmt.Errorf("invalid arguments in tool call %q", tc.ID)
				}
				names[tc.ID] = tc.Function.Name
				part := gPart{FunctionCall: &gFuncCall{Name: tc.Function.Name, Args: args}}
				if tc.ExtraContent != nil {
					part.ThoughtSignature = tc.ExtraContent.Google.ThoughtSignature
				}
				if i == 0 && part.ThoughtSignature == "" {
					// The first call of a model turn must carry a signature.
					part.ThoughtSignature = skipThoughtSignature
				}
				parts = append(parts, part)
			}
		case "tool":
			role = "user"
			name, ok := names[m.ToolCallID]
			if !ok {
				return nil, fmt.Errorf("tool message refers to unknown tool_call_id %q", m.ToolCallID)
			}
			var text string
			text, err = contentText(m.Content, "")
			fr := &gFuncResponse{Name: name}
			fr.Response.Content = text
			parts = []gPart{{FunctionResponse: fr}}
		default:
			return nil, fmt.Errorf("unsupported message role %q", m.Role)
		}
		if err != nil {
			return nil, err
		}
		if len(parts) == 0 {
			continue // Gemini rejects contents without parts
		}
		if n := len(out.Contents); n > 0 && out.Contents[n-1].Role == role {
			out.Contents[n-1].Parts = append(out.Contents[n-1].Parts, parts...)
			continue
		}
		out.Contents = append(out.Contents, gContent{Role: role, Parts: parts})
	}
	if len(system) > 0 {
		out.SystemInstruction = &gContent{Parts: []gPart{{Text: strings.Join(system, "\n\n")}}}
	}
	var err error
	if out.Tools, err = convertTools(req.Tools); err != nil {
		return nil, err
	}
	if len(out.Tools) > 0 {
		if out.ToolConfig, err = convertToolChoice(req.Extra["tool_choice"]); err != nil {
			return nil, err
		}
	}
	if out.GenerationConfig, err = generationConfig(req.Extra); err != nil {
		return nil, err
	}
	return json.Marshal(out)
}

type gResponse struct {
	ResponseID string `json:"responseId"`
	Candidates []struct {
		Content      gContent `json:"content"`
		FinishReason string   `json:"finishReason"`
	} `json:"candidates"`
	PromptFeedback *struct {
		BlockReason string `json:"blockReason"`
	} `json:"promptFeedback"`
	UsageMetadata *struct {
		PromptTokenCount     int `json:"promptTokenCount"`
		CandidatesTokenCount int `json:"candidatesTokenCount"`
		ThoughtsTokenCount   int `json:"thoughtsTokenCount"`
	} `json:"usageMetadata"`
}

type oaUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

func toOAUsage(u *ir.Usage) oaUsage {
	return oaUsage{u.PromptTokens, u.CompletionTokens, u.PromptTokens + u.CompletionTokens}
}

func (r *gResponse) usage() *ir.Usage {
	if r.UsageMetadata == nil {
		return &ir.Usage{}
	}
	return &ir.Usage{PromptTokens: r.UsageMetadata.PromptTokenCount, CompletionTokens: r.UsageMetadata.CandidatesTokenCount + r.UsageMetadata.ThoughtsTokenCount}
}

func isFilterReason(s string) bool {
	switch s {
	case "SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY":
		return true
	}
	return false
}

// finishReason maps a Gemini finishReason to an OpenAI finish_reason.
func finishReason(s string, hasCalls bool) string {
	switch {
	case isFilterReason(s):
		return "content_filter"
	case hasCalls:
		return "tool_calls"
	case s == "MAX_TOKENS":
		return "length"
	}
	return "stop"
}

func contentFilterError(reason string) error {
	return &chat.UpstreamError{Class: chat.ClassContentFilter, Message: "response blocked by upstream safety filter: " + reason}
}

// blocked returns a content_filter error when the response holds no output
// because of a safety block, or nil.
func (r *gResponse) blocked() error {
	if r.PromptFeedback != nil && r.PromptFeedback.BlockReason != "" {
		return contentFilterError(r.PromptFeedback.BlockReason)
	}
	if len(r.Candidates) > 0 && isFilterReason(r.Candidates[0].FinishReason) && len(r.Candidates[0].Content.Parts) == 0 {
		return contentFilterError(r.Candidates[0].FinishReason)
	}
	return nil
}

// candidateContent returns the raw content of candidate 0, used to seed tool
// IDs when the response has no responseId.
func candidateContent(body []byte) json.RawMessage {
	var raw struct {
		Candidates []struct {
			Content json.RawMessage `json:"content"`
		} `json:"candidates"`
	}
	_ = json.Unmarshal(body, &raw)
	if len(raw.Candidates) == 0 {
		return nil
	}
	return raw.Candidates[0].Content
}

func toolCall(p gPart, ids *ToolIDs) (oaToolCall, error) {
	fc := p.FunctionCall
	args := "{}"
	if a := nonNull(fc.Args); len(a) > 0 {
		var buf bytes.Buffer
		if err := json.Compact(&buf, a); err != nil {
			return oaToolCall{}, errors.New("invalid function call args from upstream")
		}
		args = buf.String()
	}
	tc := oaToolCall{ID: ids.next(fc.Name, args), Type: "function"}
	tc.Function.Name, tc.Function.Arguments = fc.Name, args
	tc.ExtraContent = signatureExtra(p.ThoughtSignature)
	return tc, nil
}

// FromGemini converts a generateContent response into an OpenAI
// chat.completion whose model is clientModel. Function calls get IDs from ids.
func FromGemini(body []byte, clientModel string, ids *ToolIDs) ([]byte, *ir.Usage, error) {
	var r gResponse
	if err := json.Unmarshal(body, &r); err != nil {
		return nil, nil, errors.New("invalid JSON from upstream")
	}
	if err := r.blocked(); err != nil {
		return nil, nil, err
	}
	if len(r.Candidates) == 0 {
		return nil, nil, errors.New("no candidates from upstream")
	}
	cand := r.Candidates[0]
	ids.setSeed(r.ResponseID, candidateContent(body))
	var text, reasoning strings.Builder
	var calls []oaToolCall
	for _, p := range cand.Content.Parts {
		switch {
		case p.FunctionCall != nil:
			tc, err := toolCall(p, ids)
			if err != nil {
				return nil, nil, err
			}
			calls = append(calls, tc)
		case p.Thought:
			reasoning.WriteString(p.Text)
		default:
			text.WriteString(p.Text)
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
	usage := r.usage()
	out, err := json.Marshal(map[string]any{
		"id":      r.ResponseID,
		"object":  "chat.completion",
		"created": now().Unix(),
		"model":   clientModel,
		"choices": []any{map[string]any{"index": 0, "message": msg, "finish_reason": finishReason(cand.FinishReason, len(calls) > 0)}},
		"usage":   toOAUsage(usage),
	})
	if err != nil {
		return nil, nil, err
	}
	return out, usage, nil
}
