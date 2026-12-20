// SPDX-License-Identifier: Apache-2.0

//go:build e2e

// Package e2e builds the real binary and talks to it with the official
// OpenAI and Anthropic Go SDKs, the acceptance bar for "compatible".
package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/anthropics/anthropic-sdk-go"
	aoption "github.com/anthropics/anthropic-sdk-go/option"
	"github.com/openai/openai-go"
	"github.com/openai/openai-go/option"
	"github.com/stretchr/testify/require"
)

const config = `version = 1

[server]
listen = "127.0.0.1:0"

[[providers]]
id = "a"
type = "fake"
[providers.fake]
script = ["429"]

[[providers]]
id = "b"
type = "fake"
[providers.fake]
script = ["ok"]

[[routes]]
name = "fast"
targets = [{ model = "a/m" }, { model = "b/m" }]

[defaults]
chat = "fast"
`

type discovery struct {
	BaseURL string `json:"base_url"`
	Token   string `json:"token"`
}

// relay is a running frapto-relay binary.
type relay struct {
	cmd    *exec.Cmd
	exited chan struct{}
	info   discovery
	json   string      // path of relay.json
	bin    string      // path of the built binary
	home   string      // FRAPTO_HOME of the running relay
	out    *syncBuffer // everything the relay wrote to stdout and stderr
}

// syncBuffer is a bytes.Buffer that the exec package's copying goroutines and
// the test can use at the same time.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// startRelay builds the binary and serves cfg under a fresh FRAPTO_HOME.
func startRelay(t *testing.T, cfg string, env ...string) *relay {
	t.Helper()
	tmp := t.TempDir()
	bin := filepath.Join(tmp, "frapto-relay")
	build := exec.Command("go", "build", "-o", bin, "../../cmd/frapto-relay")
	out, err := build.CombinedOutput()
	require.NoError(t, err, string(out))

	home := filepath.Join(tmp, "home")
	require.NoError(t, os.MkdirAll(filepath.Join(home, "config"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(home, "config", "config.toml"), []byte(cfg), 0o600))

	r := &relay{cmd: exec.Command(bin, "serve"), exited: make(chan struct{}), json: filepath.Join(home, "run", "relay.json"), bin: bin, home: home, out: &syncBuffer{}}
	r.cmd.Stdout, r.cmd.Stderr = r.out, r.out
	r.cmd.Env = append(append(os.Environ(), "FRAPTO_HOME="+home), env...)
	require.NoError(t, r.cmd.Start())
	go func() { _ = r.cmd.Wait(); close(r.exited) }()
	t.Cleanup(func() {
		select {
		case <-r.exited:
		default:
			_ = r.cmd.Process.Kill()
			<-r.exited
		}
	})
	require.Eventually(t, func() bool {
		b, err := os.ReadFile(r.json)
		return err == nil && json.Unmarshal(b, &r.info) == nil && r.info.BaseURL != "" && r.info.Token != ""
	}, 5*time.Second, 50*time.Millisecond, "relay.json did not appear")
	return r
}

func TestOfficialSDKStreamingWithFallback(t *testing.T) {
	r := startRelay(t, config)
	info := r.info

	client := openai.NewClient(
		option.WithBaseURL(strings.TrimRight(info.BaseURL, "/")+"/v1"),
		option.WithAPIKey(info.Token),
	)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	var raw *http.Response
	stream := client.Chat.Completions.NewStreaming(ctx, openai.ChatCompletionNewParams{
		Model:    "fast",
		Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage("hello")},
	}, option.WithResponseInto(&raw))
	var got strings.Builder
	for stream.Next() {
		for _, c := range stream.Current().Choices {
			got.WriteString(c.Delta.Content)
		}
	}
	require.NoError(t, stream.Err())
	require.NoError(t, stream.Close())
	require.Equal(t, "fake response from m", got.String())
	require.NotNil(t, raw)
	require.Equal(t, "b/m", raw.Header.Get("X-Frapto-Target"))

	require.NoError(t, r.cmd.Process.Signal(syscall.SIGTERM))
	select {
	case <-r.exited:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not exit within 3s of SIGTERM")
	}
	_, err := os.Stat(r.json)
	require.True(t, os.IsNotExist(err), "relay.json should be removed on shutdown")
}

func TestE2EAnthropicMessages(t *testing.T) {
	r := startRelay(t, config)
	client := anthropic.NewClient(
		aoption.WithBaseURL(strings.TrimRight(r.info.BaseURL, "/")),
		aoption.WithAPIKey(r.info.Token),
	)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	stream := client.Messages.NewStreaming(ctx, anthropic.MessageNewParams{
		Model:     "fast",
		MaxTokens: 256,
		Messages:  []anthropic.MessageParam{anthropic.NewUserMessage(anthropic.NewTextBlock("hello"))},
	})
	var msg anthropic.Message
	for stream.Next() {
		require.NoError(t, msg.Accumulate(stream.Current()))
	}
	require.NoError(t, stream.Err())
	require.NoError(t, stream.Close())
	var got strings.Builder
	for _, b := range msg.Content {
		got.WriteString(b.Text)
	}
	require.Equal(t, "fake response from m", got.String())
	require.Equal(t, anthropic.StopReasonEndTurn, msg.StopReason)
}

const keyedConfig = `version = 1

[server]
listen = "127.0.0.1:0"

[[providers]]
id = "a"
type = "fake"
keys = ["env:FRAPTO_E2E_KEY"]
[providers.fake]
script = ["ok"]

[[routes]]
name = "fast"
targets = [{ model = "a/m" }]

[defaults]
chat = "fast"
`

const e2eSecret = "sk-e2e-very-secret-value-1234"

func TestE2EAdminDeepHealth(t *testing.T) {
	r := startRelay(t, keyedConfig, "FRAPTO_E2E_KEY="+e2eSecret)
	base := strings.TrimRight(r.info.BaseURL, "/")

	// Make one call so the key has a recorded state.
	req, err := http.NewRequest(http.MethodPost, base+"/v1/chat/completions",
		strings.NewReader(`{"model":"fast","messages":[{"role":"user","content":"hi"}]}`))
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+r.info.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	require.Equal(t, http.StatusOK, resp.StatusCode)

	req, err = http.NewRequest(http.MethodGet, base+"/admin/v1/health?deep=true", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+r.info.Token)
	resp, err = http.DefaultClient.Do(req)
	require.NoError(t, err)
	body, err := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(body))
	require.Contains(t, string(body), "FRAPTO_E2E_KEY", "deep health should name the key")
	require.NotContains(t, string(body), e2eSecret)
	require.NotContains(t, string(body), e2eSecret[:12])
}
