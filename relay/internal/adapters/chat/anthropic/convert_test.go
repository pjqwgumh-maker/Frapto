// SPDX-License-Identifier: Apache-2.0
package anthropic

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/ir"
)

func fixedNow(t *testing.T) {
	old := now
	now = func() time.Time { return time.Unix(1700000000, 0) }
	t.Cleanup(func() { now = old })
}

func TestToAnthropicGolden(t *testing.T) {
	for _, name := range []string{"to_text", "to_system", "to_tools", "to_image", "to_tool_choice", "to_params", "to_empty"} {
		b, err := os.ReadFile(filepath.Join("testdata", name+".json"))
		require.NoError(t, err)
		var cases []struct{ In, Out json.RawMessage }
		require.NoError(t, json.Unmarshal(b, &cases), name)
		require.NotEmpty(t, cases)
		for i, c := range cases {
			var req ir.ChatRequest
			require.NoError(t, json.Unmarshal(c.In, &req), name)
			got, err := ToAnthropic(req, "claude-x")
			require.NoError(t, err, "%s case %d", name, i)
			require.JSONEq(t, string(c.Out), string(got), "%s case %d", name, i)
		}
	}
}

func TestFromAnthropicGolden(t *testing.T) {
	fixedNow(t)
	for _, name := range []string{"from_text", "from_tools", "from_thinking"} {
		b, err := os.ReadFile(filepath.Join("testdata", name+".json"))
		require.NoError(t, err)
		var c struct{ In, Out json.RawMessage }
		require.NoError(t, json.Unmarshal(b, &c), name)
		got, usage, err := FromAnthropic(c.In, "anthropic/claude")
		require.NoError(t, err, name)
		require.JSONEq(t, string(c.Out), string(got), name)
		var want struct {
			Usage struct {
				P int `json:"prompt_tokens"`
				C int `json:"completion_tokens"`
			} `json:"usage"`
		}
		require.NoError(t, json.Unmarshal(c.Out, &want))
		require.Equal(t, &ir.Usage{PromptTokens: want.Usage.P, CompletionTokens: want.Usage.C}, usage, name)
	}
}

func TestToAnthropicRejectsInvalidArguments(t *testing.T) {
	var req ir.ChatRequest
	require.NoError(t, json.Unmarshal([]byte(`{"model":"m","messages":[{"role":"assistant","tool_calls":[{"id":"a","type":"function","function":{"name":"f","arguments":"{bad"}}]}]}`), &req))
	_, err := ToAnthropic(req, "claude-x")
	require.Error(t, err)
}

func TestToolRoundTrip(t *testing.T) {
	calls := []struct{ id, name, args string }{
		{"call_abc", "get_weather", `{"city":"Tokyo","days":3}`},
		{"call_def", "search", `{"q":"go \"generics\"","filters":{"lang":["en","ja"]}}`},
	}
	var tcs []map[string]any
	for _, c := range calls {
		tcs = append(tcs, map[string]any{"id": c.id, "type": "function", "function": map[string]any{"name": c.name, "arguments": c.args}})
	}
	in, err := json.Marshal(map[string]any{
		"model":    "anthropic/claude",
		"messages": []any{map[string]any{"role": "user", "content": "go"}, map[string]any{"role": "assistant", "tool_calls": tcs}},
	})
	require.NoError(t, err)
	var req ir.ChatRequest
	require.NoError(t, json.Unmarshal(in, &req))
	body, err := ToAnthropic(req, "claude-x")
	require.NoError(t, err)

	// The upstream echoes the assistant's tool_use blocks as its response.
	var sent struct {
		Messages []struct {
			Role    string            `json:"role"`
			Content []json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	require.NoError(t, json.Unmarshal(body, &sent))
	require.Len(t, sent.Messages, 2)
	resp, err := json.Marshal(map[string]any{"id": "msg", "type": "message", "role": "assistant", "content": sent.Messages[1].Content, "stop_reason": "tool_use", "usage": map[string]int{}})
	require.NoError(t, err)

	out, _, err := FromAnthropic(resp, "anthropic/claude")
	require.NoError(t, err)
	var got struct {
		Choices []struct {
			Message struct {
				ToolCalls []struct {
					ID       string                           `json:"id"`
					Function struct{ Name, Arguments string } `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	require.NoError(t, json.Unmarshal(out, &got))
	require.Len(t, got.Choices[0].Message.ToolCalls, len(calls))
	for i, c := range calls {
		tc := got.Choices[0].Message.ToolCalls[i]
		require.Equal(t, c.id, tc.ID)
		require.Equal(t, c.name, tc.Function.Name)
		require.Equal(t, c.args, tc.Function.Arguments)
	}
}

func TestDisableParallelToolUse(t *testing.T) {
	out, err := disableParallelToolUse(nil)
	require.NoError(t, err)
	require.JSONEq(t, `{"type":"auto","disable_parallel_tool_use":true}`, string(out))
	out, err = disableParallelToolUse(json.RawMessage(`{"type":"tool","name":"f"}`))
	require.NoError(t, err)
	require.JSONEq(t, `{"type":"tool","name":"f","disable_parallel_tool_use":true}`, string(out))
	for _, bad := range []string{`"auto"`, `null`, `{bad`} {
		_, err = disableParallelToolUse(json.RawMessage(bad))
		require.Error(t, err, bad)
	}
}
