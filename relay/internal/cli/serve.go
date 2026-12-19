// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/catalog"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/cost"
	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/events"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/jobs"
	"github.com/pjqwgumh-maker/frapto/relay/internal/media"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/server"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
	"github.com/pjqwgumh-maker/frapto/relay/internal/version"
)

const (
	shutdownTimeout = 10 * time.Second
	retention       = 30 * 24 * time.Hour // requests / attempts
	pruneInterval   = 24 * time.Hour
	syncInterval    = 6 * time.Hour // model sync
)

// jobSleep is the wait between video job polls; nil means real time (5 s
// first, then doubling; spec §5.9). Tests replace it to finish jobs quickly.
var jobSleep func(ctx context.Context, d time.Duration) error

// ServeOptions configures RunServe.
type ServeOptions struct {
	Dirs       paths.Dirs
	ConfigPath string                // defaults to Dirs.ConfigFile()
	Listen     string                // overrides server.listen in the config
	Ready      chan<- discovery.Info // receives the discovery info once serving
	// Reload, when it receives, makes the relay re-read its token from
	// relay.json (serve wires SIGHUP to it; see `token rotate`).
	Reload <-chan struct{}
}

// forceFileBackend interprets FRAPTO_SECRETS_BACKEND: "file" keeps secrets in
// secrets.toml and never uses the OS keychain (tests, headless hosts); unset,
// "auto" and "keychain" behave as always (keychain first, file as fallback).
func forceFileBackend(v string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "", "auto", "keychain":
		return false, nil
	case "file":
		return true, nil
	}
	return false, errors.New("FRAPTO_SECRETS_BACKEND must be auto, keychain or file")
}

// RunServe runs the relay until ctx is done, then shuts down gracefully,
// removes relay.json and releases the instance lock.
func RunServe(ctx context.Context, o ServeOptions) error {
	log := slog.Default()
	if err := o.Dirs.Ensure(); err != nil {
		return fmt.Errorf("create directories: %w", err)
	}
	cfgPath := o.ConfigPath
	if cfgPath == "" {
		cfgPath = o.Dirs.ConfigFile()
	}
	if err := ensureConfig(cfgPath); err != nil {
		return err
	}
	cfg, cfgETag, err := config.LoadWithETag(cfgPath)
	if err != nil {
		return err
	}

	forceFile, err := forceFileBackend(os.Getenv("FRAPTO_SECRETS_BACKEND"))
	if err != nil {
		return err
	}

	if forceFile {
		log.Warn("FRAPTO_SECRETS_BACKEND=file: keychain: keys are read from and stored in secrets.toml (plaintext, mode 0600); keys added with the CLI go to the OS keychain and are not visible to this relay")
	}

	lock, err := discovery.AcquireLock(o.Dirs.LockFile())
	if err != nil {
		return err
	}
	defer func() { _ = lock.Release() }()

	addr := o.Listen
	if addr == "" {
		addr = cfg.Server.Listen
	}
	ln, err := discovery.Listen(addr)
	if err != nil {
		return err
	}
	token, err := discovery.NewToken()
	if err != nil {
		_ = ln.Close()
		return err
	}

	db, err := store.Open(filepath.Join(o.Dirs.Data, "relay.db"))
	if err != nil {
		_ = ln.Close()
		return err
	}
	// Close order on exit: Recorder drains into the Store, then the Store closes.
	recorder := store.NewRecorder(db, log)
	defer func() {
		_ = recorder.Close()
		_ = db.Close()
	}()
	recorder.Prune(retention)

	cfgStore := config.NewStore(cfg)
	cfgMgr := config.NewManager(cfgPath, cfgStore, cfgETag, log)
	tracker := health.NewTracker(cfg.Policy, nil)
	breaker := health.NewBreaker(cfg.Policy, nil)
	cfgMgr.OnReload(func(ev config.ReloadEvent) {
		if ev.Err != nil {
			return
		}
		tracker.SetPolicy(ev.Config.Policy)
		breaker.SetPolicy(ev.Config.Policy)
		tracker.ResetInvalid()
	})
	// The event hub feeds /admin/v1/events. Requests are announced from the
	// Recorder's writer goroutine after their row is stored, config reloads
	// from the Manager, jobs through a non-blocking bridge, and key and
	// breaker changes by a monitor that polls the Tracker and the Breaker;
	// nothing is hooked into the request path.
	hub := events.NewHub(events.Options{})
	defer hub.Close()
	monitor := server.NewHealthMonitor(cfgStore, tracker, breaker, hub, 0)
	cfgMgr.OnReload(func(ev config.ReloadEvent) {
		if ev.Err == nil {
			monitor.Poke() // keys and targets may have come or gone
		}
	})
	resolver := &secrets.Resolver{SecretsFile: o.Dirs.SecretsFile(), ForceFile: forceFile}
	disabledRefs, err := db.ListDisabledKeys(ctx)
	if err != nil {
		_ = ln.Close()
		return fmt.Errorf("load disabled keys: %w", err)
	}
	tracker.SetDisabledAll(disabledRefs)
	reg := builtin.NewRegistry(cfg.Policy)
	cat := catalog.Embedded()
	rt := router.New(cfgStore, reg, resolver, tracker, log, breaker)
	rt.SetCatalog(cat)
	mediaStore, err := media.Open(filepath.Join(o.Dirs.Data, "media"))
	if err != nil {
		_ = ln.Close()
		return err
	}
	bridge := server.NewEventBridge(hub, mediaStore, log)
	recorder.SetObserver(bridge.RequestRecorded)
	cfgMgr.OnReload(bridge.ConfigReloaded)
	toolReg := builtin.NewToolRegistry(cfg.Policy)
	rt.SetTools(toolReg, cost.NewLedger(db, nil))
	// Close order on exit (defers run last-in first): the job manager stops its
	// pollers before the Recorder drains and the database closes, because
	// pollers write job state. Unfinished jobs resume at the next start.
	jobMgr := jobs.NewManager(jobs.Options{
		Router: rt, Store: db, Media: mediaStore, Tools: toolReg, Secrets: resolver, Config: cfgStore, Log: log, Sleep: jobSleep, OnUpdate: bridge.JobUpdated,
	})
	defer func() { _ = jobMgr.Close() }()
	if err := jobMgr.Start(ctx); err != nil {
		_ = ln.Close()
		return fmt.Errorf("start job manager: %w", err)
	}
	syncer := catalog.NewSyncer(db, reg, resolver, cat, log)
	syncer.UseRecorder(recorder)
	syncer.Disabled = tracker.Disabled
	// Provider-wide probes (the :test endpoint of a provider) skip the keys the
	// operator disabled, as requests do.
	prober := probe.NewProber(reg, resolver)
	prober.Disabled = tracker.Disabled
	var curToken atomic.Pointer[string]
	curToken.Store(&token)
	port := ln.Addr().(*net.TCPAddr).Port
	startedAt := time.Now().UTC()
	srv := &http.Server{
		Handler: server.New(server.Options{
			TokenSource: func() string { return *curToken.Load() }, Port: port, Store: cfgStore, Router: rt, Log: log,
			Recorder: recorder, Models: syncer, Catalog: cat, DB: db, Tracker: tracker, Breaker: breaker, Syncer: syncer,
			Media: mediaStore, Jobs: jobMgr, Config: cfgMgr, Probe: prober, Secrets: resolver,
			StartedAt: startedAt, Mode: "daemon", Events: hub, Subscribers: hub.Subscribers, Monitor: monitor,
		}),
		ReadHeaderTimeout: 10 * time.Second,
		// No WriteTimeout: streaming responses can be long.
	}

	info := discovery.Info{
		Version:      1,
		PID:          os.Getpid(),
		BaseURL:      "http://" + ln.Addr().String(),
		Token:        token,
		RelayVersion: version.Version,
		Mode:         "daemon",
		StartedAt:    startedAt,
	}
	// A stale relay.json from a crashed relay is simply overwritten.
	if err := discovery.Write(o.Dirs.DiscoveryFile(), info); err != nil {
		_ = ln.Close()
		return err
	}
	defer func() { _ = os.Remove(o.Dirs.DiscoveryFile()) }()

	watchCtx, stopWatch := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if err := cfgMgr.Run(watchCtx); err != nil {
			log.Warn("config hot reload disabled", "error", err)
		}
	}()
	defer func() { stopWatch(); wg.Wait() }()

	// The first tick is the baseline: only changes after it are announced.
	monitor.Tick()
	wg.Add(2)
	go func() { defer wg.Done(); bridge.Run(watchCtx) }()
	go func() { defer wg.Done(); monitor.Run(watchCtx) }()

	wg.Add(1)
	go func() {
		defer wg.Done()
		t := time.NewTicker(pruneInterval)
		defer t.Stop()
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-t.C:
				recorder.Prune(retention)
			}
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		t := time.NewTicker(syncInterval)
		defer t.Stop()
		for {
			_ = syncer.SyncAll(watchCtx, cfgStore.Current())
			select {
			case <-watchCtx.Done():
				return
			case <-t.C:
			}
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-watchCtx.Done():
				return
			case <-o.Reload:
				got, err := discovery.Read(o.Dirs.DiscoveryFile())
				if err != nil || !strings.HasPrefix(got.Token, "frl_") {
					log.Warn("token reload failed; keeping the current token")
					continue
				}
				curToken.Store(&got.Token)
				// Sockets authenticated with the old token must not outlive it.
				hub.CloseAll("token rotated")
				log.Info("token reloaded")
			}
		}
	}()

	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()
	log.Info("frapto-relay serving", "base_url", info.BaseURL, "version", version.Version)

	if o.Ready != nil {
		select {
		case o.Ready <- info:
		case <-ctx.Done():
		}
	}

	select {
	case err := <-serveErr:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
	}
	// Event sockets are hijacked connections, which Shutdown does not wait for
	// or close: end them first, with a proper close frame.
	hub.Close()
	shutCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(shutCtx); err != nil {
		_ = srv.Close()
		log.Warn("graceful shutdown incomplete", "error", err)
	}
	if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("serve: %w", err)
	}
	log.Info("frapto-relay stopped")
	return nil
}

// ensureConfig creates a minimal config (version = 1 only) if none exists.
func ensureConfig(path string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("create config: %w", err)
	}
	if _, err := f.WriteString("version = 1\n"); err != nil {
		_ = f.Close()
		return fmt.Errorf("write config: %w", err)
	}
	return f.Close()
}

func newServeCmd() *cobra.Command {
	var o ServeOptions
	cmd := &cobra.Command{
		Use:   "serve",
		Short: "Run the relay in the foreground",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			o.Dirs = d
			if jsonOut(cmd) {
				slog.SetDefault(slog.New(slog.NewJSONHandler(cmd.ErrOrStderr(), nil)))
			}
			ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			o.Reload = notifyReload(ctx)
			return RunServe(ctx, o)
		},
	}
	cmd.Flags().StringVar(&o.Listen, "listen", "", "listen address (default from config, 127.0.0.1:4141)")
	cmd.Flags().StringVar(&o.ConfigPath, "config", "", "config file path")
	return cmd
}
