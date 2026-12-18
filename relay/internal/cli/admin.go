// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// runningRelay returns the running relay, or ok=false if none is running.
func runningRelay(ctx context.Context, d paths.Dirs) (discovery.Info, bool, error) {
	info, err := discovery.Discover(ctx, d.DiscoveryFile(), nil)
	if errors.Is(err, discovery.ErrNotRunning) {
		return discovery.Info{}, false, nil
	}
	if err != nil {
		return discovery.Info{}, false, err
	}
	return info, true, nil
}

var adminClient = &http.Client{Timeout: 2 * time.Minute}

// adminDo calls the admin API and decodes a 200 JSON body into out.
func adminDo(ctx context.Context, info discovery.Info, method, path string, out any) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(info.BaseURL, "/")+path, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+info.Token)
	resp, err := adminClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("call relay: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return resp, chatHTTPError(resp)
	}
	if out != nil {
		if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<20)).Decode(out); err != nil {
			return resp, fmt.Errorf("decode relay response: %w", err)
		}
	}
	return resp, nil
}

// openDB opens the relay database directly (used when no relay runs).
func openDB(d paths.Dirs) (*store.Store, error) {
	if err := d.Ensure(); err != nil {
		return nil, err
	}
	return store.Open(filepath.Join(d.Data, "relay.db"))
}
