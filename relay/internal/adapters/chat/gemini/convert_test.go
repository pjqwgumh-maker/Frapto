// SPDX-License-Identifier: Apache-2.0
package gemini

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

func fixedNow(t *testing.T) {
	old := now
	now = func() time.Time { return time.Unix(1700000000, 0) }
	t.Cleanup(func() { now = old })
}

func TestToGeminiGolden(t *testing.T) {
	for _, name := range []string{"to_text", "to_system", "to_params", "to_tools", "to_thought_signature"} {
		b, err := os.ReadFile(filepath.Join("testdata", name+".json"))
		require.NoError(t, err)
		var cases []struct{ In, Out json.RawMessage }
		require.NoError(t, json.Unmarshal(b, &cases), name)
		require.NotEmpty(t, cases)
		for i, c := range cases {
			var req ir.ChatRequest
			require.NoError(t, json.Unmarshal(c.In, &req), name)
			got, err := ToGemini(req)
			require.NoError(t, err, "%s case %d", name, i)
			require.JSONEq(t, string(c.Out), string(got), "%s case %d", name, i)
		}
	}
}

func TestFromGeminiGolden(t *testing.T) {
	fixedNow(t)
	for _, name := range []string{"from_text", "from_tools", "from_thinking"} {
		b, err := os.ReadFile(filepath.Join("testdata", name+".json"))
		require.NoError(t, err)
		var cases []struct{ In, Out json.RawMessage }
		require.NoError(t, json.Unmarshal(b, &cases), name)
		require.NotEmpty(t, cases)
		for i, c := range cases {
			got, _, err := FromGemini(c.In, "gemini/flash", NewToolIDs())
			require.NoError(t, err, "%s case %d", name, i)
			require.JSONEq(t, string(c.Out), string(got), "%s case %d", name, i)
		}
	}
}

func TestFromGeminiUsage(t *testing.T) {
	_, u, err := FromGemini([]byte(`{"candidates":[{"content":{"parts":[{"text":"a"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":4}}`), "m", NewToolIDs())
	require.NoError(t, err)
	require.Equal(t, &ir.Usage{PromptTokens: 7, CompletionTokens: 4}, u)
}

func TestSafetyBlockIsContentFilter(t *testing.T) {
	for _, body := range []string{
		`{"promptFeedback":{"blockReason":"SAFETY"},"usageMetadata":{"promptTokenCount":3}}`,
		`{"candidates":[{"finishReason":"SAFETY","safetyRatings":[]}]}`,
		`{"candidates":[{"content":{"parts":[]},"finishReason":"PROHIBITED_CONTENT"}]}`,
		`{"candidates":[{"finishReason":"RECITATION"}]}`,
	} {
		_, _, err := FromGemini([]byte(body), "m", NewToolIDs())
		var ue *chat.UpstreamError
		require.ErrorAs(t, err, &ue, body)
		require.Equal(t, chat.ClassContentFilter, ue.Class, body)
	}
	// Partial output cut by safety is returned with finish_reason content_filter.
	out, _, err := FromGemini([]byte(`{"candidates":[{"content":{"parts":[{"text":"so"}]},"finishReason":"SAFETY"}]}`), "m", NewToolIDs())
	require.NoError(t, err)
	require.Contains(t, string(out), `"finish_reason":"content_filter"`)
}

func TestGeminiToolCallIDRoundTrip(t *testing.T) {
	resp := `{"candidates":[{"content":{"role":"model","parts":[
		{"functionCall":{"name":"get_weather","args":{"city":"Tokyo"}},"thoughtSignature":"c2lnLTE="},
		{"functionCall":{"name":"get_time","args":{}}}]},"finishReason":"STOP"}]}`
	ids := NewToolIDs()
	out, _, err := FromGemini([]byte(resp), "gemini/flash", ids)
	require.NoError(t, err)
	var r struct {
		Choices []struct {
			Message json.RawMessage `json:"message"`
		} `json:"choices"`
	}
	require.NoError(t, json.Unmarshal(out, &r))
	var msg struct {
		ToolCalls []struct {
			ID       string                `json:"id"`
			Function struct{ Name string } `json:"function"`
		} `json:"tool_calls"`
	}
	require.NoError(t, json.Unmarshal(r.Choices[0].Message, &msg))
	require.Len(t, msg.ToolCalls, 2)
	idW, idT := msg.ToolCalls[0].ID, msg.ToolCalls[1].ID
	require.Len(t, idW, 24)
	require.Len(t, idT, 24)
	require.NotEqual(t, idW, idT)
	name, ok := ids.Name(idT)
	require.True(t, ok)
	require.Equal(t, "get_time", name)

	// The same response gets the same IDs (stateless relay).
	again, _, err := FromGemini([]byte(resp), "gemini/flash", NewToolIDs())
	require.NoError(t, err)
	require.Equal(t, string(out), string(again))

	// Next turn: tool results answered out of order map to the right names.
	next := map[string]any{
		"model": "gemini/flash",
		"messages": []any{
			map[string]any{"role": "user", "content": "go"},
			r.Choices[0].Message,
			map[string]any{"role": "tool", "tool_call_id": idT, "content": "12:00"},
			map[string]any{"role": "tool", "tool_call_id": idW, "content": "sunny"},
		},
	}
	b, err := json.Marshal(next)
	require.NoError(t, err)
	var req ir.ChatRequest
	require.NoError(t, json.Unmarshal(b, &req))
	body, err := ToGemini(req)
	require.NoError(t, err)
	require.JSONEq(t, `{"contents":[
		{"role":"user","parts":[{"text":"go"}]},
		{"role":"model","parts":[{"functionCall":{"name":"get_weather","args":{"city":"Tokyo"}},"thoughtSignature":"c2lnLTE="},{"functionCall":{"name":"get_time","args":{}}}]},
		{"role":"user","parts":[
			{"functionResponse":{"name":"get_time","response":{"content":"12:00"}}},
			{"functionResponse":{"name":"get_weather","response":{"content":"sunny"}}}]}]}`, string(body))
}

func TestToGeminiUnknownToolCallID(t *testing.T) {
	var req ir.ChatRequest
	require.NoError(t, json.Unmarshal([]byte(`{"model":"m","messages":[{"role":"tool","tool_call_id":"call_x","content":"a"}]}`), &req))
	_, err := ToGemini(req)
	require.Error(t, err)
}

func firstToolCallID(t *testing.T, out []byte) string {
	var r struct {
		Choices []struct {
			Message struct {
				ToolCalls []struct{ ID string } `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	require.NoError(t, json.Unmarshal(out, &r))
	require.NotEmpty(t, r.Choices[0].Message.ToolCalls)
	return r.Choices[0].Message.ToolCalls[0].ID
}

func TestToolIDsDifferAcrossResponses(t *testing.T) {
	body := func(rid string) []byte {
		return []byte(`{"responseId":"` + rid + `","candidates":[{"content":{"parts":[{"functionCall":{"name":"f","args":{"a":1}}}]},"finishReason":"STOP"}]}`)
	}
	o1, _, err := FromGemini(body("r1"), "m", NewToolIDs())
	require.NoError(t, err)
	o2, _, err := FromGemini(body("r2"), "m", NewToolIDs())
	require.NoError(t, err)
	require.NotEqual(t, firstToolCallID(t, o1), firstToolCallID(t, o2))

	// Without responseId the candidate content seeds the hash.
	n1, _, err := FromGemini([]byte(`{"candidates":[{"content":{"parts":[{"text":"x"},{"functionCall":{"name":"f","args":{}}}]}}]}`), "m", NewToolIDs())
	require.NoError(t, err)
	n2, _, err := FromGemini([]byte(`{"candidates":[{"content":{"parts":[{"text":"y"},{"functionCall":{"name":"f","args":{}}}]}}]}`), "m", NewToolIDs())
	require.NoError(t, err)
	require.NotEqual(t, firstToolCallID(t, n1), firstToolCallID(t, n2))
	require.Len(t, firstToolCallID(t, n1), 24)
}

func TestStreamIDsMatchNonStream(t *testing.T) {
	out, _, err := FromGemini([]byte(`{"responseId":"resp_1","candidates":[{"content":{"parts":[
		{"functionCall":{"name":"get_weather","args":{"city":"Tokyo"}}},
		{"functionCall":{"name":"get_weather","args":{"city":"Osaka","unit":"c"}}}]},"finishReason":"STOP"}]}`), "m", NewToolIDs())
	require.NoError(t, err)
	require.Contains(t, string(out), `"id":"`+streamIDA+`"`)
	require.Contains(t, string(out), `"id":"`+streamIDB+`"`)
}
