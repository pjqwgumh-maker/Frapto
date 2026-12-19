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
//
// The target and key are resolved from the config at each round until that
// works, so a key that is briefly unavailable (a locked keychain, a file being
// rewritten) does not fail a job that is already paid for; only a provider
// that is gone, or a key still missing at the polling limit, does.
func (m *Manager) poll(ctx context.Context, j store.JobRecord) {
	limit := m.o.Policy().VideoPollMax.Duration
	if limit <= 0 {
		limit = defaultPollMax
	}
	deadline := j.CreatedAt.Add(limit)
	var (
		ct      chat.Target
		key     secrets.Secret
		ad      tool.VideoAdapter
		haveKey bool
	)
	delay := pollFirst
	for {
		if err := m.o.Sleep(ctx, delay); err != nil {
			return
		}
		if delay *= 2; delay > pollMax {
			delay = pollMax
		}
		if !haveKey {
			ps := m.pollTarget(j)
			switch ps.why {
			case reasonProviderGone:
				m.finish(j, failure(ClassProviderGone, messageProviderGone))
				return
			case "":
				a, ok := m.o.Tools.Video(ps.ct.Provider.Type)
				if !ok {
					m.finish(j, failure(ClassProviderGone, messageProviderGone))
					return
				}
				ct, key, ad, haveKey = ps.ct, ps.key, a, true
			}
		}
		if haveKey {
			done, authFail := m.pollOnce(ctx, &j, ct, key, ad)
			if authFail != nil {
				// Refresh the key once and poll again right away.
				haveKey = false
				ps := m.pollTarget(j)
				if ps.why == reasonProviderGone {
					m.finish(j, failure(ClassProviderGone, messageProviderGone))
					return
				}
				if ps.why != "" {
					m.finish(j, *authFail) // the key is gone: nothing left to try
					return
				}
				a, ok := m.o.Tools.Video(ps.ct.Provider.Type)
				if !ok {
					m.finish(j, failure(ClassProviderGone, messageProviderGone))
					return
				}
				ct, key, ad, haveKey = ps.ct, ps.key, a, true
				if done, authFail = m.pollOnce(ctx, &j, ct, key, ad); authFail != nil {
					m.finish(j, *authFail)
					return
				}
			}
			if done {
				return
			}
		}
		if ctx.Err() != nil {
			return
		}
		// The limit is checked after a poll, so a job that finished just
		// before it is not failed.
		if !m.o.Now().Before(deadline) {
			if haveKey {
				m.finish(j, failure(ClassTimeout, messageTimeout))
			} else {
				m.finish(j, failure(ClassKeyUnavailable, messageKeyGone))
			}
			return
		}
	}
}

// pollOnce polls the upstream once and acts on the answer. It reports whether
// the poller is done (a final state was handled, or ctx ended). An auth answer
// is not handled: it comes back as the failure to record if the key cannot be
// refreshed, and done is false.
func (m *Manager) pollOnce(ctx context.Context, j *store.JobRecord, ct chat.Target, key secrets.Secret, ad tool.VideoAdapter) (done bool, authFail *store.JobRecord) {
	pctx, cancel := context.WithTimeout(ctx, pollCallTimeout)
	st, err := ad.Poll(pctx, ct, key, j.UpstreamID)
	cancel()
	if ctx.Err() != nil {
		return true, nil
	}
	if err != nil {
		var ue *chat.UpstreamError
		if errors.As(err, &ue) && ue.Class == chat.ClassAuth {
			f := failure(string(ue.Class), storedMessage(ue.Message, key))
			return false, &f
		}
		if errors.As(err, &ue) && !transient(ue.Class) {
			m.finish(*j, failure(string(ue.Class), storedMessage(ue.Message, key)))
			return true, nil
		}
		// Server errors, timeouts, rate limits and anything unclassified:
		// keep polling with backoff until the limit.
		m.o.Log.Info("job poll failed; will retry", "job", j.ID)
		return false, nil
	}
	switch st.State {
	case tool.StateSucceeded:
		m.complete(ctx, *j, ct, key, ad, st)
		return true, nil
	case tool.StateFailed:
		class, msg := "server", messageUpstreamError
		if st.Err != nil {
			class, msg = string(st.Err.Class), storedMessage(st.Err.Message, key)
		}
		m.finish(*j, failure(class, msg))
		return true, nil
	default: // queued, running
		if st.State == tool.StateRunning && (j.State != tool.StateRunning || st.Progress != j.Progress) {
			*j = m.progress(*j, st.Progress)
		}
		return false, nil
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
// The stored file is removed only when the job is really canceled or already
// final; if the state could not be written the file stays (the next start
// polls the job again, and the retention sweep removes any orphan).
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
		m.finish(j, failure(ClassStoreFailed, messageStore))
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
	if m.finish(j, store.JobRecord{State: tool.StateSucceeded, FileID: id}) == skipped {
		_ = m.o.Media.Remove(id) // canceled or already final: nothing points to the file
	}
}

// downloadFailure maps a download or save error to a terminal job state. The
// message is a fixed string or scrubbed: errors from here may name upstream URLs.
func downloadFailure(err error, key secrets.Secret) store.JobRecord {
	switch {
	case errors.Is(err, tool.ErrTooLarge), errors.Is(err, media.ErrTooLarge):
		return failure(ClassTooLarge, messageTooLarge)
	}
	var ue *chat.UpstreamError
	if errors.As(err, &ue) && ue.Class == chat.ClassAuth {
		return failure(string(ue.Class), storedMessage(ue.Message, key))
	}
	return failure(ClassDownloadFailed, messageDownload)
}
