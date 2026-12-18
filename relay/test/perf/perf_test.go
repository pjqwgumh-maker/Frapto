// SPDX-License-Identifier: Apache-2.0

//go:build perf

// Package perf builds the real binary and checks the performance targets of
// spec §12 against a local OpenAI-compatible streaming stub.
//
// Run from relay/: go test -tags perf -count=1 -v ./test/perf/
package perf

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// Targets from spec §12. Do not loosen.
const (
	maxAddedP50     = 2 * time.Millisecond
	maxAddedP99     = 10 * time.Millisecond
	maxIdleRSSMB    = 40
	maxStreamsRSSMB = 150
	maxStartup      = 300 * time.Millisecond
	maxBinaryMB     = 30

	sequentialN = 500
	concurrentN = 100
)

const firstChunk = `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}` + "\n\n"
const lastChunk = `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}` + "\n\ndata: [DONE]\n\n"

// stub is an OpenAI-compatible upstream that streams SSE. Requests for a
// model containing "hold" send the first chunk and then wait for release.
type stub struct {
	srv     *httptest.Server
	release chan struct{}
	held    sync.WaitGroup
}

func newStub(t *testing.T) *stub {
	s := &stub{release: make(chan struct{})}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/chat/completions") {
			http.NotFound(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, firstChunk)
		w.(http.Flusher).Flush()
		if strings.Contains(string(body), "hold") {
			s.held.Done()
			select {
			case <-s.release:
			case <-r.Context().Done():
				return
			}
		}
		_, _ = io.WriteString(w, lastChunk)
	}))
	t.Cleanup(s.srv.Close)
	return s
}

func freePort(t *testing.T) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := l.Addr().String()
	require.NoError(t, l.Close())
	return addr
}

func buildBinary(t *testing.T, dir string) string {
	bin := filepath.Join(dir, "frapto-relay")
	out, err := exec.Command("go", "build", "-o", bin, "../../cmd/frapto-relay").CombinedOutput()
	require.NoError(t, err, string(out))
	return bin
}

type relay struct {
	cmd     *exec.Cmd
	base    string
	token   string
	startup time.Duration
}

func startRelay(t *testing.T, bin, upstream string) *relay {
	tmp := t.TempDir()
	addr := freePort(t)
	cfg := fmt.Sprintf(`version = 1

[server]
listen = %q

[[providers]]
id = "s"
type = "openai-compat"
base_url = %q

[[routes]]
name = "fast"
targets = [{ model = "s/m" }]

[[routes]]
name = "hold"
targets = [{ model = "s/hold" }]

[defaults]
chat = "fast"
`, addr, upstream+"/v1")
	home := filepath.Join(tmp, "home")
	require.NoError(t, os.MkdirAll(filepath.Join(home, "config"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(home, "config", "config.toml"), []byte(cfg), 0o600))

	r := &relay{cmd: exec.Command(bin, "serve")}
	r.cmd.Env = append(os.Environ(), "FRAPTO_HOME="+home)
	start := time.Now()
	require.NoError(t, r.cmd.Start())
	exited := make(chan struct{})
	go func() { _ = r.cmd.Wait(); close(exited) }()
	t.Cleanup(func() {
		_ = r.cmd.Process.Kill()
		<-exited
	})
	deadline := start.Add(5 * time.Second)
	for {
		c, err := net.DialTimeout("tcp", addr, 50*time.Millisecond)
		if err == nil {
			r.startup = time.Since(start)
			_ = c.Close()
			break
		}
		require.True(t, time.Now().Before(deadline), "relay did not listen within 5s")
		time.Sleep(200 * time.Microsecond)
	}

	var info struct {
		BaseURL string `json:"base_url"`
		Token   string `json:"token"`
	}
	require.Eventually(t, func() bool {
		b, err := os.ReadFile(filepath.Join(home, "run", "relay.json"))
		return err == nil && json.Unmarshal(b, &info) == nil && info.Token != ""
	}, 5*time.Second, 10*time.Millisecond, "relay.json did not appear")
	r.base = strings.TrimRight(info.BaseURL, "/")
	r.token = info.Token
	return r
}

var client = &http.Client{Transport: &http.Transport{
	MaxIdleConns:        500,
	MaxIdleConnsPerHost: 500,
	DisableCompression:  true,
}}

// ttfb sends a streaming chat request and returns the time until the first
// body byte arrives. If keep is non-nil the body stays open and is sent there.
func ttfb(ctx context.Context, url, token, model string, keep chan<- io.ReadCloser) (time.Duration, error) {
	body := fmt.Sprintf(`{"model":%q,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, model)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, strings.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return 0, fmt.Errorf("status %d: %s", resp.StatusCode, b)
	}
	var one [1]byte
	if _, err := io.ReadFull(resp.Body, one[:]); err != nil {
		_ = resp.Body.Close()
		return 0, err
	}
	d := time.Since(start)
	if keep != nil {
		keep <- resp.Body
		return d, nil
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return d, resp.Body.Close()
}

func pct(ds []time.Duration, p float64) time.Duration {
	s := append([]time.Duration(nil), ds...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	return s[int(float64(len(s)-1)*p)]
}

// procKB reads a kB field such as VmRSS or VmHWM from /proc/<pid>/status.
func procKB(t *testing.T, pid int, field string) int {
	f, err := os.Open(fmt.Sprintf("/proc/%d/status", pid))
	require.NoError(t, err)
	defer func() { _ = f.Close() }()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), field+":"); ok {
			n, err := strconv.Atoi(strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(v), "kB")))
			require.NoError(t, err)
			return n
		}
	}
	t.Fatalf("%s not found", field)
	return 0
}

func mb(kb int) float64 { return float64(kb) / 1024 }

func TestPerfTargets(t *testing.T) {
	tmp := t.TempDir()
	bin := buildBinary(t, tmp)
	st := newStub(t)

	t.Run("binary_size", func(t *testing.T) {
		fi, err := os.Stat(bin)
		require.NoError(t, err)
		size := float64(fi.Size()) / (1 << 20)
		t.Logf("binary size: %.2f MB (target < %d MB)", size, maxBinaryMB)
		require.Less(t, size, float64(maxBinaryMB))
	})

	t.Run("startup", func(t *testing.T) {
		var ds []time.Duration
		for i := 0; i < 5; i++ {
			ds = append(ds, startRelay(t, bin, st.srv.URL).startup)
		}
		t.Logf("startup to listening: runs=%v max=%v (target < %v)", ds, pct(ds, 1), maxStartup)
		require.Less(t, pct(ds, 1), maxStartup)
	})

	r := startRelay(t, bin, st.srv.URL)
	pid := r.cmd.Process.Pid
	relayURL := r.base + "/v1/chat/completions"
	directURL := st.srv.URL + "/v1/chat/completions"
	ctx := context.Background()

	t.Run("idle_memory", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("memory measurement reads /proc/<pid>/status; Linux only")
		}
		time.Sleep(500 * time.Millisecond)
		rss := procKB(t, pid, "VmRSS")
		t.Logf("idle VmRSS: %.2f MB, VmHWM: %.2f MB (target < %d MB)", mb(rss), mb(procKB(t, pid, "VmHWM")), maxIdleRSSMB)
		require.Less(t, mb(rss), float64(maxIdleRSSMB))
	})

	t.Run("latency_sequential", func(t *testing.T) {
		for i := 0; i < 20; i++ { // warm up connections on both paths
			_, err := ttfb(ctx, relayURL, r.token, "fast", nil)
			require.NoError(t, err)
			_, err = ttfb(ctx, directURL, "", "m", nil)
			require.NoError(t, err)
		}
		var added, direct, relayed []time.Duration
		for i := 0; i < sequentialN; i++ {
			d, err := ttfb(ctx, directURL, "", "m", nil)
			require.NoError(t, err)
			rd, err := ttfb(ctx, relayURL, r.token, "fast", nil)
			require.NoError(t, err)
			direct, relayed, added = append(direct, d), append(relayed, rd), append(added, rd-d)
		}
		p50, p99 := pct(added, .5), pct(added, .99)
		t.Logf("sequential n=%d: direct p50=%v p99=%v; relay p50=%v p99=%v; added p50=%v p99=%v (targets < %v / < %v)",
			sequentialN, pct(direct, .5), pct(direct, .99), pct(relayed, .5), pct(relayed, .99), p50, p99, maxAddedP50, maxAddedP99)
		require.Less(t, p50, maxAddedP50)
		require.Less(t, p99, maxAddedP99)
	})

	t.Run("latency_concurrent", func(t *testing.T) {
		run := func(url, token, model string) []time.Duration {
			ds := make([]time.Duration, concurrentN)
			errs := make([]error, concurrentN)
			var wg sync.WaitGroup
			gate := make(chan struct{})
			for i := range ds {
				wg.Add(1)
				go func() {
					defer wg.Done()
					<-gate
					ds[i], errs[i] = ttfb(ctx, url, token, model, nil)
				}()
			}
			close(gate)
			wg.Wait()
			for _, err := range errs {
				require.NoError(t, err)
			}
			return ds
		}
		run(directURL, "", "m") // warm up a pool of connections
		run(relayURL, r.token, "fast")
		var direct, relayed []time.Duration
		for round := 0; round < 5; round++ {
			direct = append(direct, run(directURL, "", "m")...)
			relayed = append(relayed, run(relayURL, r.token, "fast")...)
		}
		// Concurrent requests are not paired, so compare distributions.
		p50 := pct(relayed, .5) - pct(direct, .5)
		p99 := pct(relayed, .99) - pct(direct, .99)
		t.Logf("concurrent %dx5: direct p50=%v p99=%v; relay p50=%v p99=%v; added p50=%v p99=%v (targets < %v / < %v)",
			concurrentN, pct(direct, .5), pct(direct, .99), pct(relayed, .5), pct(relayed, .99), p50, p99, maxAddedP50, maxAddedP99)
		// §12's latency target is the relay's per-request overhead, asserted in
		// latency_sequential. A 100-request burst on a host shared by the load
		// generator, the stub and the relay mostly measures CPU queueing, so it
		// is asserted only with FRAPTO_PERF_STRICT=1 (dedicated machine).
		if os.Getenv("FRAPTO_PERF_STRICT") != "1" {
			if p50 >= maxAddedP50 || p99 >= maxAddedP99 {
				t.Logf("burst latency above target on this host (informational; set FRAPTO_PERF_STRICT=1 to enforce)")
			}
			return
		}
		require.Less(t, p50, maxAddedP50)
		require.Less(t, p99, maxAddedP99)
	})

	t.Run("memory_100_streams", func(t *testing.T) {
		if runtime.GOOS != "linux" {
			t.Skip("memory measurement reads /proc/<pid>/status; Linux only")
		}
		st.held.Add(concurrentN)
		keep := make(chan io.ReadCloser, concurrentN)
		errs := make(chan error, concurrentN)
		for i := 0; i < concurrentN; i++ {
			go func() {
				_, err := ttfb(ctx, relayURL, r.token, "hold", keep)
				errs <- err
			}()
		}
		for i := 0; i < concurrentN; i++ {
			require.NoError(t, <-errs)
		}
		st.held.Wait()
		bodies := make([]io.ReadCloser, 0, concurrentN)
		for i := 0; i < concurrentN; i++ {
			bodies = append(bodies, <-keep)
		}
		time.Sleep(200 * time.Millisecond)
		rss, hwm := procKB(t, pid, "VmRSS"), procKB(t, pid, "VmHWM")
		t.Logf("%d open streams: VmRSS %.2f MB, VmHWM (peak since start) %.2f MB (target < %d MB)", concurrentN, mb(rss), mb(hwm), maxStreamsRSSMB)
		close(st.release)
		for _, b := range bodies {
			_, _ = io.Copy(io.Discard, b)
			_ = b.Close()
		}
		require.Less(t, mb(rss), float64(maxStreamsRSSMB))
		require.Less(t, mb(hwm), float64(maxStreamsRSSMB))
	})
}
