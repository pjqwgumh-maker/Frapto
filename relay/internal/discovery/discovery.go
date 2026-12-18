// SPDX-License-Identifier: Apache-2.0

package discovery

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var ErrNotRunning = errors.New("relay is not running")

// Info is the content of relay.json.
type Info struct {
	Version      int       `json:"version"`
	PID          int       `json:"pid"`
	BaseURL      string    `json:"base_url"`
	Token        string    `json:"token"`
	RelayVersion string    `json:"relay_version"`
	Mode         string    `json:"mode"`
	StartedAt    time.Time `json:"started_at"`
}

// Write atomically writes i to path (temp file + rename) with mode 0600,
// creating the parent directory with mode 0700.
func Write(path string, i Info) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create dir: %w", err)
	}
	data, err := json.MarshalIndent(i, "", "  ")
	if err != nil {
		return fmt.Errorf("encode discovery file: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".relay-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	name := tmp.Name()
	cleanup := func() { _ = os.Remove(name) }
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(name, path); err != nil {
		cleanup()
		return fmt.Errorf("rename discovery file: %w", err)
	}
	return nil
}

// Read parses the discovery file at path.
func Read(path string) (Info, error) {
	var i Info
	data, err := os.ReadFile(path)
	if err != nil {
		return i, err
	}
	if err := json.Unmarshal(data, &i); err != nil {
		return i, fmt.Errorf("parse discovery file: %w", err)
	}
	return i, nil
}

// Discover finds a running relay. If FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN
// are both set they are used without reading the file; otherwise the file is
// read and its pid checked. Either way /admin/v1/health must answer 200.
// A nil client gets a default client with a 2s timeout.
func Discover(ctx context.Context, path string, client *http.Client) (Info, error) {
	var info Info
	url, tok := os.Getenv("FRAPTO_RELAY_URL"), os.Getenv("FRAPTO_RELAY_TOKEN")
	if url != "" && tok != "" {
		info = Info{Version: 1, BaseURL: url, Token: tok}
	} else {
		var err error
		info, err = Read(path)
		if err != nil {
			var syn *json.SyntaxError
			var typ *json.UnmarshalTypeError
			if errors.Is(err, os.ErrNotExist) || errors.As(err, &syn) || errors.As(err, &typ) {
				return Info{}, ErrNotRunning
			}
			return Info{}, err
		}
		if !pidAlive(info.PID) {
			return Info{}, ErrNotRunning
		}
	}
	if client == nil {
		client = &http.Client{Timeout: 2 * time.Second}
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(info.BaseURL, "/")+"/admin/v1/health", nil)
	if err != nil {
		return Info{}, ErrNotRunning
	}
	resp, err := client.Do(req)
	if err != nil {
		return Info{}, ErrNotRunning
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return Info{}, ErrNotRunning
	}
	return info, nil
}
