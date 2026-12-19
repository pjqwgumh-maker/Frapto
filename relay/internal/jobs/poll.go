// SPDX-License-Identifier: Apache-2.0

package jobs

import (
	"context"
	"errors"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// poll drives one job to a final state. It returns without writing anything
// when ctx ends (Close, or Cancel, which writes the state itself), leaving an
// unfinished job to resume at the next start. It never calls Submit.
func (m *Manager) poll(ctx context.Context, a *active, j store.JobRecord, ct chat.Target, key secrets.Secret) {
	ad, ok := m.o.Tools.Video(ct.Provider.Type)
	if !ok {
		m.finish(j, store.JobRecord{State: tool.StateFailed, ErrClass: ClassInterrupted, ErrMessage: messageProviderGone})
		return
	}
	limit := m.o.Policy().VideoPollMax.Duration
	if limit <= 0 {
		limit = defaultPollMax
	}
	deadline := j.CreatedAt.Add(limit)
	delay := pollFirst
	for {
		if err := m.o.Sleep(ctx, delay); err != nil {
			return
		}
		if delay *= 2; delay > pollMax {
			delay = pollMax
		}
		if !m.o.Now().Before(deadline) {
			m.finish(j, store.JobRecord{State: tool.StateFailed, ErrClass: ClassTimeout, ErrMessage: messageTimeout})
			return
		}
		pctx, cancel := context.WithTimeout(ctx, pollCallTimeout)
		st, err := ad.Poll(pctx, ct, key, j.UpstreamID)
		cancel()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			var ue *chat.UpstreamError
			if errors.As(err, &ue) && !transient(ue.Class) {
				m.finish(j, store.JobRecord{State: tool.StateFailed, ErrClass: string(ue.Class), ErrMessage: tool.Scrub(ue.Message, key)})
				return
			}
			// Server errors, timeouts, rate limits and anything unclassified:
			// keep polling with backoff until the limit.
			m.o.Log.Info("job poll failed; will retry", "job", j.ID)
			continue
		}
		switch st.State {
		case tool.StateSucceeded:
			m.complete(ctx, j, ct, key, ad, st)
			return
		case tool.StateFailed:
			ue := tool.ScrubErr(st.Err, key)
			class, msg := "server", messageUpstreamError
			if ue != nil {
				class, msg = string(ue.Class), ue.Message
			}
			m.finish(j, store.JobRecord{State: tool.StateFailed, ErrClass: class, ErrMessage: msg})
			return
		default: // queued, running
			if st.State == tool.StateRunning && (j.State != tool.StateRunning || st.Progress != j.Progress) {
				j = m.progress(j, st.Progress)
			}
		}
	}
}

func transient(c chat.ErrClass) bool {
	return c == chat.ClassServer || c == chat.ClassTimeout || c == chat.ClassRateLimited
}

// progress stores a running state unless the job was canceled meanwhile.
func (m *Manager) progress(j store.JobRecord, p float64) store.JobRecord {
	m.mu.Lock()
	if a := m.active[j.ID]; a != nil && a.canceled {
		m.mu.Unlock()
		return j
	}
	if p < 0 || p > 1 || p != p {
		p = 0
	}
	j.State, j.Progress = tool.StateRunning, p
	w, err := m.write(j) // PutJob refuses to leave a terminal state
	m.mu.Unlock()
	if err == nil {
		m.notify(w)
	}
	return j
}

// complete downloads and stores the result. The download URL lives only in st.
func (m *Manager) complete(ctx context.Context, j store.JobRecord, ct chat.Target, key secrets.Secret, ad tool.VideoAdapter, st tool.VideoStatus) {
	dctx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()
	rc, mt, err := ad.Download(dctx, ct, key, st)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		m.finish(j, downloadFailure(err, key))
		return
	}
	defer func() { _ = rc.Close() }()
	if m.o.Media == nil {
		m.finish(j, store.JobRecord{State: tool.StateFailed, ErrClass: ClassStoreFailed, ErrMessage: messageStore})
		return
	}
	id, err := m.o.Media.Save(tool.LimitDownload(rc), mt, tool.MaxDownloadBytes)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		m.finish(j, downloadFailure(err, key))
		return
	}
	if !m.finish(j, store.JobRecord{State: tool.StateSucceeded, FileID: id}) {
		_ = m.o.Media.Remove(id) // canceled meanwhile: nothing points to the file
	}
}

// downloadFailure maps a download or save error to a terminal job state. The
// message is always a fixed string: errors from here may name upstream URLs.
func downloadFailure(err error, key secrets.Secret) store.JobRecord {
	switch {
	case errors.Is(err, tool.ErrTooLarge), errors.Is(err, media.ErrTooLarge):
		return store.JobRecord{State: tool.StateFailed, ErrClass: ClassTooLarge, ErrMessage: messageTooLarge}
	}
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.Class == chat.ClassAuth {
		return store.JobRecord{State: tool.StateFailed, ErrClass: string(ue.Class), ErrMessage: tool.Scrub(ue.Message, key)}
	}
	return store.JobRecord{State: tool.StateFailed, ErrClass: ClassDownloadFailed, ErrMessage: messageDownload}
}
