// SPDX-License-Identifier: Apache-2.0

package config

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

type eventLog struct {
	mu  sync.Mutex
	evs []ReloadEvent
}

func (l *eventLog) record(ev ReloadEvent) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.evs = append(l.evs, ev)
}

func (l *eventLog) all() []ReloadEvent {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]ReloadEvent(nil), l.evs...)
}

func (l *eventLog) count() int { return len(l.all()) }

type managerFixture struct {
	path  string
	mgr   *Manager
	store *Store
	log   *eventLog
}

func newManagerFixture(t *testing.T, initial string) *managerFixture {
	t.Helper()
	path := writeConfig(t, initial)
	c, etag, err := LoadWithETag(path)
	require.NoError(t, err)
	store := NewStore(c)
	m := NewManager(path, store, etag, slog.New(slog.DiscardHandler))
	f := &managerFixture{path: path, mgr: m, store: store, log: &eventLog{}}
	m.OnReload(f.log.record)
	return f
}

// run starts the file watcher and waits until it is registered.
func (f *managerFixture) run(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan struct{})
	done := make(chan error, 1)
	go func() { done <- f.mgr.run(ctx, func() { close(ready) }) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			require.NoError(t, err)
		case <-time.After(2 * time.Second):
			t.Error("Run did not return after ctx cancel")
		}
	})
	select {
	case <-ready:
	case <-time.After(2 * time.Second):
		t.Fatal("watcher did not become ready")
	}
}

const settle = 3 * reloadDebounce

func TestLoadWithETag(t *testing.T) {
	path := writeConfig(t, commentedConfig)
	c, etag, err := LoadWithETag(path)
	require.NoError(t, err)
	require.Equal(t, ETagOf([]byte(commentedConfig)), etag)
	require.Equal(t, "127.0.0.1:4141", c.Server.Listen, "defaults are applied")

	_, _, err = LoadWithETag(filepath.Join(t.TempDir(), "missing.toml"))
	require.Error(t, err)
}

func TestManagerApplyThenWatcherDoesNotReloadTwice(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	f.run(t)

	res, err := f.mgr.Update(context.Background(), ETagOf([]byte(baseConfig)), addFake("extra"))
	require.NoError(t, err)
	require.True(t, res.Changed)
	applied := f.store.Current()
	_, ok := applied.Provider("extra")
	require.True(t, ok, "the write is visible as soon as Update returns")
	require.Equal(t, res.ETag, f.mgr.ActiveETag())

	time.Sleep(settle) // fsnotify fires for our own rename; it must be a no-op
	evs := f.log.all()
	require.Len(t, evs, 1)
	require.Equal(t, "api", evs[0].Source)
	require.NoError(t, evs[0].Err)
	require.Equal(t, res.ETag, evs[0].ETag)
	require.Same(t, applied, f.store.Current(), "the watcher must not swap the config a second time")
}

func TestManagerAppliesWithoutWatcher(t *testing.T) {
	f := newManagerFixture(t, baseConfig) // Run is never called
	_, err := f.mgr.Update(context.Background(), "", addFake("extra"))
	require.NoError(t, err)
	_, ok := f.store.Current().Provider("extra")
	require.True(t, ok)
	require.Equal(t, 1, f.log.count())

	raw := commentedConfig
	res, err := f.mgr.ReplaceRaw(context.Background(), "", []byte(raw))
	require.NoError(t, err)
	_, ok = f.store.Current().Route("old")
	require.True(t, ok)
	require.Equal(t, res.ETag, f.mgr.ActiveETag())
	require.Equal(t, 2, f.log.count())
	require.Equal(t, "api", f.log.all()[1].Source)
}

func TestManagerNoopUpdateFiresNothing(t *testing.T) {
	f := newManagerFixture(t, commentedConfig)
	before := f.store.Current()
	res, err := f.mgr.Update(context.Background(), "", func(*Config) error { return nil })
	require.NoError(t, err)
	require.False(t, res.Changed)
	require.Same(t, before, f.store.Current())
	require.Zero(t, f.log.count())
}

func TestManagerRejectedUpdateChangesNothing(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	before := f.store.Current()
	_, err := f.mgr.Update(context.Background(), "", addFake("mock"))
	require.Error(t, err)
	require.Same(t, before, f.store.Current())
	require.Zero(t, f.log.count())
	require.Equal(t, baseConfig, readFile(t, f.path))
}

func TestManagerReloadSkipsSameHash(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	before := f.store.Current()

	c, changed, err := f.mgr.Reload()
	require.NoError(t, err)
	require.False(t, changed)
	require.Same(t, before, c)

	// Touching the file without changing its bytes is not a reload either.
	require.NoError(t, os.WriteFile(f.path, []byte(baseConfig), 0o600))
	_, changed, err = f.mgr.Reload()
	require.NoError(t, err)
	require.False(t, changed)
	require.Zero(t, f.log.count())

	// A real edit is applied once, then skipped.
	require.NoError(t, os.WriteFile(f.path, []byte(newRouteConfig), 0o600))
	c, changed, err = f.mgr.Reload()
	require.NoError(t, err)
	require.True(t, changed)
	_, ok := c.Route("new")
	require.True(t, ok)
	_, changed, err = f.mgr.Reload()
	require.NoError(t, err)
	require.False(t, changed)
	evs := f.log.all()
	require.Len(t, evs, 1)
	require.Equal(t, "file", evs[0].Source)
	require.Equal(t, ETagOf([]byte(newRouteConfig)), f.mgr.ActiveETag())
}

func TestManagerReloadInvalidKeepsOld(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	f.run(t)
	before := f.store.Current()
	startETag := f.mgr.ActiveETag()

	require.NoError(t, os.WriteFile(f.path, []byte("version = "), 0o600))
	require.Eventually(t, func() bool { return f.log.count() == 1 }, 3*time.Second, 20*time.Millisecond)
	ev := f.log.all()[0]
	require.Error(t, ev.Err)
	require.Nil(t, ev.Config)
	require.Equal(t, "file", ev.Source)
	require.Same(t, before, f.store.Current())
	require.Equal(t, startETag, f.mgr.ActiveETag(), "the active tag stays on the config in memory")

	// The same invalid bytes again are not announced again.
	require.NoError(t, os.WriteFile(f.path, []byte("version = "), 0o600))
	time.Sleep(settle)
	_, changed, err := f.mgr.Reload()
	require.NoError(t, err)
	require.False(t, changed)
	require.Equal(t, 1, f.log.count())

	// Going back to the applied bytes and breaking the file again is news.
	require.NoError(t, os.WriteFile(f.path, []byte(baseConfig), 0o600))
	time.Sleep(settle)
	require.Equal(t, 1, f.log.count(), "reverting to the active config needs no reload")
	require.NoError(t, os.WriteFile(f.path, []byte("version = "), 0o600))
	require.Eventually(t, func() bool { return f.log.count() == 2 }, 3*time.Second, 20*time.Millisecond)

	// A fixed file applies.
	require.NoError(t, os.WriteFile(f.path, []byte(newRouteConfig), 0o600))
	require.Eventually(t, func() bool { return f.log.count() == 3 }, 3*time.Second, 20*time.Millisecond)
	require.NoError(t, f.log.all()[2].Err)
	_, ok := f.store.Current().Route("new")
	require.True(t, ok)
}

func TestManagerReloadInvalidSemanticsKeepsOld(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	before := f.store.Current()
	require.NoError(t, os.WriteFile(f.path, []byte(baseConfig+"\n[defaults]\nchat = \"nope\"\n"), 0o600))
	_, changed, err := f.mgr.Reload()
	require.Error(t, err)
	require.True(t, changed)
	require.Same(t, before, f.store.Current())
	require.Equal(t, 1, f.log.count())
	require.Error(t, f.log.all()[0].Err)
}

func TestManagerExternalEditThenUpdateNeedsFreshETag(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	stale := f.mgr.ActiveETag()

	require.NoError(t, os.WriteFile(f.path, []byte(newRouteConfig), 0o600)) // hand edit
	_, err := f.mgr.Update(context.Background(), stale, addFake("extra"))
	require.ErrorIs(t, err, ErrPreconditionFailed)
	require.Equal(t, newRouteConfig, readFile(t, f.path))

	snap, err := f.mgr.Read()
	require.NoError(t, err)
	require.Equal(t, ETagOf([]byte(newRouteConfig)), snap.ETag)
	res, err := f.mgr.Update(context.Background(), snap.ETag, addFake("extra"))
	require.NoError(t, err)

	// The update was built on the hand edit, so both are in memory and on disk.
	cur := f.store.Current()
	_, ok := cur.Route("new")
	require.True(t, ok)
	_, ok = cur.Provider("extra")
	require.True(t, ok)
	require.Equal(t, res.ETag, f.mgr.ActiveETag())
}

func TestManagerReadSnapshot(t *testing.T) {
	f := newManagerFixture(t, commentedConfig)
	snap, err := f.mgr.Read()
	require.NoError(t, err)
	require.Equal(t, commentedConfig, string(snap.Raw))
	require.Equal(t, ETagOf(snap.Raw), snap.ETag)
	require.NoError(t, snap.ParseErr)
	require.NotNil(t, snap.Doc)
	require.Equal(t, 1, snap.Doc.Version)
	require.Empty(t, snap.Doc.Server.Listen, "the document carries no defaults")
	require.Zero(t, snap.Doc.Policy.TTFTTimeout.Duration)

	require.NoError(t, os.WriteFile(f.path, []byte("version = "), 0o600))
	snap, err = f.mgr.Read()
	require.NoError(t, err)
	require.Error(t, snap.ParseErr)
	require.Nil(t, snap.Doc)
	require.Equal(t, "version = ", string(snap.Raw))
	require.NotEqual(t, f.mgr.ActiveETag(), snap.ETag)

	require.NoError(t, os.Remove(f.path))
	_, err = f.mgr.Read()
	require.Error(t, err)
	require.Equal(t, f.path, f.mgr.Path())
}

func TestManagerHooksAllCalled(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	second := &eventLog{}
	f.mgr.OnReload(second.record)
	_, err := f.mgr.Update(context.Background(), "", addFake("extra"))
	require.NoError(t, err)
	require.Equal(t, 1, f.log.count())
	require.Equal(t, 1, second.count())
	ev := second.all()[0]
	require.NotNil(t, ev.Config)
	_, ok := ev.Config.Provider("extra")
	require.True(t, ok)
	require.Equal(t, 1, ev.Config.Version)
}

func TestManagerConcurrentUpdatesAndReloads(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	f.run(t)
	const n = 10
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := f.mgr.Update(context.Background(), "", addFake("p"+string(rune('a'+i))))
			require.NoError(t, err)
		}()
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, err := f.mgr.Reload()
			require.NoError(t, err)
		}()
	}
	wg.Wait()
	time.Sleep(settle)
	cur := f.store.Current()
	for i := range n {
		_, ok := cur.Provider("p" + string(rune('a'+i)))
		require.True(t, ok)
	}
	require.Equal(t, ETagOf([]byte(readFile(t, f.path))), f.mgr.ActiveETag())
}

func TestManagerHookMayReadAndQueryETag(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	var gotETag string
	var gotSnap Snapshot
	var readErr error
	f.mgr.OnReload(func(ev ReloadEvent) {
		gotETag = f.mgr.ActiveETag()
		gotSnap, readErr = f.mgr.Read()
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, err := f.mgr.Update(context.Background(), "", addFake("extra"))
		require.NoError(t, err)
	}()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("a hook calling Read / ActiveETag deadlocked the Manager")
	}
	require.NoError(t, readErr)
	require.Equal(t, gotSnap.ETag, gotETag)
	require.Equal(t, f.mgr.ActiveETag(), gotETag)
}

func TestManagerWriterWaitingOnTheApplyLockHonoursCancel(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	f.mgr.OnReload(func(ReloadEvent) {
		once.Do(func() { close(entered) })
		<-release
	})
	first := make(chan error, 1)
	go func() {
		_, err := f.mgr.Update(context.Background(), "", addFake("one"))
		first <- err
	}()
	<-entered // the first writer is inside its hook, holding the apply lock

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := f.mgr.Update(ctx, "", addFake("two"))
	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.Less(t, time.Since(start), 2*time.Second)
	_, err = f.mgr.ReplaceRaw(ctx, "", []byte(newRouteConfig))
	require.ErrorIs(t, err, context.DeadlineExceeded)

	close(release)
	require.NoError(t, <-first)
	cur, err := Load(f.path)
	require.NoError(t, err)
	_, ok := cur.Provider("two")
	require.False(t, ok, "the cancelled writer must not have written")
}

func TestManagerRunAppliesAnEditMadeBeforeTheWatcherStarted(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	require.NoError(t, os.WriteFile(f.path, []byte(newRouteConfig), 0o600))
	f.run(t) // run returns the control once the watcher is ready and the catch-up reload has run
	_, ok := f.store.Current().Route("new")
	require.True(t, ok)
	require.Equal(t, 1, f.log.count())
	require.Equal(t, "file", f.log.all()[0].Source)
}

func TestManagerUnchangedUpdateDoesNotApply(t *testing.T) {
	f := newManagerFixture(t, baseConfig)
	before := f.store.Current()
	require.NoError(t, os.WriteFile(f.path, []byte(newRouteConfig), 0o600)) // pending hand edit
	snap, err := f.mgr.Read()
	require.NoError(t, err)
	res, err := f.mgr.Update(context.Background(), snap.ETag, func(*Config) error { return nil })
	require.NoError(t, err)
	require.False(t, res.Changed)
	require.Same(t, before, f.store.Current(), "a no-op Update leaves applying to the watcher")
	require.Zero(t, f.log.count())

	res, err = f.mgr.ReplaceRaw(context.Background(), snap.ETag, snap.Raw)
	require.NoError(t, err)
	require.False(t, res.Changed)
	require.Same(t, before, f.store.Current())
}

func TestDecodeDocument(t *testing.T) {
	doc, unknown, err := DecodeDocument([]byte("version = 1\n[[providers]]\nid = \"a\"\ntype = \"fake\"\n"))
	require.NoError(t, err)
	require.Empty(t, unknown)
	require.Equal(t, "a", doc.Providers[0].ID)
	require.Empty(t, doc.Providers[0].Category, "no defaults applied")

	doc, unknown, err = DecodeDocument([]byte("version = 1\nzeta = 1\n[alpha]\nx = 1\n"))
	require.NoError(t, err)
	require.NotNil(t, doc)
	require.Equal(t, []string{"alpha", "alpha.x", "zeta"}, unknown)

	doc, _, err = DecodeDocument([]byte("version = 1\nkey = \"sk-live-ABCDEFGHIJKLMNOP\n"))
	require.ErrorIs(t, err, ErrUnreadableDocument)
	require.Nil(t, doc)
	require.NotContains(t, err.Error(), "ABCDEFGHIJKLMNOP")
}
