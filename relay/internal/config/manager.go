// SPDX-License-Identifier: Apache-2.0

package config

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/BurntSushi/toml"
)

// ReloadEvent reports a configuration reload. On success Config is the config
// now in force and Err is nil; on failure Err says why and the previous config
// stays in force (Config is nil). ETag is the tag of the file bytes concerned.
// Source is "file" (an edit seen by the watcher or Reload) or "api" (a write
// made through the Manager).
type ReloadEvent struct {
	Config       *Config
	Err          error
	ETag, Source string
}

// Snapshot is the config file as it is on disk right now. Doc holds the
// document without defaults and without validation, so it can be shown and
// edited; it is nil when the file is not decodable TOML, in which case
// ParseErr says why. Raw and ETag always describe the bytes read.
type Snapshot struct {
	Raw      []byte
	ETag     string
	Doc      *Config
	ParseErr error
}

// Manager is the one writer of the config file and the one place that applies
// it. Writes go through EditFile / WriteRawFile (flock, If-Match, validation
// before writing, atomic replace) and are applied to the Store from the very
// bytes that were written, so they take effect even without a watcher. Every
// apply is keyed by a content hash: when fsnotify later reports the write that
// was just applied, the hash matches and nothing happens, so one change is one
// reload, one Store.Swap and one event. A file that fails to load is
// remembered by hash and announced once.
type Manager struct {
	path  string
	store *Store
	log   *slog.Logger

	// applyLock (a one-slot channel, so waiting can honour a context)
	// serialises apply and the writes that feed it, and guards the two hashes.
	applyLock   chan struct{}
	lastApplied string
	lastBadHash string
	active      atomic.Value // string: lastApplied, readable without the apply lock

	hooksMu sync.RWMutex
	hooks   []func(ReloadEvent)
}

// NewManager returns a Manager for the file at path whose in-memory config is
// held in s. etag is the tag of the bytes s was loaded from (see LoadWithETag).
func NewManager(path string, s *Store, etag string, log *slog.Logger) *Manager {
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	if log == nil {
		log = slog.Default()
	}
	m := &Manager{path: path, store: s, log: log, lastApplied: etag, applyLock: make(chan struct{}, 1)}
	m.active.Store(etag)
	return m
}

// Path returns the absolute path of the config file.
func (m *Manager) Path() string { return m.path }

// ActiveETag returns the tag of the file content now in memory. It differs
// from Read().ETag while the file on disk holds a change that was not applied
// (for example a hand edit that fails validation).
func (m *Manager) ActiveETag() string { return m.active.Load().(string) }

// Read returns the file as it is on disk.
func (m *Manager) Read() (Snapshot, error) {
	raw, err := os.ReadFile(m.path)
	if err != nil {
		return Snapshot{}, fmt.Errorf("read config: %w", err)
	}
	snap := Snapshot{Raw: raw, ETag: ETagOf(raw)}
	var doc Config
	if _, err := toml.Decode(string(raw), &doc); err != nil {
		snap.ParseErr = decodeError(err)
		return snap, nil
	}
	snap.Doc = &doc
	return snap, nil
}

// DecodeDocument decodes raw as a config file into its document: no defaults
// and no validation, so that it can be compared with another document or
// proposed as a change. unknown lists, sorted, the keys this version does not
// know (the document holds everything else). A file that is not decodable TOML
// returns an ErrUnreadableDocument whose text never repeats document text.
func DecodeDocument(raw []byte) (doc *Config, unknown []string, err error) {
	var c Config
	md, err := toml.Decode(string(raw), &c)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: %w", ErrUnreadableDocument, decodeError(err))
	}
	for _, k := range md.Undecoded() {
		unknown = append(unknown, k.String())
	}
	sort.Strings(unknown)
	return &c, unknown, nil
}

// lock takes the apply lock, giving up when ctx is done.
func (m *Manager) lock(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case m.applyLock <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Manager) unlock() { <-m.applyLock }

// OnReload registers fn to be called, in registration order, whenever a reload
// has something to report: a new config was applied or a changed file failed to
// load. A no-op edit, an unchanged hash and a repeated bad file are not
// reported. fn runs while the Manager holds its apply lock, so it must be
// quick, must not block, and must not call Update, ReplaceRaw or Reload (Read,
// ActiveETag and Path are fine).
func (m *Manager) OnReload(fn func(ReloadEvent)) {
	m.hooksMu.Lock()
	defer m.hooksMu.Unlock()
	m.hooks = append(m.hooks, fn)
}

// Update edits the file with EditFile and then applies the written bytes (see
// EditFile for ifMatch and the error values). A no-op edit writes, applies and
// reports nothing. A caller waiting behind another writer stops waiting when
// ctx is done.
func (m *Manager) Update(ctx context.Context, ifMatch string, fn func(doc *Config) error) (EditResult, error) {
	if err := m.lock(ctx); err != nil {
		return EditResult{}, err
	}
	defer m.unlock()
	res, err := EditFile(ctx, m.path, ifMatch, fn)
	if err != nil {
		return res, err
	}
	if res.Changed {
		_, _, _ = m.applyLocked(res.After, "api")
	}
	return res, nil
}

// ReplaceRaw stores raw byte for byte with WriteRawFile and applies it.
func (m *Manager) ReplaceRaw(ctx context.Context, ifMatch string, raw []byte) (EditResult, error) {
	if err := m.lock(ctx); err != nil {
		return EditResult{}, err
	}
	defer m.unlock()
	res, err := WriteRawFile(ctx, m.path, ifMatch, raw)
	if err != nil {
		return res, err
	}
	if res.Changed {
		_, _, _ = m.applyLocked(res.After, "api")
	}
	return res, nil
}

// Reload reads the file and applies it unless its content is what is already
// applied, or the same content that already failed to load. changed reports
// whether something new was applied or reported. A file that fails to load
// returns (nil, true, err) once and keeps the previous config in force.
func (m *Manager) Reload() (c *Config, changed bool, err error) {
	_ = m.lock(context.Background()) // cannot fail: the context never ends
	defer m.unlock()
	raw, err := os.ReadFile(m.path)
	if err != nil {
		m.log.Warn("config reload failed; keeping previous config", "error", err)
		return nil, false, fmt.Errorf("read config: %w", err)
	}
	return m.applyLocked(raw, "file")
}

// Run watches the file and reloads it on change until ctx is done. It returns
// an error only if the watcher cannot be started; API writes do not depend on
// it.
func (m *Manager) Run(ctx context.Context) error { return m.run(ctx, nil) }

func (m *Manager) run(ctx context.Context, ready func()) error {
	return watchFile(ctx, m.path, m.log, func() { _, _, _ = m.Reload() }, func() {
		// An edit made before the watcher was registered would otherwise wait
		// for the next change; the hash check makes this free when nothing differs.
		_, _, _ = m.Reload()
		if ready != nil {
			ready()
		}
	})
}

// applyLocked makes raw the config in force. The caller holds the apply lock.
func (m *Manager) applyLocked(raw []byte, source string) (*Config, bool, error) {
	h := ETagOf(raw)
	if h == m.lastApplied {
		m.lastBadHash = "" // the file is back to what is in force
		return m.store.Current(), false, nil
	}
	if h == m.lastBadHash {
		return m.store.Current(), false, nil
	}
	c, err := Parse(raw)
	if err != nil {
		m.lastBadHash = h
		m.log.Warn("config reload failed; keeping previous config", "error", ScrubError(err), "source", source)
		m.fire(ReloadEvent{Err: err, ETag: h, Source: source})
		return nil, true, err
	}
	m.store.Swap(c)
	m.lastApplied, m.lastBadHash = h, ""
	m.active.Store(h)
	m.log.Info("config reloaded", "path", m.path, "source", source)
	m.fire(ReloadEvent{Config: c, ETag: h, Source: source})
	return c, true, nil
}

func (m *Manager) fire(ev ReloadEvent) {
	m.hooksMu.RLock()
	hooks := append([]func(ReloadEvent){}, m.hooks...)
	m.hooksMu.RUnlock()
	for _, fn := range hooks {
		fn(ev)
	}
}
