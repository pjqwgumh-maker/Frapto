// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

const (
	startWait = 5 * time.Second
	stopWait  = 10 * time.Second
	pollEvery = 100 * time.Millisecond
)

const rotateWait = 3 * time.Second

// Replaced in tests.
var (
	rotateGOOS   = runtime.GOOS
	spawnServe   = spawnServeProcess
	stopProcess  = terminate
	signalReload = sendReload
)

// spawnServeProcess starts this executable as `serve` in the background,
// with stdout and stderr appended to Dirs.Data/logs/relay.log.
func spawnServeProcess(d paths.Dirs) error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("find executable: %w", err)
	}
	logDir := filepath.Join(d.Data, "logs")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return fmt.Errorf("create log dir: %w", err)
	}
	f, err := os.OpenFile(filepath.Join(logDir, "relay.log"), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("open relay.log: %w", err)
	}
	defer func() { _ = f.Close() }()
	c := exec.Command(exe, "serve")
	c.Stdout, c.Stderr = f, f
	detach(c)
	if err := c.Start(); err != nil {
		return fmt.Errorf("start relay: %w", err)
	}
	return c.Process.Release()
}

// waitFor polls cond until it is true or wait elapses.
func waitFor(ctx context.Context, wait time.Duration, cond func() bool) bool {
	deadline := time.Now().Add(wait)
	for {
		if cond() {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(pollEvery):
		}
	}
}

func startRelay(cmd *cobra.Command, d paths.Dirs) error {
	if info, ok, err := runningRelay(cmd.Context(), d); err != nil {
		return err
	} else if ok {
		return report(cmd, map[string]any{"running": true, "already_running": true, "base_url": info.BaseURL, "pid": info.PID},
			fmt.Sprintf("already running  %s  pid %d", info.BaseURL, info.PID))
	}
	if err := d.Ensure(); err != nil {
		return err
	}
	if err := spawnServe(d); err != nil {
		return err
	}
	var info discovery.Info
	ok := waitFor(cmd.Context(), startWait, func() bool {
		var err error
		info, err = discovery.Discover(cmd.Context(), d.DiscoveryFile(), nil)
		return err == nil
	})
	if !ok {
		return fmt.Errorf("relay did not start within %s; see %s", startWait, filepath.Join(d.Data, "logs", "relay.log"))
	}
	return report(cmd, map[string]any{"running": true, "base_url": info.BaseURL, "pid": info.PID},
		fmt.Sprintf("started  %s  pid %d", info.BaseURL, info.PID))
}

func stopRelay(cmd *cobra.Command, d paths.Dirs) error {
	info, ok, err := runningRelay(cmd.Context(), d)
	if err != nil {
		return err
	}
	if !ok || info.PID == 0 {
		return discovery.ErrNotRunning
	}
	if err := stopProcess(info.PID); err != nil {
		return fmt.Errorf("stop relay (pid %d): %w", info.PID, err)
	}
	gone := waitFor(cmd.Context(), stopWait, func() bool {
		_, err := os.Stat(d.DiscoveryFile())
		return errors.Is(err, os.ErrNotExist)
	})
	if !gone {
		return fmt.Errorf("relay (pid %d) did not stop within %s", info.PID, stopWait)
	}
	return report(cmd, map[string]any{"running": false, "stopped_pid": info.PID}, fmt.Sprintf("stopped  pid %d", info.PID))
}

// report prints v as JSON with --json, else text.
func report(cmd *cobra.Command, v any, text string) error {
	if jsonOut(cmd) {
		return printJSON(cmd, v)
	}
	_, err := fmt.Fprintln(cmd.OutOrStdout(), text)
	return err
}

func lifecycleCmd(use, short string, fn func(*cobra.Command, paths.Dirs) error) *cobra.Command {
	return &cobra.Command{
		Use:   use,
		Short: short,
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			return fn(cmd, d)
		},
	}
}

func newLifecycleCmds() []*cobra.Command {
	return []*cobra.Command{
		lifecycleCmd("start", "Start the relay in the background", startRelay),
		lifecycleCmd("stop", "Stop the background relay", stopRelay),
		lifecycleCmd("restart", "Restart the background relay", func(cmd *cobra.Command, d paths.Dirs) error {
			if err := stopRelay(cmd, d); err != nil && !errors.Is(err, discovery.ErrNotRunning) {
				return err
			}
			return startRelay(cmd, d)
		}),
	}
}

func newTokenCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "token", Short: "Manage the relay's client token"}
	cmd.AddCommand(lifecycleCmd("rotate", "Issue a new token to the running relay (the old one stops working)",
		func(cmd *cobra.Command, d paths.Dirs) error {
			info, ok, err := runningRelay(cmd.Context(), d)
			if err != nil {
				return err
			}
			if !ok {
				return fmt.Errorf("a new token is issued at every start: %w", discovery.ErrNotRunning)
			}
			if rotateGOOS == "windows" {
				return errors.New("the running relay cannot reload its token on Windows; run `frapto-relay stop` (or `restart`), then rotate again")
			}
			prev, err := discovery.Read(d.DiscoveryFile())
			if err != nil {
				return err
			}
			if prev.PID != info.PID {
				return errors.New("relay.json changed while rotating; try again")
			}
			tok, err := discovery.NewToken()
			if err != nil {
				return err
			}
			next := prev
			next.Token = tok
			if err := discovery.Write(d.DiscoveryFile(), next); err != nil {
				return err
			}
			restore := func(cause error) error {
				if err := discovery.Write(d.DiscoveryFile(), prev); err != nil {
					return fmt.Errorf("%w; restoring relay.json also failed: %v", cause, err)
				}
				return fmt.Errorf("%w; relay.json restored, the old token stays valid", cause)
			}
			if err := signalReload(prev.PID); err != nil {
				return restore(fmt.Errorf("could not tell the relay to reload: %w", err))
			}
			if !waitFor(cmd.Context(), rotateWait, func() bool { return tokenAccepted(cmd.Context(), info.BaseURL, tok) }) {
				err := restore(fmt.Errorf("relay did not accept the new token within %s", rotateWait))
				_ = signalReload(prev.PID) // best effort: reload the restored token
				return fmt.Errorf("%w; if clients fail, run `frapto-relay restart`", err)
			}
			return report(cmd, map[string]any{"rotated": true, "pid": prev.PID},
				"token rotated; clients reading relay.json pick up the new one")
		}))
	return cmd
}

// tokenAccepted reports whether the relay accepts tok on an authenticated endpoint.
func tokenAccepted(ctx context.Context, baseURL, tok string) bool {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/v1/models", nil)
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == http.StatusOK
}
