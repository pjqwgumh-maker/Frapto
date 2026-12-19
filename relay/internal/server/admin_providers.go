// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// maxProviderBody bounds /providers request bodies (64 KiB).
const maxProviderBody = 64 << 10

func (s *server) providerRoutes(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(noStore)
		r.Get("/admin/v1/providers", s.listProviders)
		r.Post("/admin/v1/providers", s.createProvider)
		r.Get("/admin/v1/providers/{id}", s.getProvider)
		r.Put("/admin/v1/providers/{id}", s.updateProvider)
		r.Delete("/admin/v1/providers/{id}", s.deleteProvider)
		r.Post("/admin/v1/providers/{id}:test", s.testProvider)
	})
}

// ---- the views -------------------------------------------------------------

type providerEffective struct {
	Category string `json:"category"`
	BaseURL  string `json:"base_url"`
}

// providerView is a provider as the GUI sees it: the document's own values plus
// what they come to once defaults apply. It is the GUI view of the config (see
// getConfig): exact, except that a key that is not a secret reference, which a
// hand-written file can hold and the API can never save, is the redaction
// marker. Keys and headers are references; no secret value is ever read here.
type providerView struct {
	config.Provider
	Effective providerEffective `json:"effective"`
}

func providerViews(ps []config.Provider) []providerView {
	red := config.RedactKeys(&config.Config{Providers: ps})
	out := make([]providerView, 0, len(ps))
	if red == nil {
		return out
	}
	for _, p := range red.Providers {
		c := &config.Config{Providers: []config.Provider{p}}
		c.ApplyDefaults()
		out = append(out, providerView{Provider: p, Effective: providerEffective{c.Providers[0].Category, c.Providers[0].BaseURL}})
	}
	return out
}

// providerBody is a provider in a request. The GUI may send back what it got,
// so the effective member is accepted and ignored.
type providerBody struct {
	config.Provider
	Effective json.RawMessage `json:"effective,omitempty"`
}

type providerResponse struct {
	Provider providerView     `json:"provider"`
	ETag     string           `json:"etag"`
	Warnings []config.Problem `json:"warnings"`
}

// pathParam returns a URL parameter, unescaped when chi matched the raw path.
func pathParam(r *http.Request, name string) string {
	v := chi.URLParam(r, name)
	if r.URL.RawPath != "" {
		if u, err := url.PathUnescape(v); err == nil {
			return u
		}
	}
	return v
}

func notFound(w http.ResponseWriter, what string) {
	writeError(w, http.StatusNotFound, apiError{Type: "not_found", Message: "no such " + what})
}

// ---- reads -----------------------------------------------------------------

// readProviders reads the config document the providers are listed from.
func (s *server) readProviders(w http.ResponseWriter) (disk, bool) {
	m := s.configManager(w)
	if m == nil {
		return disk{}, false
	}
	d, err := s.readDisk(m)
	if err != nil {
		s.internalError(w, "read config failed", err)
		return disk{}, false
	}
	if d.doc == nil {
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", append(d.problems(),
			config.Problem{Message: "the config file on disk cannot be decoded as a document; replace it with a PUT of application/toml"}))
		return disk{}, false
	}
	return d, true
}

func (s *server) listProviders(w http.ResponseWriter, _ *http.Request) {
	d, ok := s.readProviders(w)
	if !ok {
		return
	}
	setETag(w, d.snap.ETag)
	writeJSON(w, http.StatusOK, map[string]any{"providers": providerViews(d.doc.Providers), "etag": d.snap.ETag})
}

func (s *server) getProvider(w http.ResponseWriter, r *http.Request) {
	d, ok := s.readProviders(w)
	if !ok {
		return
	}
	p, found := d.doc.Provider(pathParam(r, "id"))
	if !found {
		notFound(w, "provider")
		return
	}
	setETag(w, d.snap.ETag)
	writeJSON(w, http.StatusOK, providerResponse{Provider: providerViews([]config.Provider{*p})[0], ETag: d.snap.ETag, Warnings: []config.Problem{}})
}

// ---- writes ----------------------------------------------------------------

// Errors a change can return from inside the config lock.
var (
	errChangeNotFound = errors.New("not found")
	errChangeExists   = errors.New("already exists")
)

type problemsError struct{ problems []config.Problem }

func (e *problemsError) Error() string { return "the change has problems" }

type inUseError struct{ routes, aliases []string }

func (e *inUseError) Error() string { return "in use" }

func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// cloneConfig returns a deep copy of c.
func cloneConfig(c *config.Config) (*config.Config, error) {
	b, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	var out config.Config
	if err := json.Unmarshal(b, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// optionalIfMatch reads If-Match for a write that does not require it: absent
// means no precondition, present must be one strong ETag (else 428, as for
// PUT /config). ok is false when it has answered.
func optionalIfMatch(w http.ResponseWriter, r *http.Request) (tag string, ok bool) {
	tag, present, err := ifMatchOf(r)
	if err != nil {
		writeError(w, http.StatusPreconditionRequired, apiError{Type: "precondition_required",
			Message: "If-Match, when given, must be one strong ETag (not * and not a weak ETag)"})
		return "", false
	}
	if !present {
		return config.NoPrecondition, true
	}
	return tag, true
}

// applyChange is how the provider and route endpoints write the config: one
// read-modify-write under the Manager's lock. change edits a copy of the
// document the file holds at that moment, so a concurrent writer is never
// overwritten; the result then goes through config.Evaluate against the
// document as it was, so a change made here meets the same rules as one from
// PUT /config or an AI proposal (the naming rule for names that are new,
// credentials only as references, no new credential-looking literal). Nothing
// is written unless all of that passes. ifMatch is checked under the lock too
// (config.NoPrecondition for none). The verdict is returned for its warnings.
func (s *server) applyChange(ctx context.Context, m *config.Manager, ifMatch string, change func(doc *config.Config) error) (config.EditResult, *config.Verdict, error) {
	var verdict *config.Verdict
	res, err := m.Update(ctx, ifMatch, func(doc *config.Config) error {
		next, err := cloneConfig(doc)
		if err != nil {
			return err
		}
		if err := change(next); err != nil {
			return err
		}
		body, err := json.Marshal(next)
		if err != nil {
			return err
		}
		v, err := config.Evaluate(doc, config.Proposal{Config: body})
		if err != nil {
			return err
		}
		if !v.Valid {
			return &problemsError{problems: v.Problems}
		}
		verdict = v
		*doc = *v.Doc
		return nil
	})
	return res, verdict, err
}

// writeChangeError maps the errors of applyChange to a response.
func (s *server) writeChangeError(w http.ResponseWriter, what string, err error) {
	var pe *problemsError
	var iu *inUseError
	switch {
	case errors.As(err, &pe):
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", pe.problems)
	case errors.As(err, &iu):
		writeJSON(w, http.StatusConflict, map[string]any{"error": map[string]any{
			"type": "in_use", "message": "the " + what + " is used by routes or aliases; change them first",
			"routes": nonNil(iu.routes), "aliases": nonNil(iu.aliases)}})
	case errors.Is(err, errChangeNotFound):
		notFound(w, what)
	case errors.Is(err, errChangeExists):
		writeError(w, http.StatusConflict, apiError{Type: "already_exists", Message: "a " + what + " with that name already exists"})
	default:
		s.writeConfigError(w, err)
	}
}

// providerWarnings lists the references of p that do not resolve yet. It asks
// Resolver.Has, which never reads a secret value or the OS keychain itself.
func (s *server) providerWarnings(ctx context.Context, p *config.Provider) []config.Problem {
	if s.Secrets == nil {
		return nil
	}
	// Has can block (an environment hook, a keychain write holding the secrets
	// lock); a warning is not worth a hung response, so it is dropped when it
	// takes longer than warnTimeout. At most warnSlots such checks run at once.
	select {
	case warnSlots <- struct{}{}:
	default:
		return nil
	}
	out := make(chan []config.Problem, 1)
	go func() {
		defer func() { <-warnSlots }()
		out <- s.unresolvedRefs(p)
	}()
	t := time.NewTimer(warnTimeout)
	defer t.Stop()
	select {
	case w := <-out:
		return w
	case <-t.C:
	case <-ctx.Done():
	}
	return nil
}

// warnTimeout bounds providerWarnings; a variable so that a test can shorten it.
var warnTimeout = 2 * time.Second

// warnSlots bounds the checks that may be stuck at once.
var warnSlots = make(chan struct{}, 4)

func (s *server) unresolvedRefs(p *config.Provider) []config.Problem {
	const msg = "the secret reference does not resolve yet: nothing is stored under that name, the variable is empty or the file cannot be read"
	var out []config.Problem
	unresolved := func(ref string) bool {
		pr, err := secrets.ParseRef(ref)
		return err == nil && !s.Secrets.Has(pr)
	}
	for i, k := range p.Keys {
		if unresolved(k) {
			out = append(out, config.Problem{Path: fmt.Sprintf("keys[%d]", i), Message: msg, Severity: config.SeverityWarning})
		}
	}
	for _, v := range p.Headers {
		if config.IsSecretRef(v) && unresolved(v) {
			// The header's name is not repeated: it is not known to be harmless.
			out = append(out, config.Problem{Path: "headers", Message: msg, Severity: config.SeverityWarning})
			break
		}
	}
	return out
}

// decodeProvider reads a provider from the request body.
func decodeProvider(w http.ResponseWriter, r *http.Request) (config.Provider, bool) {
	var b providerBody
	if !decodeJSON(w, r, maxProviderBody, &b) {
		return config.Provider{}, false
	}
	return b.Provider, true
}

// providerWritten answers a successful create or update.
func (s *server) providerWritten(ctx context.Context, w http.ResponseWriter, status int, id string, res config.EditResult, v *config.Verdict) {
	out := providerResponse{ETag: res.ETag, Warnings: []config.Problem{}}
	if p, ok := v.Doc.Provider(id); ok {
		out.Provider = providerViews([]config.Provider{*p})[0]
		out.Warnings = append(out.Warnings, s.providerWarnings(ctx, p)...)
	}
	out.Warnings = append(out.Warnings, v.Warnings...)
	setETag(w, res.ETag)
	if status == http.StatusCreated {
		w.Header().Set("Location", "/admin/v1/providers/"+url.PathEscape(id))
	}
	writeJSON(w, status, out)
}

func (s *server) createProvider(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	tag, ok := optionalIfMatch(w, r)
	if !ok {
		return
	}
	prov, ok := decodeProvider(w, r)
	if !ok {
		return
	}
	res, v, err := s.applyChange(r.Context(), m, tag, func(doc *config.Config) error {
		if _, exists := doc.Provider(prov.ID); exists {
			return errChangeExists
		}
		doc.Providers = append(doc.Providers, prov)
		return nil
	})
	if err != nil {
		s.writeChangeError(w, "provider", err)
		return
	}
	s.providerWritten(r.Context(), w, http.StatusCreated, prov.ID, res, v)
}

func (s *server) updateProvider(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	id := pathParam(r, "id")
	tag, ok := optionalIfMatch(w, r)
	if !ok {
		return
	}
	prov, ok := decodeProvider(w, r)
	if !ok {
		return
	}
	if prov.ID == "" {
		prov.ID = id
	}
	if prov.ID != id {
		badRequest(w, "a provider's id cannot be changed: delete it and create another")
		return
	}
	res, v, err := s.applyChange(r.Context(), m, tag, func(doc *config.Config) error {
		for i := range doc.Providers {
			if doc.Providers[i].ID == id {
				doc.Providers[i] = prov
				return nil
			}
		}
		return errChangeNotFound
	})
	if err != nil {
		s.writeChangeError(w, "provider", err)
		return
	}
	s.providerWritten(r.Context(), w, http.StatusOK, id, res, v)
}

// targetProvider is the provider id a route target points at.
func targetProvider(t config.Target) string {
	if t.Provider != "" {
		return t.Provider
	}
	id, _, _ := strings.Cut(t.Model, "/")
	return id
}

// aliasTargetsProvider reports whether an alias points at provider id the way
// the router resolves one: as "id/model" (frapto/auto and route: names, and a
// bare route name, are not providers).
func aliasTargetsProvider(to, id string) bool {
	if to == "frapto/auto" || strings.HasPrefix(to, "route:") {
		return false
	}
	pid, m, ok := strings.Cut(to, "/")
	return ok && m != "" && pid == id
}

func sortedKeys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (s *server) deleteProvider(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	id := pathParam(r, "id")
	tag, ok := optionalIfMatch(w, r)
	if !ok {
		return
	}
	res, _, err := s.applyChange(r.Context(), m, tag, func(doc *config.Config) error {
		at := -1
		for i := range doc.Providers {
			if doc.Providers[i].ID == id {
				at = i
			}
		}
		if at < 0 {
			return errChangeNotFound
		}
		var used []string
		for _, rt := range doc.Routes {
			for _, t := range rt.Targets {
				if targetProvider(t) == id {
					used = append(used, rt.Name)
					break
				}
			}
		}
		var aliases []string
		for _, a := range sortedKeys(doc.Aliases) {
			if aliasTargetsProvider(doc.Aliases[a], id) {
				aliases = append(aliases, a)
			}
		}
		if len(used) > 0 || len(aliases) > 0 {
			return &inUseError{routes: used, aliases: aliases}
		}
		doc.Providers = append(doc.Providers[:at], doc.Providers[at+1:]...)
		return nil
	})
	if err != nil {
		s.writeChangeError(w, "provider", err)
		return
	}
	setETag(w, res.ETag)
	w.WriteHeader(http.StatusNoContent)
}

// ---- :test -----------------------------------------------------------------

// keychainTimeout bounds what a handler waits for the keychain or a key file; a
// variable so that a test can shorten it.
var keychainTimeout = 15 * time.Second

// testProvider checks a provider's keys against it (see package probe). A
// failure comes back as a class and a status; nothing an upstream said, no URL
// and no key is ever in the answer. It is not a request: it touches no health
// state, no request log and no usage.
func (s *server) testProvider(w http.ResponseWriter, r *http.Request) {
	d, ok := s.readProviders(w)
	if !ok {
		return
	}
	p, found := d.doc.Provider(pathParam(r, "id"))
	if !found {
		notFound(w, "provider")
		return
	}
	if s.Probe == nil {
		notAvailable(w, "the connectivity probe")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), keychainTimeout)
	defer cancel()
	res, err := s.Probe.Provider(ctx, p)
	switch {
	case errors.Is(err, context.DeadlineExceeded) && r.Context().Err() == nil:
		// Resolving a key touches the OS keychain or a file, which can hang.
		writeError(w, http.StatusGatewayTimeout, apiError{Type: "keychain_timeout", Message: "a key could not be read in time (is the OS keychain locked?)"})
	case errors.Is(err, probe.ErrBusy):
		writeError(w, http.StatusTooManyRequests, apiError{Type: "busy", Message: "too many connectivity checks are running; retry shortly"})
	case err != nil:
		// The client went away: nothing to answer, and not a failure of the provider.
	default:
		writeJSON(w, http.StatusOK, res)
	}
}
