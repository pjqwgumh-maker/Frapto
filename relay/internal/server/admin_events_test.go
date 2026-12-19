// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/require"
	"go.uber.org/goleak"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const (
	evKeyValue     = "sk-live-0123456789abcdefghijklmnop"
	evPrompt       = "tell me the secret launch codes"
	evUpstreamHost = "upstream.secret.example"
)

const evTOML = `version = 1

[[providers]]
id = "a"
type = "fake"
keys = ["env:KA1"]

[[routes]]
name = "fast"
targets = [{ model = "a/m" }]

[defaults]
chat = "fast"
`

type evEnv struct {
	*cfgEnv
	hub *events.Hub
	db  *store.Store
	rec *store.Recorder
}

// newEvEnv serves the admin API with an event hub, a recorder feeding it and
// a real config file. Key resolution yields evKeyValue so that the secrets
// tests can look for it.
func newEvEnv(t *testing.T, hubOpts events.Options, opts ...func(*Options)) *evEnv {
	t.Helper()
	db, err := store.Open(filepath.Join(t.TempDir(), "relay.db"))
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	rec := store.NewRecorder(db, slog.New(slog.DiscardHandler))
	t.Cleanup(func() { _ = rec.Close() })
	hub := events.NewHub(hubOpts)
	t.Cleanup(hub.Close)
	bridge := NewEventBridge(hub, nil, slog.New(slog.DiscardHandler))
	rec.SetObserver(bridge.RequestRecorded)
	all := append([]func(*Options){withScopes, func(o *Options) {
		c := o.Store.Current()
		res := &secrets.Resolver{Env: func(string) string { return evKeyValue }}
		tr := health.NewTracker(c.Policy, nil)
		o.Router = router.New(o.Store, builtin.NewRegistry(c.Policy), res, tr, o.Log, nil)
		o.Recorder, o.DB, o.Tracker, o.Breaker = rec, db, tr, health.NewBreaker(c.Policy, nil)
		o.Events, o.Subscribers = hub, hub.Subscribers
	}}, opts...)
	e := newCfgEnv(t, evTOML, all...)
	e.mgr.OnReload(bridge.ConfigReloaded)
	return &evEnv{cfgEnv: e, hub: hub, db: db, rec: rec}
}

func (e *evEnv) wsURL(query string) string {
	return "ws" + strings.TrimPrefix(e.srv.URL, "http") + "/admin/v1/events" + query
}

func subproto(token string) *websocket.DialOptions {
	return &websocket.DialOptions{Subprotocols: []string{"frapto.v1", "frapto.token." + token}}
}

func (e *evEnv) dial(t *testing.T, query string, o *websocket.DialOptions) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, e.wsURL(query), o)
	if c != nil {
		t.Cleanup(func() { _ = c.CloseNow() })
	}
	return c, resp, err
}

func (e *evEnv) mustDial(t *testing.T, query string) *websocket.Conn {
	t.Helper()
	c, _, err := e.dial(t, query, subproto(testToken))
	require.NoError(t, err)
	return c
}

type frame struct {
	Seq  uint64          `json:"seq"`
	Type string          `json:"type"`
	TS   time.Time       `json:"ts"`
	Data json.RawMessage `json:"data"`
}

func readFrame(t *testing.T, c *websocket.Conn) (frame, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	typ, b, err := c.Read(ctx)
	require.NoError(t, err)
	require.Equal(t, websocket.MessageText, typ)
	var f frame
	require.NoError(t, json.Unmarshal(b, &f), string(b))
	return f, string(b)
}

// helloed reads the hello frame.
func helloed(t *testing.T, c *websocket.Conn) frame {
	t.Helper()
	f, _ := readFrame(t, c)
	require.Equal(t, "hello", f.Type)
	return f
}

func noFrame(t *testing.T, c *websocket.Conn, wait time.Duration) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	_, b, err := c.Read(ctx)
	require.Error(t, err, "unexpected frame %s", b)
}

func errStatus(resp *http.Response) int {
	if resp == nil {
		return 0
	}
	return resp.StatusCode
}

func (e *evEnv) chat(t *testing.T, prompt string) *http.Response {
	t.Helper()
	body := fmt.Sprintf(`{"model":"route:fast","messages":[{"role":"user","content":%q}]}`, prompt)
	resp, _ := e.call(t, http.MethodPost, "/v1/chat/completions", body, jsonCT)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	return resp
}

// pump reads a connection in the background so that a test can check for
// silence without cancelling a Read (which closes the connection).
type pump struct {
	ch   chan string
	errc chan error
}

func pumpOf(c *websocket.Conn) *pump {
	p := &pump{ch: make(chan string, 64), errc: make(chan error, 1)}
	go func() {
		for {
			_, b, err := c.Read(context.Background())
			if err != nil {
				p.errc <- err
				return
			}
			p.ch <- string(b)
		}
	}()
	return p
}

func (p *pump) next(t *testing.T) (frame, string) {
	t.Helper()
	select {
	case raw := <-p.ch:
		var f frame
		require.NoError(t, json.Unmarshal([]byte(raw), &f), raw)
		return f, raw
	case err := <-p.errc:
		t.Fatalf("connection ended: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("no frame")
	}
	return frame{}, ""
}

func (p *pump) silent(t *testing.T, wait time.Duration) {
	t.Helper()
	select {
	case raw := <-p.ch:
		t.Fatalf("unexpected frame %s", raw)
	case err := <-p.errc:
		t.Fatalf("connection ended: %v", err)
	case <-time.After(wait):
	}
}

// ---- authentication --------------------------------------------------------

func TestEventsRejectsMissingToken(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	_, resp, err := e.dial(t, "", nil)
	require.Error(t, err)
	require.Equal(t, http.StatusUnauthorized, errStatus(resp))
	_, resp, err = e.dial(t, "", &websocket.DialOptions{Subprotocols: []string{"frapto.v1"}})
	require.Error(t, err)
	require.Equal(t, http.StatusUnauthorized, errStatus(resp))
	_, resp, err = e.dial(t, "", subproto("frl_wrong"))
	require.Error(t, err)
	require.Equal(t, http.StatusUnauthorized, errStatus(resp))
	require.Zero(t, e.hub.Subscribers())
}

func TestEventsRejectsQueryToken(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	for _, q := range []string{"?token=" + testToken, "?access_token=" + testToken, "?authorization=Bearer%20" + testToken} {
		_, resp, err := e.dial(t, q, nil)
		require.Error(t, err, q)
		require.Equal(t, http.StatusUnauthorized, errStatus(resp), q)
	}
	// A valid header still works when the query carries junk.
	c, _, err := e.dial(t, "?token=nope", subproto(testToken))
	require.NoError(t, err)
	helloed(t, c)
	require.NotContains(t, e.logs.String(), testToken)
}

func TestEventsAcceptsSubprotocolToken(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	c, resp, err := e.dial(t, "", subproto(testToken))
	require.NoError(t, err)
	require.Equal(t, http.StatusSwitchingProtocols, resp.StatusCode)
	require.Equal(t, "frapto.v1", c.Subprotocol())
	helloed(t, c)
	// The order of the offered subprotocols does not matter.
	c2, _, err := e.dial(t, "", &websocket.DialOptions{Subprotocols: []string{"frapto.token." + testToken, "frapto.v1"}})
	require.NoError(t, err)
	require.Equal(t, "frapto.v1", c2.Subprotocol())
	helloed(t, c2)
}

func TestEventsAcceptsAuthorizationHeader(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	h := http.Header{"Authorization": {"Bearer " + testToken}}
	c, _, err := e.dial(t, "", &websocket.DialOptions{HTTPHeader: h})
	require.NoError(t, err)
	helloed(t, c)
	c2, _, err := e.dial(t, "", &websocket.DialOptions{HTTPHeader: h, Subprotocols: []string{"frapto.v1"}})
	require.NoError(t, err)
	require.Equal(t, "frapto.v1", c2.Subprotocol())
	helloed(t, c2)
}

func TestEventsSubprotocolDoesNotEchoToken(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	c, resp, err := e.dial(t, "", subproto(testToken))
	require.NoError(t, err)
	require.Equal(t, []string{"frapto.v1"}, resp.Header.Values("Sec-WebSocket-Protocol"))
	require.NotContains(t, fmt.Sprint(resp.Header), testToken)
	_, raw := readFrame(t, c)
	require.NotContains(t, raw, testToken)
	// A rejected handshake does not echo it either.
	_, resp, err = e.dial(t, "", subproto("frl_wrongwrongwrong"))
	require.Error(t, err)
	require.NotContains(t, fmt.Sprint(resp.Header), "frl_wrongwrongwrong")
	b, _ := io.ReadAll(resp.Body)
	require.NotContains(t, string(b), "frl_wrongwrongwrong")
	require.NotContains(t, e.logs.String(), testToken)
	require.NotContains(t, e.logs.String(), "frl_wrongwrongwrong")
}

func TestEventsRequireAdminScope(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	// The route is in the walk of every /admin/v1 route, so
	// TestAdminRoutesRequireAdminScope covers it too.
	require.Contains(t, adminRoutesOf(t, e.handler), walked{http.MethodGet, "/admin/v1/events"})
	_, resp, err := e.dial(t, "", subproto(chatOnlyToken))
	require.Error(t, err)
	require.Equal(t, http.StatusForbidden, errStatus(resp))
	b, _ := io.ReadAll(resp.Body)
	require.Contains(t, string(b), "insufficient_scope")
	_, resp, err = e.dial(t, "", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + chatOnlyToken}}})
	require.Error(t, err)
	require.Equal(t, http.StatusForbidden, errStatus(resp))
	require.Zero(t, e.hub.Subscribers())
}

func TestEventsNotAvailableWithoutHub(t *testing.T) {
	e := newEvEnv(t, events.Options{}, func(o *Options) { o.Events = nil })
	_, resp, err := e.dial(t, "", subproto(testToken))
	require.Error(t, err)
	require.Equal(t, http.StatusServiceUnavailable, errStatus(resp))
}

// ---- origin ----------------------------------------------------------------

func TestEventsRejectsForeignOrigin(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	for _, origin := range []string{"https://evil.example", "http://localhost:1420", "null"} {
		o := subproto(testToken)
		o.HTTPHeader = http.Header{"Origin": {origin}}
		_, resp, err := e.dial(t, "", o)
		require.Error(t, err, origin)
		require.Equal(t, http.StatusForbidden, errStatus(resp), origin)
		b, _ := io.ReadAll(resp.Body)
		require.Contains(t, string(b), "forbidden_origin")
	}
	require.Zero(t, e.hub.Subscribers())
}

func TestEventsAllowsTauriOrigin(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	for _, origin := range []string{"tauri://localhost", "http://tauri.localhost"} {
		o := subproto(testToken)
		o.HTTPHeader = http.Header{"Origin": {origin}}
		c, _, err := e.dial(t, "", o)
		require.NoError(t, err, origin)
		helloed(t, c)
	}
}

func TestEventsAllowsConfiguredOrigin(t *testing.T) {
	doc := evTOML + "\n[server]\nallowed_origins = [\"http://localhost:1420\"]\n"
	e := newEvEnv(t, events.Options{})
	resp, raw := e.putTOML(t, doc)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	o := subproto(testToken)
	o.HTTPHeader = http.Header{"Origin": {"http://localhost:1420"}}
	c, _, err := e.dial(t, "", o)
	require.NoError(t, err)
	helloed(t, c)
}

func TestEventsRejectsBadHost(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	o := subproto(testToken)
	o.HTTPHeader = http.Header{}
	// A Host the relay does not serve is refused before the upgrade.
	req, err := http.NewRequest(http.MethodGet, e.srv.URL+"/admin/v1/events", nil)
	require.NoError(t, err)
	req.Host = "evil.example:80"
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Version", "13")
	req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	req.Header.Set("Sec-WebSocket-Protocol", "frapto.v1, frapto.token."+testToken)
	resp, err := e.srv.Client().Do(req)
	require.NoError(t, err)
	defer func() { _ = resp.Body.Close() }()
	require.Equal(t, http.StatusForbidden, resp.StatusCode)
}

// ---- hello, filter ---------------------------------------------------------

func TestEventsHelloFirst(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	e.hub.Publish(events.JobUpdated, map[string]string{"n": "1"})
	e.hub.Publish(events.JobUpdated, map[string]string{"n": "2"})
	c := e.mustDial(t, "")
	h, raw := readFrame(t, c)
	require.Equal(t, "hello", h.Type)
	require.Equal(t, uint64(2), h.Seq, "hello carries the latest sequence number")
	require.False(t, h.TS.IsZero())
	var d struct {
		RelayVersion string    `json:"relay_version"`
		ServerTime   time.Time `json:"server_time"`
	}
	require.NoError(t, json.Unmarshal(h.Data, &d), raw)
	require.NotEmpty(t, d.RelayVersion)
	require.WithinDuration(t, time.Now(), d.ServerTime, time.Minute)
	e.hub.Publish(events.JobUpdated, map[string]string{"n": "3"})
	f, _ := readFrame(t, c)
	require.Equal(t, "job.updated", f.Type)
	require.Equal(t, uint64(3), f.Seq)
	require.JSONEq(t, `{"n":"3"}`, string(f.Data))
}

func TestEventsTypeFilter(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	c := e.mustDial(t, "?types=job.updated,config.reloaded")
	helloed(t, c)
	e.hub.Publish(events.RequestCompleted, 1)
	e.hub.Publish(events.KeyStateChanged, 2)
	e.hub.Publish(events.JobUpdated, 3)
	e.hub.Publish(events.ConfigReloaded, 4)
	f, _ := readFrame(t, c)
	require.Equal(t, "job.updated", f.Type)
	f, _ = readFrame(t, c)
	require.Equal(t, "config.reloaded", f.Type)
	noFrame(t, c, 150*time.Millisecond)
}

func TestEventsUnknownTypeFilter400(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	for _, q := range []string{"?types=request.completed,nope", "?types=", "?types=,"} {
		_, resp, err := e.dial(t, q, subproto(testToken))
		require.Error(t, err, q)
		require.Equal(t, http.StatusBadRequest, errStatus(resp), q)
	}
	require.Zero(t, e.hub.Subscribers())
}

// ---- request.completed -----------------------------------------------------

func TestRequestCompletedAfterRowPersisted(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	c := e.mustDial(t, "?types=request.completed")
	helloed(t, c)
	resp := e.chat(t, "hello")
	id := resp.Header.Get("X-Frapto-Request-Id")
	require.NotEmpty(t, id)
	f, raw := readFrame(t, c)
	require.Equal(t, "request.completed", f.Type)
	var d struct {
		ID     string `json:"id"`
		Route  string `json:"route"`
		Target string `json:"target"`
		Status int    `json:"status"`
	}
	require.NoError(t, json.Unmarshal(f.Data, &d), raw)
	require.Equal(t, id, d.ID)
	require.Equal(t, "fast", d.Route)
	require.Equal(t, "a/m", d.Target)
	require.Equal(t, 200, d.Status)
	// The event comes after the write: the row is there the moment it is seen.
	got, _ := e.call(t, http.MethodGet, "/admin/v1/logs/"+id, "", nil)
	require.Equal(t, http.StatusOK, got.StatusCode)
}

func TestRequestCompletedHasNoSecretsOrBodies(t *testing.T) {
	doc := strings.Replace(evTOML, `type = "fake"`, `type = "fake"`+"\nbase_url = \"https://"+evUpstreamHost+"/v1\"", 1)
	e := newEvEnv(t, events.Options{})
	resp, raw := e.putTOML(t, doc)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))

	c := e.mustDial(t, "")
	helloed(t, c)
	e.chat(t, evPrompt)
	f, text := readFrame(t, c)
	require.Equal(t, "request.completed", f.Type)
	for _, bad := range []string{evPrompt, evKeyValue, evUpstreamHost, testToken, "Bearer", "http://", "https://"} {
		require.NotContains(t, text, bad)
	}
	var data map[string]any
	require.NoError(t, json.Unmarshal(f.Data, &data))
	allowed := map[string]bool{"id": true, "received_at": true, "client": true, "route": true, "target": true, "status": true,
		"class": true, "latency_ms": true, "ttft_ms": true, "prompt_tokens": true, "completion_tokens": true,
		"usage_estimated": true, "cost_usd": true, "attempts": true}
	for k := range data {
		require.True(t, allowed[k], "unexpected field %q", k)
	}
	atts, _ := data["attempts"].([]any)
	require.NotEmpty(t, atts)
	for _, a := range atts {
		m := a.(map[string]any)
		require.Equal(t, "KA1", m["key_name"])
		for k := range m {
			require.Contains(t, []string{"seq", "target", "key_name", "class", "duration_ms"}, k)
		}
	}
	require.NotContains(t, e.logs.String(), evKeyValue)
}

// ---- slow consumers, rotation, limits --------------------------------------

func TestSlowWebSocketClientClosedWith1013(t *testing.T) {
	// The writer may sit on a full socket for a while before the client reads.
	old := writeTimeout.Load()
	writeTimeout.Store(30 * time.Second)
	t.Cleanup(func() { writeTimeout.Store(old) })

	e := newEvEnv(t, events.Options{})
	slow := e.mustDial(t, "") // never reads until later
	fast := e.mustDial(t, "")
	slow.SetReadLimit(1 << 20)
	fast.SetReadLimit(1 << 20)
	helloed(t, fast)
	var received atomic.Int64
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { // keeps reading
		defer wg.Done()
		for {
			_, b, err := fast.Read(context.Background())
			if err != nil {
				return
			}
			if strings.Contains(string(b), `"job.updated"`) {
				received.Add(1)
			}
		}
	}()

	const floods = 1000
	filler := strings.Repeat("x", 64<<10)
	pub := make(chan struct{})
	go func() { // an event flood while requests run; the fast client never lags far behind
		defer close(pub)
		for i := 1; i <= floods; i++ {
			e.hub.Publish(events.JobUpdated, map[string]string{"pad": filler})
			for int64(i)-received.Load() > 100 {
				time.Sleep(time.Millisecond)
			}
		}
	}()
	var worst time.Duration
	for i := 0; i < 30; i++ {
		start := time.Now()
		e.chat(t, "hello")
		worst = max(worst, time.Since(start))
	}
	<-pub
	require.Less(t, worst, 5*time.Second, "requests must not wait for a stuck WebSocket client")
	require.False(t, fast.Subprotocol() == "", "the reading client stays connected")

	// The stuck client is cut off: after the data it did not read, it is told why.
	var status websocket.StatusCode = -1
	var reason string
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_, _, err := slow.Read(ctx)
		cancel()
		if err != nil {
			status = websocket.CloseStatus(err)
			var ce websocket.CloseError
			if asCloseError(err, &ce) {
				reason = ce.Reason
			}
			break
		}
	}
	require.Equal(t, websocket.StatusTryAgainLater, status)
	require.Equal(t, "slow consumer", reason)
	require.Eventually(t, func() bool { return e.hub.Subscribers() == 1 }, 3*time.Second, 10*time.Millisecond)
	_ = fast.CloseNow()
	wg.Wait()
}

func asCloseError(err error, ce *websocket.CloseError) bool { return errors.As(err, ce) }

func TestTokenRotationClosesSockets(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	c := e.mustDial(t, "")
	helloed(t, c)
	e.hub.CloseAll("token rotated")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, err := c.Read(ctx)
	require.Error(t, err)
	require.Equal(t, websocket.StatusPolicyViolation, websocket.CloseStatus(err))
	var ce websocket.CloseError
	require.True(t, asCloseError(err, &ce))
	require.Equal(t, "token rotated", ce.Reason)
	require.Eventually(t, func() bool { return e.hub.Subscribers() == 0 }, 2*time.Second, 10*time.Millisecond)
	// A client with the new token can connect again.
	c2 := e.mustDial(t, "")
	helloed(t, c2)
}

func TestRotationDoesNotFlushBufferedEvents(t *testing.T) {
	e := newEvEnv(t, events.Options{Buffer: 256})
	old := writeTimeout.Load()
	writeTimeout.Store(30 * time.Second)
	t.Cleanup(func() { writeTimeout.Store(old) })
	c := e.mustDial(t, "")
	helloed(t, c)
	c.SetReadLimit(1 << 20)
	// Fill the socket and the buffer while the client does not read, then rotate.
	filler := strings.Repeat("x", 64<<10)
	for i := 0; i < 200; i++ {
		e.hub.Publish(events.JobUpdated, map[string]string{"pad": filler})
	}
	e.hub.CloseAll("token rotated")
	var frames int
	var err error
	for {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		var b []byte
		_, b, err = c.Read(ctx)
		cancel()
		if err != nil {
			break
		}
		if strings.Contains(string(b), "job.updated") {
			frames++
		}
	}
	require.Equal(t, websocket.StatusPolicyViolation, websocket.CloseStatus(err))
	// Frames already written to the socket before the rotation may arrive; the
	// ~13 MB held back in the hub buffer must not.
	require.Less(t, frames, 200)
	require.Eventually(t, func() bool { return e.hub.Subscribers() == 0 }, 2*time.Second, 10*time.Millisecond)
}

func TestRequestRecordedNeverPublishesNull(t *testing.T) {
	hub := events.NewHub(events.Options{})
	defer hub.Close()
	b := NewEventBridge(hub, nil, nil)
	b.RequestRecorded(store.RequestRecord{ID: "none"}) // no subscribers
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
				b.RequestRecorded(store.RequestRecord{ID: fmt.Sprint("r", i)})
			}
		}
	}()
	for i := 0; i < 50; i++ {
		s, err := hub.Subscribe()
		require.NoError(t, err)
		for j := 0; j < 5; j++ {
			ev := <-s.C
			require.True(t, strings.HasPrefix(string(ev.Data), "{"), "data: %s", ev.Data)
		}
		s.Close()
	}
	close(stop)
	<-done
}

func TestHubCloseSendsGoingAway(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	c := e.mustDial(t, "")
	helloed(t, c)
	e.hub.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _, err := c.Read(ctx)
	require.Equal(t, websocket.StatusGoingAway, websocket.CloseStatus(err))
}

func TestEventsTooManySubscribers503(t *testing.T) {
	e := newEvEnv(t, events.Options{MaxSubscribers: 2})
	c1 := e.mustDial(t, "")
	c2 := e.mustDial(t, "")
	helloed(t, c1)
	helloed(t, c2)
	_, resp, err := e.dial(t, "", subproto(testToken))
	require.Error(t, err)
	require.Equal(t, http.StatusServiceUnavailable, errStatus(resp))
	b, _ := io.ReadAll(resp.Body)
	require.Contains(t, string(b), "too_many_subscribers")
	// A freed slot is usable again.
	require.NoError(t, c1.Close(websocket.StatusNormalClosure, ""))
	require.Eventually(t, func() bool {
		c, _, err := e.dial(t, "", subproto(testToken))
		if err != nil {
			return false
		}
		_ = c.CloseNow()
		return true
	}, 3*time.Second, 20*time.Millisecond)
}

func TestEventsCountedInDeepHealth(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	count := func() int {
		resp, raw := e.call(t, http.MethodGet, "/admin/v1/health?deep=true", "", nil)
		require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
		var b struct {
			Events struct{ Subscribers int } `json:"events"`
		}
		require.NoError(t, json.Unmarshal(raw, &b))
		return b.Events.Subscribers
	}
	require.Zero(t, count())
	c1 := e.mustDial(t, "")
	c2 := e.mustDial(t, "")
	helloed(t, c1)
	helloed(t, c2)
	require.Equal(t, 2, count())
	require.NoError(t, c1.Close(websocket.StatusNormalClosure, ""))
	require.Eventually(t, func() bool { return count() == 1 }, 3*time.Second, 20*time.Millisecond)
}

func TestEventsKeepsAliveWithPing(t *testing.T) {
	old := pingInterval.Load()
	pingInterval.Store(30 * time.Millisecond)
	t.Cleanup(func() { pingInterval.Store(old) })
	e := newEvEnv(t, events.Options{})
	c := e.mustDial(t, "")
	helloed(t, c)
	// The client library answers pings while reading; the connection stays up.
	noFrame(t, c, 400*time.Millisecond) // a read timeout, not a close
	require.Equal(t, 1, e.hub.Subscribers())
}

func TestEventsClientMessageClosesConnection(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	c := e.mustDial(t, "")
	helloed(t, c)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	require.NoError(t, c.Write(ctx, websocket.MessageText, []byte("hi")))
	_, _, err := c.Read(ctx)
	require.Error(t, err)
	require.Equal(t, websocket.StatusPolicyViolation, websocket.CloseStatus(err))
	require.Eventually(t, func() bool { return e.hub.Subscribers() == 0 }, 2*time.Second, 10*time.Millisecond)
}

func TestEventsNoGoroutineLeak(t *testing.T) {
	ignore := goleak.IgnoreCurrent()
	t.Run("serve", func(t *testing.T) {
		e := newEvEnv(t, events.Options{})
		var conns []*websocket.Conn
		for i := 0; i < 4; i++ {
			c, _, err := e.dial(t, "", subproto(testToken))
			require.NoError(t, err)
			helloed(t, c)
			conns = append(conns, c)
		}
		require.Equal(t, 4, e.hub.Subscribers())
		// Per-connection goroutines end when the client goes away.
		require.NoError(t, conns[0].Close(websocket.StatusNormalClosure, ""))
		require.NoError(t, conns[1].CloseNow())
		require.Eventually(t, func() bool { return e.hub.Subscribers() == 2 }, 3*time.Second, 10*time.Millisecond)
		e.chat(t, "hello")
		for _, c := range conns[2:] {
			readFrame(t, c)
		}
		e.hub.CloseAll("token rotated")
		for _, c := range conns[2:] {
			_ = c.CloseNow()
		}
		require.Eventually(t, func() bool { return e.hub.Subscribers() == 0 }, 3*time.Second, 10*time.Millisecond)
		t.Cleanup(func() { e.srv.Client().CloseIdleConnections() })
	})
	require.NoError(t, goleak.Find(ignore))
}

// ---- config.reloaded -------------------------------------------------------

func (e *evEnv) putTOML(t *testing.T, doc string) (*http.Response, []byte) {
	t.Helper()
	cur, _, _ := e.getConfig(t, "")
	return e.call(t, http.MethodPut, "/admin/v1/config", doc, map[string]string{"Content-Type": "application/toml", "If-Match": cur.ETag})
}

type reloaded struct {
	OK       bool             `json:"ok"`
	Source   string           `json:"source"`
	ETag     string           `json:"etag"`
	Problems []config.Problem `json:"problems"`
}

func readReloaded(t *testing.T, p *pump) (reloaded, string) {
	t.Helper()
	f, raw := p.next(t)
	require.Equal(t, "config.reloaded", f.Type, raw)
	var r reloaded
	require.NoError(t, json.Unmarshal(f.Data, &r), raw)
	return r, raw
}

func (e *evEnv) watch(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = e.mgr.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	time.Sleep(100 * time.Millisecond) // let the watcher register
}

func TestConfigReloadedEventOnceForAPIWrite(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	e.watch(t) // fsnotify fires for the API's own write; it must not add an event
	c := e.mustDial(t, "?types=config.reloaded")
	helloed(t, c)
	p := pumpOf(c)
	doc := evTOML + "\n# changed by the API\n"
	resp, raw := e.putTOML(t, doc)
	require.Equal(t, http.StatusOK, resp.StatusCode, string(raw))
	r, rawEv := readReloaded(t, p)
	require.True(t, r.OK)
	require.Equal(t, "api", r.Source)
	require.Equal(t, resp.Header.Get("ETag"), r.ETag)
	require.Empty(t, r.Problems)
	require.NotContains(t, rawEv, "problems")
	p.silent(t, 800*time.Millisecond) // neither a second event from fsnotify nor a duplicate
}

func TestConfigReloadedEventOnInvalidFileEdit(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	e.watch(t)
	c := e.mustDial(t, "?types=config.reloaded")
	helloed(t, c)
	p := pumpOf(c)
	bad := "version = 1\n[[providers]]\nid = \"a\"\ntype = \"fake\"\nkeys = [\"" + evKeyValue + "\"]\n"
	require.NoError(t, os.WriteFile(e.path, []byte(bad), 0o600))
	r, raw := readReloaded(t, p)
	require.False(t, r.OK)
	require.Equal(t, "file", r.Source)
	require.NotEmpty(t, r.ETag)
	require.NotEmpty(t, r.Problems)
	require.NotContains(t, raw, evKeyValue)
	// The same invalid file again is not announced again.
	require.NoError(t, os.WriteFile(e.path, []byte(bad), 0o600))
	p.silent(t, 800*time.Millisecond)
	// Syntax errors do not quote the document either.
	require.NoError(t, os.WriteFile(e.path, []byte("version = 1\nname = "+evKeyValue+"\n"), 0o600))
	r, raw = readReloaded(t, p)
	require.False(t, r.OK)
	require.NotContains(t, raw, evKeyValue)
}

func TestConfigReloadedEventOnValidFileEdit(t *testing.T) {
	e := newEvEnv(t, events.Options{})
	e.watch(t)
	c := e.mustDial(t, "?types=config.reloaded")
	helloed(t, c)
	p := pumpOf(c)
	require.NoError(t, os.WriteFile(e.path, []byte(evTOML+"\n# edited by hand\n"), 0o600))
	r, _ := readReloaded(t, p)
	require.True(t, r.OK)
	require.Equal(t, "file", r.Source)
	require.Equal(t, config.ETagOf([]byte(evTOML+"\n# edited by hand\n")), r.ETag)
	p.silent(t, 600*time.Millisecond)
}
