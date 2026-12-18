// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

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

type event struct {
	data []byte
	err  error
}

// stream is a ChunkStream backed by one reader goroutine.
type stream struct {
	cancel    context.CancelFunc
	body      io.ReadCloser
	conv      *converter
	events    chan event
	done      chan struct{}
	wg        sync.WaitGroup
	closeOnce sync.Once
	idle      time.Duration
	first     *event
	finished  error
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
	var ttftExpired atomic.Bool
	ttft := time.AfterFunc(a.policy.TTFTTimeout.Duration, func() {
		ttftExpired.Store(true)
		cancel()
	})
	ttftErr := func() error {
		return &chat.UpstreamError{Class: chat.ClassTimeout, Message: "no first chunk within ttft_timeout"}
	}
	resp, err := a.client.Do(hr)
	if err != nil {
		ttft.Stop()
		cancel()
		if ttftExpired.Load() {
			return nil, ttftErr()
		}
		return nil, transportError(err)
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		// Read the error body while the TTFT timer still applies.
		err := statusError(resp)
		ttft.Stop()
		_ = resp.Body.Close()
		cancel()
		if ttftExpired.Load() {
			return nil, ttftErr()
		}
		return nil, err
	}
	s := &stream{
		cancel: cancel, body: resp.Body, events: make(chan event), done: make(chan struct{}),
		idle: a.policy.StreamIdleTimeout.Duration,
		conv: &converter{model: req.Model, created: now().Unix(), tools: map[int]int{}},
	}
	s.wg.Add(1)
	go s.read()
	ev := <-s.events
	if !ttft.Stop() || ttftExpired.Load() {
		// The timer fired (and cancelled the request) around the first event.
		_ = s.Close()
		return nil, ttftErr()
	}
	if ev.err != nil {
		_ = s.Close()
		var ue *chat.UpstreamError
		switch {
		case errors.Is(ev.err, io.EOF), errors.Is(ev.err, errNoMessageStop):
			return nil, &chat.UpstreamError{Class: chat.ClassServer, Status: resp.StatusCode, Message: "stream ended before first chunk"}
		case errors.As(ev.err, &ue):
			return nil, ue
		case ctx.Err() != nil:
			return nil, ctx.Err()
		default:
			return nil, transportError(ev.err)
		}
	}
	s.first = &ev
	return s, nil
}

func (s *stream) send(ev event) bool {
	select {
	case s.events <- ev:
		return true
	case <-s.done:
		return false
	}
}

func (s *stream) read() {
	defer s.wg.Done()
	r := streamutil.NewSSEReader(s.body)
	for {
		data, err := r.Next()
		if err != nil {
			if errors.Is(err, io.EOF) {
				err = errNoMessageStop
			}
			s.send(event{err: err})
			return
		}
		chunks, err := s.conv.convert(data)
		for _, c := range chunks {
			if !s.send(event{data: c}) {
				return
			}
		}
		if err != nil {
			s.send(event{err: err})
			return
		}
	}
}

// Next returns the next chunk, io.EOF at the end, or a timeout UpstreamError
// when no chunk arrives within stream_idle_timeout.
func (s *stream) Next(ctx context.Context) (ir.Chunk, error) {
	if s.first != nil {
		ev := s.first
		s.first = nil
		return ir.Chunk{Data: ev.data}, nil
	}
	if s.finished != nil {
		return ir.Chunk{}, s.finished
	}
	timer := time.NewTimer(s.idle)
	defer timer.Stop()
	select {
	case ev := <-s.events:
		if ev.err != nil {
			var ue *chat.UpstreamError
			switch {
			case errors.Is(ev.err, io.EOF):
				s.finished = io.EOF
			case errors.As(ev.err, &ue):
				s.finished = ue
			default:
				s.finished = transportError(ev.err)
			}
			return ir.Chunk{}, s.finished
		}
		return ir.Chunk{Data: ev.data}, nil
	case <-timer.C:
		s.finished = &chat.UpstreamError{Class: chat.ClassTimeout, Message: "stream idle timeout"}
		s.cancel()
		return ir.Chunk{}, s.finished
	case <-ctx.Done():
		return ir.Chunk{}, ctx.Err()
	}
}

// Close aborts the upstream request and waits for the reader goroutine.
func (s *stream) Close() error {
	s.closeOnce.Do(func() {
		s.cancel()
		close(s.done)
		_ = s.body.Close()
		s.wg.Wait()
	})
	return nil
}
