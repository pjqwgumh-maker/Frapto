// SPDX-License-Identifier: Apache-2.0
package cli

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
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
func TestServeTokenReloadClosesEventSockets(t *testing.T) {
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
func TestServeShutdownClosesEventSockets(t *testing.T) {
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
