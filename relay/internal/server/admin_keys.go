// SPDX-License-Identifier: Apache-2.0
package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/health"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const (
	// maxKeyBody bounds a POST /keys body (4 KiB: a value is at most 2048
	// characters).
	maxKeyBody = 4 << 10
	// maxKeyValueChars is the longest key value accepted.
	maxKeyValueChars = 2048
	// keychainSlotCount is how many key operations may be stuck on the OS
	// keychain (or a key file) at once; further ones are refused with 504.
	keychainSlotCount = 4
)

// keyNameRe is the charset of the name of a key stored by Relay.
var keyNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func (s *server) keyRoutes(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(noStore)
		r.Get("/admin/v1/keys", s.listKeys)
		r.Post("/admin/v1/keys", s.createKey)
		r.Delete("/admin/v1/keys/{id}", s.deleteKey)
		r.Post("/admin/v1/keys/{id}:test", s.testKey)
		r.Post("/admin/v1/keys/{id}:disable", s.disableKey)
		r.Post("/admin/v1/keys/{id}:enable", s.enableKey)
	})
}

// ---- values that mask themselves -------------------------------------------

const maskedValue = "[redacted]"

// keyValue is a key value in a request. Whatever prints it (fmt, slog, JSON)
// gets a placeholder; only a conversion to string reads it.
type keyValue string

func (keyValue) String() string               { return maskedValue }
func (keyValue) GoString() string             { return maskedValue }
func (keyValue) MarshalJSON() ([]byte, error) { return json.Marshal(maskedValue) }
func (keyValue) MarshalText() ([]byte, error) { return []byte(maskedValue), nil }
func (keyValue) LogValue() slog.Value         { return slog.StringValue(maskedValue) }

// keyBody is the body of POST /keys. It masks itself, as the value in it does.
type keyBody struct {
	Name    string   `json:"name"`
	Value   keyValue `json:"value"`
	Replace bool     `json:"replace,omitempty"`
}

func (b keyBody) String() string {
	return fmt.Sprintf("keyBody{name:%q value:%s}", b.Name, maskedValue)
}
func (b keyBody) GoString() string { return b.String() }
func (b keyBody) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Name    string `json:"name"`
		Value   string `json:"value"`
		Replace bool   `json:"replace,omitempty"`
	}{b.Name, maskedValue, b.Replace})
}
func (b keyBody) LogValue() slog.Value {
	return slog.GroupValue(slog.String("name", b.Name), slog.String("value", maskedValue), slog.Bool("replace", b.Replace))
}

// ---- the JSON shapes -------------------------------------------------------

// keyUse is a key as one provider sees it. State is ok, cooling, invalid or
// disabled; Until is when a cooldown ends; LastErrorClass is the class of the
// last failure (never an upstream message).
type keyUse struct {
	ProviderID     string     `json:"provider"`
	State          string     `json:"state"`
	Until          *time.Time `json:"until,omitempty"`
	LastErrorClass string     `json:"last_error_class,omitempty"`
}

// keyJSON is a key reference as the API shows it: where it comes from, whether
// it resolves and a mask of it, never its value. A file reference is shown by
// its file name only (its id is taken from the whole reference).
type keyJSON struct {
	ID     string `json:"id"`
	Ref    string `json:"ref"`
	Name   string `json:"name"`
	Scheme string `json:"scheme"`
	// Backend is "keychain" or "file" for a keychain-scheme key that is stored:
	// "file" means a plaintext secrets.toml, which a GUI can warn about.
	Backend string `json:"backend,omitempty"`
	// Masked is "…" and the last four characters of a value of 12 or more
	// characters, "****" for a shorter one; empty when it does not resolve.
	Masked    string `json:"masked,omitempty"`
	Available bool   `json:"available"`
	Disabled  bool   `json:"disabled"`
	// Orphan: no provider references the key (it is stored, or its disabled
	// flag is, but nothing uses it).
	Orphan    bool     `json:"orphan"`
	Providers []keyUse `json:"providers"`
}

// keyID is the id of a key reference: "key_" and the first 16 hex digits of the
// SHA-256 of the reference as written in the config. It is path-safe whatever
// the reference holds.
func keyID(ref string) string {
	h := sha256.Sum256([]byte(ref))
	return "key_" + hex.EncodeToString(h[:])[:16]
}

// ---- a bounded call --------------------------------------------------------

type outcome int

const (
	ranOK outcome = iota
	ranTimedOut
	ranCancelled
)

// bounded runs fn, which may touch the OS keychain or a key file, and waits at
// most keychainTimeout for it. At most keychainSlotCount such calls may be
// stuck at once (the slot is held until fn really returns); when all are, the
// call is refused as timed out without starting. fn must not write to the
// response, and its results may be read only after ranOK. A panic in fn is
// logged (without its value) and the call counts as done.
func (s *server) bounded(ctx context.Context, fn func()) outcome {
	select {
	case s.keychainSlots <- struct{}{}:
	default:
		return ranTimedOut
	}
	done := make(chan struct{})
	go func() {
		defer func() { <-s.keychainSlots }()
		defer close(done)
		defer func() {
			if recover() != nil {
				s.Log.Error("key operation panicked")
			}
		}()
		fn()
	}()
	t := time.NewTimer(keychainTimeout)
	defer t.Stop()
	select {
	case <-done:
		return ranOK
	case <-t.C:
	case <-ctx.Done():
	}
	if ctx.Err() != nil {
		return ranCancelled
	}
	return ranTimedOut
}

func keychainTimedOut(w http.ResponseWriter) {
	writeError(w, http.StatusGatewayTimeout, apiError{Type: "keychain_timeout", Message: "the keychain did not answer in time (is the OS keychain locked?)"})
}

// reply is what a bounded operation answers; the handler writes it.
type reply struct {
	status int
	body   any
	header map[string]string
}

func errReply(status int, e apiError) reply {
	return reply{status: status, body: map[string]apiError{"error": e}}
}

func internalReply() reply {
	return errReply(http.StatusInternalServerError, apiError{Type: "internal_error"})
}

// keychainDo runs fn bounded and writes its reply, or 504 when the keychain
// did not answer in time. When the client has gone away nothing is written.
func (s *server) keychainDo(w http.ResponseWriter, r *http.Request, fn func() reply) {
	rep := internalReply() // what a panic in fn leaves
	switch s.bounded(r.Context(), func() { rep = fn() }) {
	case ranOK:
		for k, v := range rep.header {
			w.Header().Set(k, v)
		}
		if rep.body == nil {
			w.WriteHeader(rep.status)
			return
		}
		writeJSON(w, rep.status, rep.body)
	case ranTimedOut:
		keychainTimedOut(w)
	}
}

// ---- the catalogue of keys -------------------------------------------------

// keyEntry is one key reference and who uses it.
type keyEntry struct {
	ref  secrets.Ref
	str  string // the reference as written
	uses []keyUsage
}

// keyUsage is one provider that uses a reference: in its keys (and so in the
// Tracker) or only as a header secret.
type keyUsage struct {
	provider string
	asKey    bool
}

// keyCatalog is every key the API knows: the keychain names Relay stores, the
// references the providers use (keys and header secrets), and the references
// the database holds a disabled flag for.
type keyCatalog struct {
	entries map[string]*keyEntry // by reference string
	byID    map[string]*keyEntry
}

func newCatalog() *keyCatalog {
	return &keyCatalog{entries: map[string]*keyEntry{}, byID: map[string]*keyEntry{}}
}

func (c *keyCatalog) add(ref secrets.Ref) *keyEntry {
	str := ref.String()
	if e, ok := c.entries[str]; ok {
		return e
	}
	e := &keyEntry{ref: ref, str: str}
	c.entries[str] = e
	c.byID[keyID(str)] = e
	return e
}

func (e *keyEntry) use(provider string, asKey bool) {
	for i := range e.uses {
		if e.uses[i].provider == provider {
			e.uses[i].asKey = e.uses[i].asKey || asKey
			return
		}
	}
	e.uses = append(e.uses, keyUsage{provider, asKey})
}

// inUse lists the providers that use the key, sorted.
func (e *keyEntry) providers() []string {
	out := make([]string, 0, len(e.uses))
	for _, u := range e.uses {
		out = append(out, u.provider)
	}
	return out
}

// lightCatalog is the catalogue without the keychain's own list: provider
// references and disabled flags.
func (s *server) lightCatalog(ctx context.Context, doc *config.Config) *keyCatalog {
	c := newCatalog()
	c.addProviders(doc)
	s.addDisabled(ctx, c)
	return c
}

func (s *server) addDisabled(ctx context.Context, c *keyCatalog) {
	if s.DB == nil {
		return
	}
	// Best effort: a database that cannot be read only hides the stale flags,
	// it does not stop the keys from being listed.
	dis, err := s.DB.ListDisabledKeys(ctx)
	if err != nil {
		s.Log.Warn("read disabled keys failed", "err", err)
		return
	}
	for _, d := range dis {
		if pr, err := secrets.ParseRef(d); err == nil {
			c.add(pr)
		}
	}
}

// buildCatalog gathers the keys. It asks the secret store for its names, which
// can wait on the keychain: call it bounded.
func (s *server) buildCatalog(ctx context.Context, doc *config.Config) (*keyCatalog, error) {
	c := newCatalog()
	names, err := s.Secrets.List()
	if err != nil {
		return nil, err
	}
	for _, n := range names {
		c.add(secrets.Ref{Scheme: "keychain", Name: n})
	}
	c.addProviders(doc)
	s.addDisabled(ctx, c)
	return c, nil
}

// addProviders adds the references the providers use, in keys and in headers,
// to the entries they already have.
func (c *keyCatalog) addProviders(doc *config.Config) {
	for i := range doc.Providers {
		p := &doc.Providers[i]
		for _, k := range p.Keys {
			if pr, err := secrets.ParseRef(k); err == nil {
				c.add(pr).use(p.ID, true)
			}
		}
		for _, v := range p.Headers {
			if config.IsSecretRef(v) {
				if pr, err := secrets.ParseRef(v); err == nil {
					c.add(pr).use(p.ID, false)
				}
			}
		}
	}
	for _, e := range c.entries {
		sort.Slice(e.uses, func(i, j int) bool { return e.uses[i].provider < e.uses[j].provider })
	}
}

func (c *keyCatalog) sorted() []*keyEntry {
	out := make([]*keyEntry, 0, len(c.entries))
	for _, e := range c.entries {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].str < out[j].str })
	return out
}

// view builds the JSON of an entry. With full it reads the keychain (Backend,
// Resolve) for the mask; without, it only asks whether the reference looks
// usable (Secrets.Has) and leaves Backend and Masked out.
func (s *server) view(e *keyEntry, full bool) keyJSON {
	kj := keyJSON{ID: keyID(e.str), Ref: e.str, Name: e.ref.Name, Scheme: e.ref.Scheme, Providers: []keyUse{}}
	if e.ref.Scheme == "file" {
		// The directory of a key file is not for an API response.
		kj.Name = filepath.Base(e.ref.Name)
		kj.Ref = "file:" + kj.Name
	}
	if full {
		if e.ref.Scheme == "keychain" {
			if b := s.Secrets.Backend(e.ref.Name); b != secrets.BackendNone {
				kj.Backend = string(b)
			}
		}
		if sec, err := s.Secrets.Resolve(e.ref); err == nil {
			kj.Available, kj.Masked = true, sec.APIMask()
		}
	} else {
		kj.Available = s.Secrets.Has(e.ref)
	}
	if s.Tracker != nil {
		kj.Disabled = s.Tracker.Disabled(e.str)
	}
	for _, u := range e.uses {
		use := keyUse{ProviderID: u.provider, State: string(health.StateOK)}
		if s.Tracker != nil && u.asKey {
			d := s.Tracker.Detail(health.KeyID(u.provider + "/" + e.str))
			use.State, use.LastErrorClass = string(d.State), string(d.LastClass)
			if !d.Until.IsZero() {
				until := d.Until
				use.Until = &until
			}
		} else if kj.Disabled {
			use.State = string(health.StateDisabled)
		}
		kj.Providers = append(kj.Providers, use)
	}
	kj.Orphan = len(e.uses) == 0
	return kj
}

// viewBounded builds the JSON of one key after a change was made. When the
// keychain does not answer in time it settles for the short form rather than
// report a failure for something that has been done.
func (s *server) viewBounded(ctx context.Context, e *keyEntry) keyJSON {
	var kj keyJSON
	if s.bounded(ctx, func() { kj = s.view(e, true) }) == ranOK {
		return kj
	}
	return s.view(e, false)
}

// secretsAvailable answers 503 when there is no key store.
func (s *server) secretsAvailable(w http.ResponseWriter) bool {
	if s.Secrets == nil {
		notAvailable(w, "the key store")
		return false
	}
	return true
}

// keyTarget reads the config and finds the key the path names. It answers and
// returns false when there is none (404), the keychain hangs (504) or something
// else is missing.
func (s *server) keyTarget(w http.ResponseWriter, r *http.Request) (*keyEntry, *config.Config, bool) {
	if !s.secretsAvailable(w) {
		return nil, nil, false
	}
	d, ok := s.readProviders(w)
	if !ok {
		return nil, nil, false
	}
	id := pathParam(r, "id")
	// Most keys are found without the keychain: the references the providers use
	// and the disabled flags in the database. Only an id that is neither (a
	// stored key nothing uses) needs the keychain's list, so a locked keychain
	// does not stop an env key from being disabled.
	if e := s.lightCatalog(r.Context(), d.doc).byID[id]; e != nil {
		return e, d.doc, true
	}
	var (
		e    *keyEntry
		err  error
		done bool
	)
	switch s.bounded(r.Context(), func() {
		var c *keyCatalog
		if c, err = s.buildCatalog(r.Context(), d.doc); err == nil {
			e = c.byID[id]
		}
		done = true // last: a panic above leaves it false
	}) {
	case ranTimedOut:
		keychainTimedOut(w)
		return nil, nil, false
	case ranCancelled:
		return nil, nil, false
	}
	switch {
	case !done:
		writeError(w, http.StatusInternalServerError, apiError{Type: "internal_error"})
		return nil, nil, false
	case err != nil:
		s.internalError(w, "list keys failed", err)
		return nil, nil, false
	case e == nil:
		notFound(w, "key")
		return nil, nil, false
	}
	return e, d.doc, true
}

// ---- GET /keys -------------------------------------------------------------

func (s *server) listKeys(w http.ResponseWriter, r *http.Request) {
	if !s.secretsAvailable(w) {
		return
	}
	d, ok := s.readProviders(w)
	if !ok {
		return
	}
	s.keychainDo(w, r, func() reply {
		c, err := s.buildCatalog(r.Context(), d.doc)
		if err != nil {
			s.Log.Error("list keys failed", "err", err)
			return internalReply()
		}
		out := make([]keyJSON, 0, len(c.entries))
		for _, e := range c.sorted() {
			out = append(out, s.view(e, true))
		}
		return reply{status: http.StatusOK, body: map[string]any{"keys": out}}
	})
}

// ---- POST /keys ------------------------------------------------------------

// scrub keeps a key value out of an error before it is logged: the secret
// store's errors do not hold one, but nothing here relies on that.
func scrub(err error, value string) string {
	msg := err.Error()
	if value != "" && strings.Contains(msg, value) {
		return "(error text withheld)"
	}
	return msg
}

// cleanKeyValue trims the value (a paste often brings a trailing newline) and
// checks it. The message never repeats it.
func cleanKeyValue(v string) (string, string) {
	v = strings.TrimSpace(v)
	n := utf8.RuneCountInString(v)
	switch {
	case n == 0:
		return "", "value must not be empty"
	case n > maxKeyValueChars:
		return "", fmt.Sprintf("value must be at most %d characters", maxKeyValueChars)
	case strings.IndexFunc(v, unicode.IsControl) >= 0:
		return "", "value must not contain control characters or line breaks"
	}
	return v, ""
}

func (s *server) createKey(w http.ResponseWriter, r *http.Request) {
	if !s.secretsAvailable(w) {
		return
	}
	var body keyBody
	if !decodeJSON(w, r, maxKeyBody, &body) {
		return
	}
	value, msg := cleanKeyValue(string(body.Value))
	switch {
	case !keyNameRe.MatchString(body.Name):
		badRequest(w, "name must be 1 to 64 characters: letters and digits, then letters, digits, '.', '_' or '-'")
		return
	case msg != "":
		badRequest(w, msg)
		return
	case config.SecretShapedName(body.Name) || strings.Contains(body.Name, value):
		badRequest(w, "name looks like a credential; a key's name is shown and logged, so it must not be a secret")
		return
	}
	d, ok := s.readProviders(w)
	if !ok {
		return
	}
	ref := secrets.Ref{Scheme: "keychain", Name: body.Name}
	var (
		existed, failed, stored bool
		fail                    reply
	)
	switch s.bounded(r.Context(), func() {
		s.keyWrite.Lock()
		defer s.keyWrite.Unlock()
		names, err := s.Secrets.List()
		if err != nil {
			s.Log.Error("list keys failed", "err", scrub(err, value))
			fail, failed = internalReply(), true
			return
		}
		for _, n := range names {
			existed = existed || n == body.Name
		}
		if existed && !body.Replace {
			fail, failed = errReply(http.StatusConflict, apiError{Type: "already_exists",
				Message: "a key with that name is already stored; send replace:true to overwrite it"}), true
			return
		}
		if _, err := s.Secrets.Store(body.Name, value); err != nil {
			s.Log.Error("store key failed", "err", scrub(err, value))
			fail, failed = internalReply(), true
			return
		}
		stored = true // last: a panic above leaves it false
	}) {
	case ranTimedOut:
		keychainTimedOut(w)
		return
	case ranCancelled:
		return
	}
	if failed {
		writeJSON(w, fail.status, fail.body)
		return
	}
	if !stored { // the closure panicked: nothing is known to be stored
		writeError(w, http.StatusInternalServerError, apiError{Type: "internal_error"})
		return
	}
	c := newCatalog()
	e := c.add(ref)
	c.addProviders(d.doc)
	if existed && s.Tracker != nil {
		// A replaced value starts clean: the failures on record were the old
		// value's. (Disabled is the operator's choice and stays.)
		for _, u := range e.uses {
			if u.asKey {
				s.Tracker.ResetKey(health.KeyID(u.provider + "/" + e.str))
			}
		}
		s.Monitor.Poke()
	}
	status := http.StatusCreated
	if existed {
		status = http.StatusOK
	}
	w.Header().Set("Location", "/admin/v1/keys/"+url.PathEscape(keyID(e.str)))
	writeJSON(w, status, s.viewBounded(r.Context(), e))
}

// ---- DELETE /keys/{id} -----------------------------------------------------

func (s *server) deleteKey(w http.ResponseWriter, r *http.Request) {
	e, _, ok := s.keyTarget(w, r)
	if !ok {
		return
	}
	if e.ref.Scheme != "keychain" {
		writeError(w, http.StatusConflict, apiError{Type: "not_stored_by_relay",
			Message: "only a key that Relay stored in the keychain can be deleted here; an env: or file: key is the operator's own"})
		return
	}
	if len(e.uses) > 0 {
		writeJSON(w, http.StatusConflict, map[string]any{"error": map[string]any{
			"type": "in_use", "message": "providers use this key; change them first", "providers": e.providers()}})
		return
	}
	s.keychainDo(w, r, func() reply {
		s.keyWrite.Lock()
		defer s.keyWrite.Unlock()
		if err := s.Secrets.Delete(e.ref.Name); err != nil {
			s.Log.Error("delete key failed", "err", err)
			return internalReply()
		}
		// The disabled flag is stored by reference: left behind, it would come
		// back disabled when a key of the same name is added again.
		if err := s.setDisabled(r.Context(), e.str, false); err != nil {
			s.Log.Error("clear key state failed", "err", err)
			return internalReply()
		}
		return reply{status: http.StatusNoContent}
	})
}

// setDisabled makes the key state agree in the database and the Tracker: the
// database first, and when that fails the Tracker is left as it was, so the two
// are never apart. Without a database or Tracker there is nothing to change.
func (s *server) setDisabled(ctx context.Context, ref string, disabled bool) error {
	if err := s.applyDisabled(ctx, ref, disabled); err != nil {
		return err
	}
	s.Monitor.Poke() // key.state_changed without waiting for the next poll
	return nil
}

// applyDisabled is setDisabled without the poke, for a caller that has more to
// change first (:enable also resets the key, and one event should say it all).
func (s *server) applyDisabled(ctx context.Context, ref string, disabled bool) error {
	s.keyState.Lock()
	defer s.keyState.Unlock()
	// Once started the change is finished even if the client goes away or a 504
	// was already sent: a half-done change would leave a stale flag behind.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), keyStateTimeout)
	defer cancel()
	if s.DB != nil {
		if err := s.DB.SetKeyDisabled(ctx, ref, disabled); err != nil {
			return err
		}
	}
	if s.Tracker != nil {
		s.Tracker.SetDisabled(ref, disabled)
	}
	return nil
}

// keyStateTimeout bounds the database write of a key's disabled flag.
var keyStateTimeout = 5 * time.Second

// ---- :test, :disable, :enable ----------------------------------------------

func (s *server) testKey(w http.ResponseWriter, r *http.Request) {
	e, d, ok := s.keyTarget(w, r)
	if !ok {
		return
	}
	if s.Probe == nil {
		notAvailable(w, "the connectivity probe")
		return
	}
	var uses []*config.Provider
	for _, u := range e.uses {
		if p, found := d.Provider(u.provider); found && u.asKey {
			uses = append(uses, p)
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), keychainTimeout)
	defer cancel()
	res, err := s.Probe.Key(ctx, e.str, uses)
	switch {
	case errors.Is(err, context.DeadlineExceeded) && r.Context().Err() == nil:
		keychainTimedOut(w)
	case errors.Is(err, probe.ErrBusy):
		writeError(w, http.StatusTooManyRequests, apiError{Type: "busy", Message: "too many connectivity checks are running; retry shortly"})
	case err != nil:
		// The client went away: nothing to answer, and not a failure of the key.
	default:
		// Testing a disabled key on purpose is allowed; the answer says it is.
		res.Disabled = s.Tracker != nil && s.Tracker.Disabled(e.str)
		writeJSON(w, http.StatusOK, res)
	}
}

// stateChange needs the database and the Tracker: without the database the
// flag would last until the next restart only.
func (s *server) stateChangeAvailable(w http.ResponseWriter) bool {
	if s.DB == nil || s.Tracker == nil {
		notAvailable(w, "key state")
		return false
	}
	return s.secretsAvailable(w)
}

func (s *server) disableKey(w http.ResponseWriter, r *http.Request) {
	if !s.stateChangeAvailable(w) {
		return
	}
	e, _, ok := s.keyTarget(w, r)
	if !ok {
		return
	}
	if err := s.setDisabled(r.Context(), e.str, true); err != nil {
		s.internalError(w, "disable key failed", err)
		return
	}
	writeJSON(w, http.StatusOK, s.viewBounded(r.Context(), e))
}

func (s *server) enableKey(w http.ResponseWriter, r *http.Request) {
	if !s.stateChangeAvailable(w) {
		return
	}
	e, _, ok := s.keyTarget(w, r)
	if !ok {
		return
	}
	if err := s.applyDisabled(r.Context(), e.str, false); err != nil {
		s.internalError(w, "enable key failed", err)
		return
	}
	// Enabling is also the way to say "try this key again": the invalid mark and
	// the cooldown of every provider's use of it are cleared.
	for _, u := range e.uses {
		if u.asKey {
			s.Tracker.ResetKey(health.KeyID(u.provider + "/" + e.str))
		}
	}
	s.Monitor.Poke()
	writeJSON(w, http.StatusOK, s.viewBounded(r.Context(), e))
}
