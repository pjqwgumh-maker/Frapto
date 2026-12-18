// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

type goldenCase struct {
	Name    string
	In, Out json.RawMessage
}

func readGolden(t *testing.T, name string) []goldenCase {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name+".json"))
	require.NoError(t, err)
	var cases []goldenCase
	require.NoError(t, json.Unmarshal(b, &cases))
	require.NotEmpty(t, cases)
	return cases
}

func TestRequestToIRGolden(t *testing.T) {
	for _, c := range readGolden(t, "inbound_request") {
		req, err := RequestToIR(c.In)
		require.NoError(t, err, c.Name)
		got, err := json.Marshal(req)
		require.NoError(t, err)
		require.JSONEq(t, string(c.Out), string(got), c.Name)
	}
}

func TestRequestToIRRejects(t *testing.T) {
	for _, in := range []string{
		`{"model":"m","messages":[{"role":"system","content":"x"}]}`,
		`{"model":"m","messages":[],"tools":[{"type":"web_search_20250305","name":"web_search"}]}`,
		`{"model":"m","messages":[],"tool_choice":{"type":"bogus"}}`,
		`{"model":"m","messages":[{"role":"user","content":[{"type":"image","source":{"type":"file","file_id":"f"}}]}]}`,
		`not json`,
	} {
		_, err := RequestToIR([]byte(in))
		require.Error(t, err, in)
	}
}

// Tool IDs, names and input bytes survive Anthropic -> IR -> Anthropic.
func TestInboundToolArgumentsByteFaithful(t *testing.T) {
	in := `{"model":"m","max_tokens":1,"messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_9","name":"q","input":{"s":"<a&b>","n":[1,2]}}]}]}`
	req, err := RequestToIR([]byte(in))
	require.NoError(t, err)
	var m struct {
		ToolCalls []struct {
			ID       string
			Function struct{ Name, Arguments string }
		} `json:"tool_calls"`
	}
	require.NoError(t, json.Unmarshal(req.Messages[0], &m))
	require.Equal(t, "toolu_9", m.ToolCalls[0].ID)
	require.Equal(t, "q", m.ToolCalls[0].Function.Name)
	require.Equal(t, `{"s":"<a&b>","n":[1,2]}`, m.ToolCalls[0].Function.Arguments)

	resp := `{"id":"x","choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","tool_calls":[{"id":"toolu_9","type":"function","function":{"name":"q","arguments":"{\"s\":\"<a&b>\",\"n\":[1,2]}"}}]}}]}`
	out, err := ResponseFromIR([]byte(resp), "m")
	require.NoError(t, err)
	require.Contains(t, string(out), `"input":{"s":"<a&b>","n":[1,2]}`)
}

func TestResponseFromIRGolden(t *testing.T) {
	for _, c := range readGolden(t, "inbound_response") {
		got, err := ResponseFromIR(c.In, "route:fast")
		require.NoError(t, err, c.Name)
		require.JSONEq(t, string(c.Out), string(got), c.Name)
	}
}

func TestResponseFromIRRejectsInvalid(t *testing.T) {
	for _, in := range []string{`[]`, `{"choices":[]}`, `{"choices":[{"message":{"tool_calls":[{"id":"a","function":{"name":"f","arguments":"{bad"}}]}}]}`} {
		_, err := ResponseFromIR([]byte(in), "m")
		require.Error(t, err, in)
	}
}

type sseEvent struct {
	Name string
	Data map[string]any
}

func parseSSE(t *testing.T, s string) []sseEvent {
	t.Helper()
	var out []sseEvent
	sc := bufio.NewScanner(strings.NewReader(s))
	var name string
	for sc.Scan() {
		line := sc.Text()
		if v, ok := strings.CutPrefix(line, "event: "); ok {
			name = v
		}
		if v, ok := strings.CutPrefix(line, "data: "); ok {
			var d map[string]any
			require.NoError(t, json.Unmarshal([]byte(v), &d))
			require.Equal(t, name, d["type"])
			out = append(out, sseEvent{name, d})
		}
	}
	return out
}

func names(evs []sseEvent) []string {
	var out []string
	for _, e := range evs {
		out = append(out, e.Name)
	}
	return out
}

func TestStreamEncoderTextAndTools(t *testing.T) {
	var buf bytes.Buffer
	flushes := 0
	e := NewStreamEncoder(&buf, func() { flushes++ }, "route:fast")
	for _, c := range []string{
		`{"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}`,
		`{"id":"c1","choices":[{"index":0,"delta":{"reasoning":"hmm"}}]}`,
		`{"id":"c1","choices":[{"index":0,"delta":{"content":"Hi"}}]}`,
		`{"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"f","arguments":""},"extra_content":{"google":{"thought_signature":"sig"}}}]}}]}`,
		`{"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"a\":"}}]}}]}`,
		`{"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"<x>\"}"}}]}}]}`,
		`{"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`,
		`{"id":"c1","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":9}}`,
	} {
		require.NoError(t, e.Chunk([]byte(c)))
	}
	require.NoError(t, e.Finish(nil))
	evs := parseSSE(t, buf.String())
	require.Equal(t, []string{"message_start",
		"content_block_start", "content_block_delta", "content_block_stop",
		"content_block_start", "content_block_delta", "content_block_stop",
		"content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
		"message_delta", "message_stop"}, names(evs))
	require.Equal(t, len(evs), flushes)
	msg := evs[0].Data["message"].(map[string]any)
	require.Equal(t, "route:fast", msg["model"])
	require.Equal(t, "msg_c1", msg["id"])
	require.Equal(t, "thinking", evs[1].Data["content_block"].(map[string]any)["type"])
	require.Equal(t, "hmm", evs[2].Data["delta"].(map[string]any)["thinking"])
	require.Equal(t, "Hi", evs[5].Data["delta"].(map[string]any)["text"])
	tu := evs[7].Data["content_block"].(map[string]any)
	require.Equal(t, "call_1", tu["id"])
	require.Equal(t, "f", tu["name"])
	require.Equal(t, float64(2), evs[7].Data["index"])
	require.Equal(t, map[string]any{"google": map[string]any{"thought_signature": "sig"}}, tu["extra_content"])
	require.Contains(t, buf.String(), `"partial_json":"\"<x>\"}"`)
	md := evs[11].Data
	require.Equal(t, "tool_use", md["delta"].(map[string]any)["stop_reason"])
	require.Equal(t, float64(9), md["usage"].(map[string]any)["output_tokens"])
	require.Equal(t, float64(7), md["usage"].(map[string]any)["input_tokens"])
}

// toolStream feeds chunks with the given tool_calls deltas and returns the
// events and each tool_use block's reassembled input by block index.
func toolStream(t *testing.T, deltas ...string) ([]sseEvent, map[float64]string, map[float64]map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	e := NewStreamEncoder(&buf, nil, "m")
	for _, d := range deltas {
		require.NoError(t, e.Chunk([]byte(`{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[`+d+`]}}]}`)))
	}
	require.NoError(t, e.Finish(nil))
	evs := parseSSE(t, buf.String())
	inputs := map[float64]string{}
	starts := map[float64]map[string]any{}
	open := map[float64]bool{}
	for _, ev := range evs {
		idx, _ := ev.Data["index"].(float64)
		switch ev.Name {
		case "content_block_start":
			require.False(t, open[idx])
			_, done := starts[idx]
			require.False(t, done, "block index reused")
			open[idx] = true
			starts[idx] = ev.Data["content_block"].(map[string]any)
		case "content_block_delta":
			require.True(t, open[idx], "delta for closed block")
			inputs[idx] += ev.Data["delta"].(map[string]any)["partial_json"].(string)
		case "content_block_stop":
			open[idx] = false
		}
	}
	return evs, inputs, starts
}

func TestStreamEncoderPartialArgsInStartChunk(t *testing.T) {
	_, inputs, starts := toolStream(t,
		`{"index":0,"id":"call_1","type":"function","function":{"name":"f","arguments":"{\"a\":"}}`,
		`{"index":0,"function":{"arguments":"1}"}}`)
	require.Len(t, starts, 1)
	require.Equal(t, map[string]any{}, starts[0]["input"])
	require.Equal(t, "call_1", starts[0]["id"])
	require.Equal(t, `{"a":1}`, inputs[0])
}

func TestStreamEncoderRepeatedIDOnEachDelta(t *testing.T) {
	_, inputs, starts := toolStream(t,
		`{"index":0,"id":"call_1","function":{"name":"f","arguments":""}}`,
		`{"index":0,"id":"call_1","function":{"arguments":"{\"a\""}}`,
		`{"index":0,"id":"call_1","function":{"arguments":":2}"}}`)
	require.Len(t, starts, 1)
	require.Equal(t, `{"a":2}`, inputs[0])
}

func TestStreamEncoderInterleavedToolIndexes(t *testing.T) {
	_, inputs, starts := toolStream(t,
		`{"index":0,"id":"call_a","function":{"name":"f","arguments":"{\"x\":"}}`,
		`{"index":1,"id":"call_b","function":{"name":"g","arguments":"{\"y\":"}}`,
		`{"index":0,"function":{"arguments":"1}"}}`,
		`{"index":1,"function":{"arguments":"2}"}}`)
	require.Len(t, starts, 2)
	require.Equal(t, "call_a", starts[0]["id"])
	require.Equal(t, "call_b", starts[1]["id"])
	require.Equal(t, `{"x":1}`, inputs[0])
	require.Equal(t, `{"y":2}`, inputs[1])
}

func TestStreamEncoderTextAfterToolIsKept(t *testing.T) {
	var buf bytes.Buffer
	e := NewStreamEncoder(&buf, nil, "m")
	require.NoError(t, e.Chunk([]byte(`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"f","arguments":"{}"}}]}}]}`)))
	require.NoError(t, e.Chunk([]byte(`{"choices":[{"delta":{"content":"after"}}]}`)))
	require.NoError(t, e.Chunk([]byte(`{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":""}}]}}]}`)))
	require.NoError(t, e.Finish(nil))
	require.Contains(t, buf.String(), `"text":"after"`)
}

func TestStreamEncoderInvalidChunkIsNotWriteError(t *testing.T) {
	e := NewStreamEncoder(&bytes.Buffer{}, nil, "m")
	err := e.Chunk([]byte(`{bad`))
	require.Error(t, err)
	var we *WriteError
	require.False(t, errors.As(err, &we))

	e = NewStreamEncoder(failWriter{}, nil, "m")
	err = e.Chunk([]byte(`{"choices":[{"delta":{"content":"a"}}]}`))
	require.ErrorAs(t, err, &we)
}

type failWriter struct{}

func (failWriter) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func TestStreamEncoderUsageOnlyFinalChunk(t *testing.T) {
	var buf bytes.Buffer
	e := NewStreamEncoder(&buf, nil, "m")
	require.NoError(t, e.Chunk([]byte(`{"id":"x","choices":[{"delta":{"content":"a"},"finish_reason":"stop"}]}`)))
	require.NoError(t, e.Chunk([]byte(`{"id":"x","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3}}`)))
	require.NoError(t, e.Finish(nil))
	evs := parseSSE(t, buf.String())
	u := evs[len(evs)-2].Data["usage"].(map[string]any)
	require.Equal(t, float64(11), u["input_tokens"])
	require.Equal(t, float64(3), u["output_tokens"])
}

func TestStreamEncoderFinishUsageOverride(t *testing.T) {
	var buf bytes.Buffer
	e := NewStreamEncoder(&buf, nil, "m")
	require.NoError(t, e.Chunk([]byte(`{"id":"x","usage":{"prompt_tokens":4},"choices":[{"delta":{"content":"a"}}]}`)))
	require.NoError(t, e.Finish(&ir.Usage{PromptTokens: 4, CompletionTokens: 2}))
	evs := parseSSE(t, buf.String())
	require.Equal(t, float64(4), evs[0].Data["message"].(map[string]any)["usage"].(map[string]any)["input_tokens"])
	last := evs[len(evs)-2].Data
	require.Equal(t, "end_turn", last["delta"].(map[string]any)["stop_reason"])
	require.Equal(t, float64(2), last["usage"].(map[string]any)["output_tokens"])
}

func TestStreamEncoderError(t *testing.T) {
	var buf bytes.Buffer
	e := NewStreamEncoder(&buf, nil, "m")
	require.NoError(t, e.Chunk([]byte(`{"id":"x","choices":[{"delta":{"content":"a"}}]}`)))
	require.NoError(t, e.Error("api_error", "upstream stream interrupted"))
	evs := parseSSE(t, buf.String())
	require.Equal(t, []string{"message_start", "content_block_start", "content_block_delta", "error"}, names(evs))
	require.Equal(t, map[string]any{"type": "api_error", "message": "upstream stream interrupted"}, evs[3].Data["error"])
	require.NotContains(t, buf.String(), "message_stop")
}
