// SPDX-License-Identifier: Apache-2.0

// Package fake holds scripted search, image and video adapters for tests.
//
// Submit/search/image calls consume FakeSpec.Script one entry per call (the
// last entry repeats): "ok", "429", "429:<retry-after>", "401", "500", "400",
// "quota", "content_filter", "ttft:<duration>". Video polls consume
// FakeSpec.PollScript the same way: "queued", "running:<0..1>", "succeeded",
// "failed", "500".
package fake

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// ProviderType is the provider type name shared by all fake adapters.
const ProviderType = "fake"

// counter hands out script entries per key.
type counter struct {
	mu sync.Mutex
	n  map[string]int
}

func newCounter() *counter { return &counter{n: map[string]int{}} }

// next returns the entry for the next call under key and counts the call.
func (c *counter) next(key string, script []string, def string) string {
	e, _ := c.nextN(key, script, def)
	return e
}

// nextN is next that also returns the 1-based index of this call, taken under
// the same lock so that concurrent callers never get the same index.
func (c *counter) nextN(key string, script []string, def string) (string, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	i := c.n[key]
	c.n[key] = i + 1
	n := i + 1
	if len(script) == 0 {
		return def, n
	}
	if i >= len(script) {
		i = len(script) - 1
	}
	return script[i], n
}

func (c *counter) count(key string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.n[key]
}

func script(p *config.Provider) []string {
	if p == nil || p.Fake == nil {
		return nil
	}
	return p.Fake.Script
}

// run executes one script entry: it returns the scripted error, after any
// scripted delay, or nil for "ok".
func run(ctx context.Context, entry string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	kind, arg, _ := strings.Cut(entry, ":")
	switch kind {
	case "ok":
		return nil
	case "429":
		return &chat.UpstreamError{Class: chat.ClassRateLimited, Status: 429, RetryAfter: arg, Message: "fake rate limited"}
	case "401":
		return &chat.UpstreamError{Class: chat.ClassAuth, Status: 401, Message: "fake unauthorized"}
	case "500":
		return &chat.UpstreamError{Class: chat.ClassServer, Status: 500, Message: "fake server error"}
	case "400":
		return &chat.UpstreamError{Class: chat.ClassBadRequest, Status: 400, Message: "fake bad request"}
	case "quota":
		return &chat.UpstreamError{Class: chat.ClassQuotaExhausted, Status: 429, Message: "fake quota exhausted"}
	case "content_filter":
		return &chat.UpstreamError{Class: chat.ClassContentFilter, Status: 400, Message: "fake content filtered"}
	case "ttft":
		d, err := time.ParseDuration(arg)
		if err != nil {
			return fmt.Errorf("fake: bad script entry %q", entry)
		}
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-t.C:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return fmt.Errorf("fake: bad script entry %q", entry)
}
