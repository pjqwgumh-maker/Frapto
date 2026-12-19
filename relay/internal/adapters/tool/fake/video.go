// SPDX-License-Identifier: Apache-2.0

package fake

import (
	"bytes"
	"context"
	"fmt"
	"io"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// VideoAdapter is the scripted fake video adapter.
type VideoAdapter struct {
	submits *counter
	polls   *counter
}

// NewVideo returns a fake video adapter.
func NewVideo() *VideoAdapter { return &VideoAdapter{submits: newCounter(), polls: newCounter()} }

// Submits returns how many jobs were submitted to the provider with the given ID.
func (a *VideoAdapter) Submits(providerID string) int { return a.submits.count(providerID) }

// Polls returns how many polls the provider with the given ID received.
func (a *VideoAdapter) Polls(providerID string) int { return a.polls.count(providerID) }

// Submit returns a new upstream job ID unless the script says otherwise.
func (a *VideoAdapter) Submit(ctx context.Context, t chat.Target, _ secrets.Secret, _ tool.VideoRequest) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	id := t.Provider.ID
	entry, n := a.submits.nextN(id, script(t.Provider), "ok")
	if err := run(ctx, entry); err != nil {
		return "", err
	}
	return fmt.Sprintf("fake-%s-%d", id, n), nil
}

func pollScript(p *config.Provider) []string {
	if p == nil || p.Fake == nil {
		return nil
	}
	return p.Fake.PollScript
}

// Poll returns the next scripted state; the last entry repeats.
func (a *VideoAdapter) Poll(ctx context.Context, t chat.Target, _ secrets.Secret, _ string) (tool.VideoStatus, error) {
	if err := ctx.Err(); err != nil {
		return tool.VideoStatus{}, err
	}
	entry := a.polls.next(t.Provider.ID, pollScript(t.Provider), "succeeded")
	kind, progress, err := config.ParseFakePollEntry(entry)
	if err != nil {
		return tool.VideoStatus{}, fmt.Errorf("fake: bad poll entry %q", entry)
	}
	switch kind {
	case "queued":
		return tool.VideoStatus{State: tool.StateQueued}, nil
	case "running":
		return tool.VideoStatus{State: tool.StateRunning, Progress: progress}, nil
	case "succeeded":
		return tool.VideoStatus{State: tool.StateSucceeded, Progress: 1, DownloadURL: "https://example.invalid/video"}, nil
	case "failed":
		return tool.VideoStatus{State: tool.StateFailed, Err: &chat.UpstreamError{Class: chat.ClassServer, Message: "fake video failed"}}, nil
	case "500":
		return tool.VideoStatus{}, &chat.UpstreamError{Class: chat.ClassServer, Status: 500, Message: "fake server error"}
	}
	return tool.VideoStatus{}, fmt.Errorf("fake: bad poll entry %q", entry)
}

// Download returns a 16-byte video/mp4 body.
func (a *VideoAdapter) Download(ctx context.Context, _ chat.Target, _ secrets.Secret, _ tool.VideoStatus) (io.ReadCloser, string, error) {
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	return io.NopCloser(bytes.NewReader([]byte("fake-mp4-body-16"))), "video/mp4", nil
}
