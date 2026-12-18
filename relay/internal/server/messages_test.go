// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

func messagesBody(model string, stream bool) io.Reader {
	b, _ := json.Marshal(map[string]any{"model": model, "max_tokens": 64, "stream": stream,
		"messages": []any{map[string]any{"role": "user", "content": "hi"}}})
	return strings.NewReader(string(b))
}

type anthropicEvent struct {
	Name string
	Data string
}

func anthropicEvents(t *testing.T, r io.Reader) []anthropicEvent {
	t.Helper()
	var out []anthropicEvent
	var name string
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), "event: "); ok {
			name = v
		}
		if v, ok := strings.CutPrefix(sc.Text(), "data: "); ok {
			out = append(out, anthropicEvent{name, v})
		}
	}
	return out
}

func anthropicErr(t *testing.T, resp *http.Response) (string, string) {
	t.Helper()
	var b struct {
		Type  string
		Error struct{ Type, Message string }
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "error", b.Type)
	return b.Error.Type, b.Error.Message
}

func TestMessagesNonStream(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "POST", "/v1/messages", messagesBody("route:fast", false), nil)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "application/json", resp.Header.Get("Content-Type"))
	var b struct {
		Type, Role, Model string
		StopReason        string `json:"stop_reason"`
		Content           []struct{ Type, Text string }
		Usage             struct {
			In  int `json:"input_tokens"`
			Out int `json:"output_tokens"`
		}
	}
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&b))
	require.Equal(t, "message", b.Type)
	require.Equal(t, "assistant", b.Role)
	require.Equal(t, "route:fast", b.Model)
	require.Equal(t, "end_turn", b.StopReason)
	require.Equal(t, "text", b.Content[0].Type)
	require.Equal(t, "fake response from m", b.Content[0].Text)
	require.Equal(t, 1, b.Usage.In)
	require.Equal(t, 4, b.Usage.Out)
}

func TestMessagesStreamEventOrder(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "POST", "/v1/messages", messagesBody("route:fast", true), nil)
	require.Equal(t, 200, resp.StatusCode)
	require.Equal(t, "text/event-stream", resp.Header.Get("Content-Type"))
	require.Equal(t, "a/m", resp.Header.Get("X-Frapto-Target"))
	ev := anthropicEvents(t, resp.Body)
	var got []string
	for _, x := range ev {
		got = append(got, x.Name)
	}
	require.Equal(t, []string{"message_start", "content_block_start",
		"content_block_delta", "content_block_delta", "content_block_delta",
		"content_block_stop", "message_delta", "message_stop"}, got)
	require.Contains(t, ev[0].Data, `"model":"route:fast"`)
	var md struct {
		Delta struct {
			StopReason string `json:"stop_reason"`
		}
		Usage struct {
			Out int `json:"output_tokens"`
		}
	}
	require.NoError(t, json.Unmarshal([]byte(ev[6].Data), &md))
	require.Equal(t, "end_turn", md.Delta.StopReason)
	require.Positive(t, md.Usage.Out) // fake reports no usage: estimated
}

func TestMessagesStreamMidError(t *testing.T) {
	e := newEnv(t, map[string][]string{"a": {"drop:1"}}, nil)
	resp := e.do(t, "POST", "/v1/messages", messagesBody("route:fast", true), nil)
	require.Equal(t, 200, resp.StatusCode)
	ev := anthropicEvents(t, resp.Body)
	require.Len(t, ev, 4)
	require.Equal(t, "message_start", ev[0].Name)
	require.Equal(t, "content_block_delta", ev[2].Name)
	require.Equal(t, "error", ev[3].Name)
	require.JSONEq(t, `{"type":"error","error":{"type":"api_error","message":"upstream stream interrupted"}}`, ev[3].Data)
	for _, x := range ev {
		require.NotEqual(t, "message_stop", x.Name)
	}
}

func TestMessagesAcceptsXAPIKey(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "POST", "/v1/messages", messagesBody("route:fast", false),
		map[string]string{"Authorization": "", "x-api-key": testToken, "anthropic-version": "2023-06-01"})
	require.Equal(t, 200, resp.StatusCode)

	resp = e.do(t, "POST", "/v1/messages", messagesBody("route:fast", false),
		map[string]string{"Authorization": "", "x-api-key": "frl_wrong"})
	require.Equal(t, 401, resp.StatusCode)
	typ, _ := anthropicErr(t, resp)
	require.Equal(t, "authentication_error", typ)

	// x-api-key is accepted only on /v1/messages.
	resp = e.do(t, "POST", "/v1/chat/completions", chatBody("route:fast", false),
		map[string]string{"Authorization": "", "x-api-key": testToken})
	require.Equal(t, 401, resp.StatusCode)
}

func TestMessagesErrorShape(t *testing.T) {
	e := newEnv(t, nil, nil)
	resp := e.do(t, "POST", "/v1/messages", messagesBody("route:nope", false), nil)
	require.Equal(t, 404, resp.StatusCode)
	typ, _ := anthropicErr(t, resp)
	require.Equal(t, "not_found_error", typ)

	resp = e.do(t, "POST", "/v1/messages", strings.NewReader(`{bad`), nil)
	require.Equal(t, 400, resp.StatusCode)
	typ, _ = anthropicErr(t, resp)
	require.Equal(t, "invalid_request_error", typ)

	resp = e.do(t, "POST", "/v1/messages", strings.NewReader(`{"model":"route:fast","messages":[{"role":"system","content":"x"}]}`), nil)
	require.Equal(t, 400, resp.StatusCode)
	typ, _ = anthropicErr(t, resp)
	require.Equal(t, "invalid_request_error", typ)
}

func TestMessagesUpstreamErrors(t *testing.T) {
	for _, c := range []struct {
		script   []string
		status   int
		typ, msg string
	}{
		{[]string{"500"}, 503, "overloaded_error", "all targets failed"},
		{[]string{"400"}, 400, "invalid_request_error", "fake bad request"},
		{[]string{"content_filter"}, 400, "invalid_request_error", "fake content filtered"},
	} {
		e := newEnv(t, map[string][]string{"a": c.script, "b": c.script}, nil)
		resp := e.do(t, "POST", "/v1/messages", messagesBody("route:fast", false), nil)
		require.Equal(t, c.status, resp.StatusCode, c.script)
		typ, msg := anthropicErr(t, resp)
		require.Equal(t, c.typ, typ, c.script)
		require.Equal(t, c.msg, msg, c.script)
	}
}

func TestMessagesFallbackHeaders(t *testing.T) {
	for _, stream := range []bool{false, true} {
		e := newEnv(t, map[string][]string{"a": {"429"}, "b": {"ok"}}, nil)
		resp := e.do(t, "POST", "/v1/messages", messagesBody("route:fast", stream), nil)
		require.Equal(t, 200, resp.StatusCode)
		require.Equal(t, "b/m", resp.Header.Get("X-Frapto-Target"))
		require.Equal(t, "fast", resp.Header.Get("X-Frapto-Route"))
		require.Equal(t, "2", resp.Header.Get("X-Frapto-Attempts"))
		require.Equal(t, "a:rate_limited", resp.Header.Get("X-Frapto-Fallback-Reason"))
		require.True(t, strings.HasPrefix(resp.Header.Get("X-Frapto-Request-Id"), "req_"))
		_, _ = io.Copy(io.Discard, resp.Body)
	}
}

func TestMessagesRecorded(t *testing.T) {
	e, st, rec := recEnv(t, nil)
	resp := e.do(t, "POST", "/v1/messages", messagesBody("route:fast", false), nil)
	require.Equal(t, 200, resp.StatusCode)
	_, _ = io.Copy(io.Discard, resp.Body)
	require.NoError(t, rec.Close())
	got, err := st.ListRequests(context.Background(), store.RequestFilter{})
	require.NoError(t, err)
	require.Len(t, got, 1)
	require.Equal(t, "a/m", got[0].Target)
	require.Equal(t, 4, got[0].CompletionTokens)
}
