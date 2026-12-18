// SPDX-License-Identifier: Apache-2.0

//go:build e2e

// Package e2e builds the real binary and talks to it with the official
// OpenAI Go SDK, which is the acceptance bar for "OpenAI compatible".
package e2e

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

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

func TestOfficialSDKStreamingWithFallback(t *testing.T) {
	tmp := t.TempDir()
	bin := filepath.Join(tmp, "frapto-relay")
	build := exec.Command("go", "build", "-o", bin, "../../cmd/frapto-relay")
	out, err := build.CombinedOutput()
	require.NoError(t, err, string(out))

	home := filepath.Join(tmp, "home")
	require.NoError(t, os.MkdirAll(filepath.Join(home, "config"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(home, "config", "config.toml"), []byte(config), 0o600))

	cmd := exec.Command(bin, "serve")
	cmd.Env = append(os.Environ(), "FRAPTO_HOME="+home)
	require.NoError(t, cmd.Start())
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() {
		select {
		case <-exited:
		default:
			_ = cmd.Process.Kill()
			<-exited
		}
	})

	relayJSON := filepath.Join(home, "run", "relay.json")
	var info discovery
	require.Eventually(t, func() bool {
		b, err := os.ReadFile(relayJSON)
		return err == nil && json.Unmarshal(b, &info) == nil && info.BaseURL != "" && info.Token != ""
	}, 5*time.Second, 50*time.Millisecond, "relay.json did not appear")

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

	require.NoError(t, cmd.Process.Signal(syscall.SIGTERM))
	select {
	case <-exited:
	case <-time.After(3 * time.Second):
		t.Fatal("relay did not exit within 3s of SIGTERM")
	}
	_, err = os.Stat(relayJSON)
	require.True(t, os.IsNotExist(err), "relay.json should be removed on shutdown")
}
