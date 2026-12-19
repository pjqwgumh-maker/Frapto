// SPDX-License-Identifier: Apache-2.0
package cli

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/require"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
)

func dialEvents(t *testing.T, info discovery.Info, token string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, info.BaseURL+"/admin/v1/events", &websocket.DialOptions{
		Subprotocols: []string{"frapto.v1", "frapto.token." + token},
	})
	if c != nil {
		t.Cleanup(func() { _ = c.CloseNow() })
	}
	return c, resp, err
}

func readEvent(t *testing.T, c *websocket.Conn) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, b, err := c.Read(ctx)
	require.NoError(t, err)
	var m map[string]any
	require.NoError(t, json.Unmarshal(b, &m), string(b))
	return m
}

func TestServeEventsStreamsRequestsAndReloads(t *testing.T) {
	d := home(t)
	info, _, _ := startServe(t, d)
	c, _, err := dialEvents(t, info, info.Token)
	require.NoError(t, err)
	require.Equal(t, "hello", readEvent(t, c)["type"])

	code, out := apiDo(t, info, "POST", "/v1/chat/completions", `{"model":"route:fast","messages":[{"role":"user","content":"hi"}]}`)
	require.Equal(t, 200, code, "%v", out)
	ev := readEvent(t, c)
	require.Equal(t, "request.completed", ev["type"])
	require.Equal(t, "fast", ev["data"].(map[string]any)["route"])

	// An edit of the file is announced once.
	cur, err := os.ReadFile(d.ConfigFile())
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(d.ConfigFile(), append(cur, []byte("\n# edited\n")...), 0o600))
	ev = readEvent(t, c)
	require.Equal(t, "config.reloaded", ev["type"])
	require.Equal(t, "file", ev["data"].(map[string]any)["source"])
	require.Equal(t, true, ev["data"].(map[string]any)["ok"])
}

func TestServeDeepHealthCountsEventSubscribers(t *testing.T) {
	d := home(t)
	info, _, _ := startServe(t, d)
	subs := func() float64 {
		code, out := apiDo(t, info, "GET", "/admin/v1/health?deep=true", "")
		require.Equal(t, 200, code, "%v", out)
		return out["events"].(map[string]any)["subscribers"].(float64)
	}
	require.Zero(t, subs())
	c, _, err := dialEvents(t, info, info.Token)
	require.NoError(t, err)
	readEvent(t, c)
	require.Equal(t, float64(1), subs())
	require.NoError(t, c.Close(websocket.StatusNormalClosure, ""))
	require.Eventually(t, func() bool { return subs() == 0 }, 3*time.Second, 20*time.Millisecond)
}

// A token reload (SIGHUP after `token rotate`) closes every event socket with
// 1008 "token rotated"; the old token no longer connects, the new one does.
func TestServeClosesSocketsOnTokenReload(t *testing.T) {
	d := home(t)
	info, reload := startWithReload(t, d)
	c, _, err := dialEvents(t, info, info.Token)
	require.NoError(t, err)
	readEvent(t, c)

	next := info
	next.Token = "frl_" + "rotatedrotatedrotatedrotated0123456789ab"
	require.NoError(t, discovery.Write(d.DiscoveryFile(), next))
	reload <- struct{}{}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, err = c.Read(ctx)
	require.Error(t, err)
	require.Equal(t, websocket.StatusPolicyViolation, websocket.CloseStatus(err))
	var ce websocket.CloseError
	require.ErrorAs(t, err, &ce)
	require.Equal(t, "token rotated", ce.Reason)

	_, resp, err := dialEvents(t, info, info.Token)
	require.Error(t, err)
	require.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	c2, _, err := dialEvents(t, next, next.Token)
	require.NoError(t, err)
	require.Equal(t, "hello", readEvent(t, c2)["type"])
}

// Shutdown closes the event sockets itself: hijacked connections are not
// waited for by http.Server.Shutdown.
func TestServeShutdownClosesSocketsPromptly(t *testing.T) {
	d := home(t)
	info, cancel, done := startServe(t, d)
	c, _, err := dialEvents(t, info, info.Token)
	require.NoError(t, err)
	readEvent(t, c)
	start := time.Now()
	cancel()
	ctx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelRead()
	_, _, err = c.Read(ctx)
	require.Equal(t, websocket.StatusGoingAway, websocket.CloseStatus(err))
	select {
	case err := <-done:
		require.NoError(t, err)
		done <- err
	case <-time.After(10 * time.Second):
		t.Fatal("serve did not stop")
	}
	require.Less(t, time.Since(start), 5*time.Second)
}

func TestServeWiresRequestCompleted(t *testing.T) {
	d := home(t)
	info, _, _ := startServe(t, d)
	c, _, err := dialEvents(t, info, info.Token)
	require.NoError(t, err)
	require.Equal(t, "hello", readEvent(t, c)["type"])
	code, out := apiDo(t, info, "POST", "/v1/chat/completions", `{"model":"route:fast","messages":[{"role":"user","content":"hi"}]}`)
	require.Equal(t, 200, code, "%v", out)
	ev := readEvent(t, c)
	require.Equal(t, "request.completed", ev["type"])
}

// A video job's progress reaches the socket as job.updated, ending in its final
// state, without anything of the upstream.
func TestServeWiresJobUpdatedEvents(t *testing.T) {
	fastPolling(t)
	t.Setenv("FRAPTO_TEST_VIDEO_KEY", "k")
	d := home(t)
	cfg := strings.Replace(videoConfig, `poll_script = ["running:0.5"]`, `poll_script = ["running:0.5", "succeeded"]`, 1)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(cfg), 0o600))
	info, _, _ := startServe(t, d)
	c, _, err := dialEvents(t, info, info.Token)
	require.NoError(t, err)
	require.Equal(t, "hello", readEvent(t, c)["type"])

	code, out := apiDo(t, info, "POST", "/frapto/v1/videos", `{"prompt":"p"}`)
	require.Equal(t, 202, code, "%v", out)
	id := out["job_id"].(string)

	var states []string
	var last map[string]any
	for len(states) == 0 || last["state"] != "succeeded" {
		ev := readEvent(t, c)
		if ev["type"] != "job.updated" {
			continue
		}
		last = ev["data"].(map[string]any)
		require.Equal(t, id, last["id"])
		states = append(states, last["state"].(string))
		for _, banned := range []string{"upstream", "upstream_id", "download_url"} {
			require.NotContains(t, last, banned)
		}
	}
	require.Contains(t, []string{"queued", "running", "succeeded"}, states[0])
	require.Equal(t, "succeeded", states[len(states)-1])
	require.Equal(t, 1.0, last["progress"])
	require.NotNil(t, last["result"])
}

// Disabling a key over the API announces key.state_changed right away; the
// event names the key without its reference.
func TestServeWiresKeyStateChanged(t *testing.T) {
	t.Setenv("FRAPTO_SECRETS_BACKEND", "file")
	t.Setenv("FRAPTO_TEST_VIDEO_KEY", "k")
	d := home(t)
	require.NoError(t, os.WriteFile(d.ConfigFile(), []byte(videoConfig), 0o600))
	info, _, _ := startServe(t, d)
	c, _, err := dialEvents(t, info, info.Token)
	require.NoError(t, err)
	require.Equal(t, "hello", readEvent(t, c)["type"])

	code, out := apiDo(t, info, "GET", "/admin/v1/keys", "")
	require.Equal(t, 200, code, "%v", out)
	var id string
	for _, k := range out["keys"].([]any) {
		if k.(map[string]any)["name"] == "FRAPTO_TEST_VIDEO_KEY" {
			id = k.(map[string]any)["id"].(string)
		}
	}
	require.NotEmpty(t, id, "%v", out)
	code, out = apiDo(t, info, "POST", "/admin/v1/keys/"+id+":disable", "")
	require.Equal(t, 200, code, "%v", out)

	ev := readEvent(t, c)
	require.Equal(t, "key.state_changed", ev["type"])
	data := ev["data"].(map[string]any)
	require.Equal(t, id, data["key_id"])
	require.Equal(t, "v1", data["provider_id"])
	require.Equal(t, "ok", data["from"])
	require.Equal(t, "disabled", data["to"])
	raw, _ := json.Marshal(data)
	require.NotContains(t, string(raw), "env:")
}
