// SPDX-License-Identifier: Apache-2.0

// Package ir holds the relay's intermediate representation: OpenAI-shaped
// request and response types that keep unknown fields for pass-through.
package ir

import "encoding/json"

// ChatRequest is an OpenAI chat completion request. Fields not modelled here
// are kept in Extra and written back out unchanged.
type ChatRequest struct {
	Model    string                     `json:"model"`
	Messages []json.RawMessage          `json:"messages"`
	Stream   bool                       `json:"stream,omitempty"`
	Tools    json.RawMessage            `json:"tools,omitempty"`
	Extra    map[string]json.RawMessage `json:"-"`
}

type chatRequestKnown struct {
	Model    string            `json:"model"`
	Messages []json.RawMessage `json:"messages"`
	Stream   bool              `json:"stream,omitempty"`
	Tools    json.RawMessage   `json:"tools,omitempty"`
}

var knownFields = map[string]bool{"model": true, "messages": true, "stream": true, "tools": true}

// UnmarshalJSON decodes the known fields and stores the rest in Extra.
func (r *ChatRequest) UnmarshalJSON(b []byte) error {
	var k chatRequestKnown
	if err := json.Unmarshal(b, &k); err != nil {
		return err
	}
	var all map[string]json.RawMessage
	if err := json.Unmarshal(b, &all); err != nil {
		return err
	}
	extra := map[string]json.RawMessage{}
	for name, v := range all {
		if !knownFields[name] {
			extra[name] = v
		}
	}
	*r = ChatRequest{Model: k.Model, Messages: k.Messages, Stream: k.Stream, Tools: k.Tools, Extra: extra}
	return nil
}

// MarshalJSON writes the known fields together with Extra.
func (r ChatRequest) MarshalJSON() ([]byte, error) {
	out := make(map[string]json.RawMessage, len(r.Extra)+4)
	for name, v := range r.Extra {
		if !knownFields[name] {
			out[name] = v
		}
	}
	put := func(name string, v any) error {
		b, err := json.Marshal(v)
		if err != nil {
			return err
		}
		out[name] = b
		return nil
	}
	if err := put("model", r.Model); err != nil {
		return nil, err
	}
	msgs := r.Messages
	if msgs == nil {
		msgs = []json.RawMessage{}
	}
	if err := put("messages", msgs); err != nil {
		return nil, err
	}
	if r.Stream {
		out["stream"] = json.RawMessage("true")
	}
	if len(r.Tools) > 0 {
		out["tools"] = r.Tools
	}
	return json.Marshal(out)
}

// WithModel returns a copy of r with Model replaced.
func (r ChatRequest) WithModel(m string) ChatRequest {
	r.Model = m
	return r
}

// ChatResponse is the upstream response body, with model already rewritten.
type ChatResponse struct {
	Raw   json.RawMessage
	Usage *Usage
}

// Usage is the token accounting reported by the upstream.
type Usage struct{ PromptTokens, CompletionTokens int }

// Chunk is the payload of one SSE event ("[DONE]" is never a Chunk).
type Chunk struct{ Data []byte }
