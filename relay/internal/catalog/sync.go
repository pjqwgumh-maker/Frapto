// SPDX-License-Identifier: Apache-2.0
package catalog

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

// listTimeout bounds one provider's model listing.
const listTimeout = 30 * time.Second

// SyncedModel is one model a provider reported, with catalog data if known.
type SyncedModel struct {
	Provider, Model string
	SyncedAt        time.Time
	Info            ModelInfo
	Known           bool
}

// Syncer fetches each provider's model list and stores it.
type Syncer struct {
	st  *store.Store
	rec *store.Recorder
	reg *chat.Registry
	res *secrets.Resolver
	cat *Catalog
	log *slog.Logger
	// Disabled, when set, reports whether the operator disabled the key with
	// this secret reference. A disabled key is never used for a listing.
	Disabled func(ref string) bool
}

// NewSyncer returns a Syncer that reads from st. Writes go to st directly
// unless UseRecorder is called.
func NewSyncer(st *store.Store, reg *chat.Registry, res *secrets.Resolver, cat *Catalog, log *slog.Logger) *Syncer {
	if log == nil {
		log = slog.Default()
	}
	return &Syncer{st: st, reg: reg, res: res, cat: cat, log: log}
}

// UseRecorder routes writes through rec's single writer goroutine (non-blocking).
func (s *Syncer) UseRecorder(rec *store.Recorder) { s.rec = rec }

// SyncAll lists the models of every provider in c and stores them. A provider
// whose adapter cannot list models, whose key cannot be resolved, or whose
// listing fails is skipped with a warning. Only a done ctx is an error.
func (s *Syncer) SyncAll(ctx context.Context, c *config.Config) error {
	for i := range c.Providers {
		if err := ctx.Err(); err != nil {
			return err
		}
		p := &c.Providers[i]
		ad, ok := s.reg.For(p.Type)
		if !ok {
			continue
		}
		lister, ok := ad.(chat.ModelLister)
		if !ok {
			continue
		}
		key, ok := s.key(p)
		if !ok {
			s.log.Warn("model sync skipped: no usable key", "provider", p.ID)
			continue
		}
		p, err := chat.ResolveHeaders(s.res, p)
		if err != nil {
			s.log.Warn("model sync skipped: a header secret could not be resolved", "provider", c.Providers[i].ID)
			continue
		}
		lctx, cancel := context.WithTimeout(ctx, listTimeout)
		models, err := lister.ListModels(lctx, p, key)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			attrs := []any{"provider", p.ID}
			var ue *chat.UpstreamError
			if errors.As(err, &ue) {
				attrs = append(attrs, "class", string(ue.Class), "status", ue.Status)
			}
			s.log.Warn("model sync failed", attrs...)
			continue
		}
		pm := store.ProviderModels{Provider: p.ID, ProviderType: p.Type, Models: models, SyncedAt: time.Now().UTC()}
		if s.rec != nil {
			s.rec.ReplaceModels(pm)
			continue
		}
		if err := s.st.ReplaceModels(ctx, pm); err != nil {
			s.log.Warn("store synced models failed", "provider", p.ID, "error", err)
		}
	}
	return nil
}

// key returns the provider's first resolvable key that is not disabled, or an empty Secret for a
// keyless provider.
func (s *Syncer) key(p *config.Provider) (secrets.Secret, bool) {
	if len(p.Keys) == 0 {
		return secrets.Secret{}, true
	}
	for _, ref := range p.Keys {
		if s.Disabled != nil && s.Disabled(ref) {
			continue
		}
		pr, err := secrets.ParseRef(ref)
		if err != nil {
			continue
		}
		if k, err := s.res.Resolve(pr); err == nil {
			return k, true
		}
	}
	return secrets.Secret{}, false
}

// Models returns the stored synced models with their catalog data.
func (s *Syncer) Models(ctx context.Context) ([]SyncedModel, error) {
	rows, err := s.st.ListModels(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]SyncedModel, 0, len(rows))
	for _, r := range rows {
		info, known := s.cat.Lookup(r.ProviderType, r.Model)
		out = append(out, SyncedModel{Provider: r.Provider, Model: r.Model, SyncedAt: r.SyncedAt, Info: info, Known: known})
	}
	return out, nil
}
