// SPDX-License-Identifier: Apache-2.0

package config

import (
	"context"
	"fmt"
	"log/slog"
	"path/filepath"
	"time"

	"github.com/fsnotify/fsnotify"
)

const reloadDebounce = 200 * time.Millisecond

// Watch reloads the config at path into s whenever it changes. It watches the
// parent directory so that editors saving via temp file + rename are handled.
// A failed reload keeps the previous config and is reported via log and
// onReload (which may be nil). Watch blocks until ctx is done and then returns
// nil; it returns an error only if the watcher cannot be started.
//
// Watch reloads on every change event. Code that also writes the file itself
// should use a Manager, which skips reloads of content it already applied.
func Watch(ctx context.Context, path string, s *Store, log *slog.Logger, onReload func(*Config, error)) error {
	return watch(ctx, path, s, log, onReload, nil)
}

// watch is Watch with a ready hook (may be nil), called once the watcher is
// registered and changes from then on will be seen.
func watch(ctx context.Context, path string, s *Store, log *slog.Logger, onReload func(*Config, error), ready func()) error {
	abs, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("resolve config path: %w", err)
	}
	return watchFile(ctx, abs, log, func() {
		c, err := Load(abs)
		if err != nil {
			log.Warn("config reload failed; keeping previous config", "error", err)
		} else {
			s.Swap(c)
			log.Info("config reloaded", "path", abs)
		}
		if onReload != nil {
			onReload(c, err)
		}
	}, ready)
}

// watchFile calls reload (debounced, from this goroutine) whenever the file at
// path changes. ready may be nil; it is called once the watcher is registered
// and changes from then on will be seen. It blocks until ctx is done and
// returns an error only if the watcher cannot be started.
func watchFile(ctx context.Context, path string, log *slog.Logger, reload func(), ready func()) error {
	abs, err := filepath.Abs(path)
	if err != nil {
		return fmt.Errorf("resolve config path: %w", err)
	}
	w, err := fsnotify.NewWatcher()
	if err != nil {
		return fmt.Errorf("start config watcher: %w", err)
	}
	defer func() { _ = w.Close() }()
	if err := w.Add(filepath.Dir(abs)); err != nil {
		return fmt.Errorf("watch config dir: %w", err)
	}
	if ready != nil {
		ready()
	}

	timer := time.NewTimer(reloadDebounce)
	if !timer.Stop() {
		<-timer.C
	}
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case ev, ok := <-w.Events:
			if !ok {
				return nil
			}
			if filepath.Clean(ev.Name) != abs {
				continue
			}
			// Reset the debounce timer.
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(reloadDebounce)
		case err, ok := <-w.Errors:
			if !ok {
				return nil
			}
			log.Warn("config watcher error", "error", err)
		case <-timer.C:
			reload()
		}
	}
}
