// SPDX-License-Identifier: Apache-2.0
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/jsonpatch"
)

// maxConfigBody bounds every /config request body (1 MiB).
const maxConfigBody = 1 << 20

func (s *server) configRoutes(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(noStore)
		r.Get("/admin/v1/config", s.getConfig)
		r.Put("/admin/v1/config", s.putConfig)
		r.Post("/admin/v1/config:validate", s.validateConfig)
		r.Post("/admin/v1/config:diff", s.diffConfig)
	})
}

// noStore keeps the config (and what is derived from it) out of caches.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

// ---- shared helpers --------------------------------------------------------

// ifMatchOf reads the If-Match header, which must hold exactly one strong
// ETag. present is true when the header is there at all; err says why a
// present value is not usable ("*", a weak ETag, a list, or no quoted tag).
func ifMatchOf(r *http.Request) (etag string, present bool, err error) {
	vals := r.Header.Values("If-Match")
	if len(vals) == 0 {
		return "", false, nil
	}
	if len(vals) > 1 {
		return "", true, errors.New("If-Match must be given once")
	}
	v := strings.TrimSpace(vals[0])
	switch {
	case v == "*":
		return "", true, errors.New("If-Match: * is not accepted")
	case strings.HasPrefix(v, "W/"):
		return "", true, errors.New("a weak ETag is not accepted")
	case len(v) < 3 || v[0] != '"' || v[len(v)-1] != '"' || strings.ContainsAny(v[1:len(v)-1], `",`):
		return "", true, errors.New("If-Match must be one quoted ETag")
	}
	return v, true, nil
}

// setETag sets the ETag response header.
func setETag(w http.ResponseWriter, etag string) { w.Header().Set("ETag", etag) }

// writeProblems writes an error response that lists problems.
func writeProblems(w http.ResponseWriter, status int, typ string, ps []config.Problem) {
	writeError(w, status, apiError{Type: typ, Message: "the request has problems; see problems", Problems: ps})
}

func badRequest(w http.ResponseWriter, msg string) {
	writeError(w, http.StatusBadRequest, apiError{Type: "invalid_request", Message: msg})
}

// mediaTypeOf returns the media type of the request's Content-Type if it is
// one of allowed; otherwise it writes 415 and returns false.
func mediaTypeOf(w http.ResponseWriter, r *http.Request, allowed ...string) (string, bool) {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err == nil {
		for _, a := range allowed {
			if mt == a {
				return mt, true
			}
		}
	}
	writeError(w, http.StatusUnsupportedMediaType, apiError{Type: "unsupported_media_type",
		Message: "Content-Type must be " + strings.Join(allowed, " or ")})
	return "", false
}

// readBody reads the request body, at most max bytes. It writes 413 or 400 and
// returns false on failure; the message never holds any of the body.
func readBody(w http.ResponseWriter, r *http.Request, max int64) ([]byte, bool) {
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, max))
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeError(w, http.StatusRequestEntityTooLarge, apiError{Type: "request_too_large", Message: fmt.Sprintf("the request body exceeds %d bytes", max)})
			return nil, false
		}
		badRequest(w, "the request body could not be read")
		return nil, false
	}
	return b, true
}

// decodeJSON decodes a JSON request body of at most max bytes into v, refusing
// members v does not have and anything after the value. On failure it writes
// 415, 413 or 400 and returns false. No error message repeats any of the body.
func decodeJSON(w http.ResponseWriter, r *http.Request, max int64, v any) bool {
	if _, ok := mediaTypeOf(w, r, "application/json"); !ok {
		return false
	}
	b, ok := readBody(w, r, max)
	if !ok {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	err := dec.Decode(v)
	if err == nil {
		if _, e := dec.Token(); !errors.Is(e, io.EOF) {
			err = errors.New("content after the JSON value")
		}
	}
	if err != nil {
		badRequest(w, decodeMessage(err))
		return false
	}
	return true
}

// decodeMessage describes a JSON decode failure without quoting the input.
func decodeMessage(err error) string {
	var te *json.UnmarshalTypeError
	var pe *jsonpatch.Error
	switch {
	case errors.As(err, &pe):
		return "patch: " + pe.Reason
	case errors.As(err, &te):
		return fmt.Sprintf("member %q has the wrong type", te.Field)
	case strings.HasPrefix(err.Error(), "json: unknown field"):
		return "the request has a member that is not allowed"
	}
	return "the request body is not valid JSON"
}

func mustMarshal(v any) []byte {
	b, _ := json.Marshal(v) // the config types always encode
	return b
}

// configManager returns the Manager, or answers 503 and returns nil.
func (s *server) configManager(w http.ResponseWriter) *config.Manager {
	if s.Config == nil {
		notAvailable(w, "the config manager")
		return nil
	}
	return s.Config
}

// safeKeyName matches the names config keys have (lower case with underscores,
// dotted); only such names are repeated in a message, so a secret typed in
// place of a key is not echoed.
var safeKeyName = regexp.MustCompile(`^[a-z][a-z_]{0,31}(\.[a-z][a-z_]{0,31})*$`)

// unknownKeyProblems turns keys the file has but this version does not know
// into problems with the given severity ("" for an error).
func unknownKeyProblems(keys []string, severity string) []config.Problem {
	var out []config.Problem
	hidden := 0
	for _, k := range keys {
		if !safeKeyName.MatchString(k) {
			hidden++
			continue
		}
		out = append(out, config.Problem{Path: k, Severity: severity, Message: "unknown config key: this version does not know it"})
	}
	if hidden > 0 {
		out = append(out, config.Problem{Severity: severity, Message: fmt.Sprintf("%d unknown config key(s) (names not shown)", hidden)})
	}
	return out
}

// withUnknownKeys puts a warning for each key the file has and this version
// does not know in front of warnings. The result is never nil.
func withUnknownKeys(d disk, warnings []config.Problem) []config.Problem {
	out := append([]config.Problem{}, unknownKeyProblems(d.unknown, config.SeverityWarning)...)
	return append(out, warnings...)
}

// disk is the config file as the API sees it: the bytes read, and the
// document decoded from them (nil when the file cannot be decoded).
type disk struct {
	snap    config.Snapshot
	doc     *config.Config
	unknown []string
	err     error // why doc is nil
}

func (s *server) readDisk(m *config.Manager) (disk, error) {
	snap, err := m.Read()
	if err != nil {
		return disk{}, err
	}
	d := disk{snap: snap}
	d.doc, d.unknown, d.err = config.DecodeDocument(snap.Raw)
	return d, nil
}

// base is the document proposals are evaluated against: the file's, or an
// empty one when the file cannot be decoded (then everything is new).
func (d disk) base() *config.Config {
	if d.doc == nil {
		return &config.Config{}
	}
	return d.doc
}

func (d disk) problems() []config.Problem {
	if d.err == nil {
		return nil
	}
	return []config.Problem{{Message: d.err.Error()}}
}

// internalError logs err (never a request body) and answers 500.
func (s *server) internalError(w http.ResponseWriter, what string, err error) {
	s.Log.Error(what, "err", err)
	writeError(w, http.StatusInternalServerError, apiError{Type: "internal_error"})
}

// ---- GET /config -----------------------------------------------------------

type configResponse struct {
	ETag       string           `json:"etag"`
	ActiveETag string           `json:"active_etag"`
	Config     *config.Config   `json:"config"`
	Valid      bool             `json:"valid"`
	Problems   []config.Problem `json:"problems"`
	Warnings   []config.Problem `json:"warnings"`
}

// acceptsTOML reports whether the client asks for the raw file: it names
// application/toml and not application/json.
func acceptsTOML(r *http.Request) bool {
	var toml, js bool
	for _, v := range r.Header.Values("Accept") {
		for _, part := range strings.Split(v, ",") {
			mt, _, _ := mime.ParseMediaType(strings.TrimSpace(part))
			toml = toml || mt == "application/toml"
			js = js || mt == "application/json"
		}
	}
	return toml && !js
}

// getConfig serves the config file. Views:
//
//   - default (the GUI): the document as it is on disk, except that a key that
//     is not a secret reference is replaced by the redaction marker (a
//     plaintext key can never be saved, so the GUI loses nothing; PUT of the
//     marker is a problem). The GUI saves with PUT /config, which replaces the
//     whole document, so everything else stays exact; that includes a
//     credential-looking header literal or a base_url with user:password@ if a
//     hand-written file has one (they are warnings). It appears once, inside
//     config, and in no message.
//   - view=assistant: RedactedView of that document, no raw TOML. Everything
//     an AI assistant is shown comes through this view.
//   - Accept: application/toml: the raw file, byte for byte (the GUI's editor
//     and the one way to keep comments). It can hold hand-written literals,
//     keys included, so it is never shown to an AI assistant, and the response
//     carries an X-Frapto-Warning header when it does hold one.
//   - view=effective: the config in force with defaults applied, redacted the
//     same way. It is for display only and is never PUT back, so it has no
//     need for the literals.
func (s *server) getConfig(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	view := r.URL.Query().Get("view")
	if view != "" && view != "assistant" && view != "effective" {
		badRequest(w, "view must be assistant or effective")
		return
	}
	toml := acceptsTOML(r)
	if toml && view != "" {
		badRequest(w, "the TOML form has no views: it is the file itself")
		return
	}
	d, err := s.readDisk(m)
	if err != nil {
		s.internalError(w, "read config failed", err)
		return
	}
	setETag(w, d.snap.ETag)
	if toml {
		if d.doc != nil && !bytes.Equal(mustMarshal(d.doc), mustMarshal(config.RedactedView(d.doc))) {
			w.Header().Set("X-Frapto-Warning", "the file holds credential literals; do not show it to an AI assistant")
		}
		w.Header().Set("Content-Type", "application/toml; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(d.snap.Raw)
		return
	}
	out := configResponse{ETag: d.snap.ETag, ActiveETag: m.ActiveETag(), Problems: []config.Problem{}, Warnings: []config.Problem{}}
	if d.doc == nil {
		out.Problems = d.problems()
		writeJSON(w, http.StatusOK, out)
		return
	}
	body, err := json.Marshal(d.doc)
	if err != nil {
		s.internalError(w, "encode config failed", err)
		return
	}
	v, err := config.Evaluate(d.doc, config.Proposal{Config: body})
	if err != nil {
		s.internalError(w, "evaluate config failed", err)
		return
	}
	out.Valid, out.Problems = v.Valid, v.Problems
	out.Warnings = withUnknownKeys(d, v.Warnings)
	switch view {
	case "":
		out.Config = config.RedactKeys(d.doc)
	case "assistant":
		out.Config = config.RedactedView(d.doc)
	case "effective":
		if s.Store == nil {
			notAvailable(w, "the effective config")
			return
		}
		out.Config = config.RedactedView(s.Store.Current())
	}
	writeJSON(w, http.StatusOK, out)
}

// ---- PUT /config -----------------------------------------------------------

type putConfigResponse struct {
	ETag     string           `json:"etag"`
	Changed  bool             `json:"changed"`
	Warnings []config.Problem `json:"warnings"`
}

// putConfig replaces the config file. If-Match is required. The document goes
// through config.Evaluate against the file as it is now, so a write made here
// meets the same rules as an AI proposal: names that are new must meet the
// naming rule, credentials must be references, and a credential-looking literal
// that is new is refused. The Manager checks the If-Match again under the
// config lock, so a change between the two reads is a 412, never a lost update.
func (s *server) putConfig(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	tag, present, err := ifMatchOf(r)
	if !present || err != nil {
		writeError(w, http.StatusPreconditionRequired, apiError{Type: "precondition_required",
			Message: "PUT /config needs If-Match with the ETag of the config you read (not * and not a weak ETag)"})
		return
	}
	mt, ok := mediaTypeOf(w, r, "application/json", "application/toml")
	if !ok {
		return
	}
	raw, ok := readBody(w, r, maxConfigBody)
	if !ok {
		return
	}
	d, err := s.readDisk(m)
	if err != nil {
		s.internalError(w, "read config failed", err)
		return
	}
	if d.snap.ETag != tag {
		// Cheap early answer; the write checks again under the lock.
		s.writeConfigError(w, config.ErrPreconditionFailed)
		return
	}
	if mt == "application/toml" {
		s.putTOML(w, r, m, tag, raw, d)
		return
	}
	s.putJSON(w, r, m, tag, raw, d)
}

func (s *server) putJSON(w http.ResponseWriter, r *http.Request, m *config.Manager, tag string, raw []byte, d disk) {
	if d.doc == nil {
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", append(d.problems(),
			config.Problem{Message: "the config file on disk cannot be decoded as a document; replace it with a PUT of application/toml"}))
		return
	}
	if len(d.unknown) > 0 {
		s.writeConfigError(w, config.ErrUnknownKeys)
		return
	}
	if !json.Valid(raw) {
		badRequest(w, "the request body is not valid JSON")
		return
	}
	v, err := config.Evaluate(d.doc, config.Proposal{Config: raw})
	if errors.Is(err, config.ErrBadProposal) {
		badRequest(w, "the body must be the config document, a JSON object")
		return
	}
	if err != nil {
		s.internalError(w, "evaluate config failed", err)
		return
	}
	if !v.Valid {
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", v.Problems)
		return
	}
	res, err := m.Update(r.Context(), tag, func(doc *config.Config) error {
		version := doc.Version
		*doc = *v.Doc
		if doc.Version == 0 {
			doc.Version = version
		}
		return nil
	})
	if err != nil {
		s.writeConfigError(w, err)
		return
	}
	writePut(w, res, v.Warnings)
}

func (s *server) putTOML(w http.ResponseWriter, r *http.Request, m *config.Manager, tag string, raw []byte, d disk) {
	doc, unknown, err := config.DecodeDocument(raw)
	if err != nil {
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", []config.Problem{{Message: err.Error()}})
		return
	}
	if len(unknown) > 0 {
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", unknownKeyProblems(unknown, ""))
		return
	}
	body, err := json.Marshal(doc)
	if err != nil {
		s.internalError(w, "encode config failed", err)
		return
	}
	v, err := config.Evaluate(d.base(), config.Proposal{Config: body})
	if err != nil {
		s.internalError(w, "evaluate config failed", err)
		return
	}
	if !v.Valid {
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", v.Problems)
		return
	}
	res, err := m.ReplaceRaw(r.Context(), tag, raw)
	if err != nil {
		s.writeConfigError(w, err)
		return
	}
	writePut(w, res, v.Warnings)
}

func writePut(w http.ResponseWriter, res config.EditResult, warnings []config.Problem) {
	if warnings == nil {
		warnings = []config.Problem{}
	}
	setETag(w, res.ETag)
	writeJSON(w, http.StatusOK, putConfigResponse{ETag: res.ETag, Changed: res.Changed, Warnings: warnings})
}

// writeConfigError maps what the Manager returns to a response. Nothing in it
// repeats config text beyond the validation problems, which hold no values.
func (s *server) writeConfigError(w http.ResponseWriter, err error) {
	var ve *config.ValidationError
	switch {
	case errors.Is(err, config.ErrPreconditionFailed):
		writeError(w, http.StatusPreconditionFailed, apiError{Type: "precondition_failed",
			Message: "the config changed since you read it; read it again (GET /admin/v1/config) and retry"})
	case errors.Is(err, config.ErrLocked):
		writeError(w, http.StatusConflict, apiError{Type: "config_locked", Message: "another process is writing the config; retry shortly"})
	case errors.Is(err, config.ErrUnknownKeys):
		writeError(w, http.StatusConflict, apiError{Type: "config_has_unknown_keys",
			Message: "the config file has keys this version does not know, so a JSON write would drop them; remove them from config.toml or replace the file with application/toml"})
	case errors.Is(err, config.ErrUnreadableDocument):
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", []config.Problem{{
			Message: "the config file on disk cannot be decoded as a document; replace it with a PUT of application/toml"}})
	case errors.As(err, &ve):
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", config.SplitErrors(ve.Err))
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		writeError(w, http.StatusServiceUnavailable, apiError{Type: "not_available", Message: "the config write was interrupted"})
	default:
		s.internalError(w, "config write failed", err)
	}
}

// ---- :validate and :diff ---------------------------------------------------

type validateResponse struct {
	Valid    bool             `json:"valid"`
	Problems []config.Problem `json:"problems"`
	Warnings []config.Problem `json:"warnings"`
	BaseETag string           `json:"base_etag"`
}

type diffResponse struct {
	validateResponse
	Patch   []jsonpatch.Op  `json:"patch"`
	Changes []config.Change `json:"changes"`
	// Config is the resulting document, absent from the assistant view.
	Config *config.Config `json:"config,omitempty"`
}

// evaluateProposal is the common part of :validate and :diff: it decodes the
// proposal and evaluates it against the file. It writes the error response
// and returns nil when it cannot. assistant is true for ?view=assistant.
func (s *server) evaluateProposal(w http.ResponseWriter, r *http.Request) (v *config.Verdict, base string, assistant bool) {
	m := s.configManager(w)
	if m == nil {
		return nil, "", false
	}
	switch r.URL.Query().Get("view") {
	case "":
	case "assistant":
		assistant = true
	default:
		badRequest(w, "view must be assistant")
		return nil, "", false
	}
	var p config.Proposal
	if !decodeJSON(w, r, maxConfigBody, &p) {
		return nil, "", false
	}
	d, err := s.readDisk(m)
	if err != nil {
		s.internalError(w, "read config failed", err)
		return nil, "", false
	}
	if d.doc == nil {
		writeProblems(w, http.StatusUnprocessableEntity, "invalid_config", append(d.problems(),
			config.Problem{Message: "the config file on disk cannot be decoded as a document; replace it with a PUT of application/toml"}))
		return nil, "", false
	}
	v, err = config.Evaluate(d.doc, p)
	if errors.Is(err, config.ErrBadProposal) {
		badRequest(w, config.ErrBadProposal.Error())
		return nil, "", false
	}
	if err != nil {
		s.internalError(w, "evaluate config failed", err)
		return nil, "", false
	}
	v.Warnings = withUnknownKeys(d, v.Warnings)
	return v, d.snap.ETag, assistant
}

// validateConfig says whether a proposal (a whole config or a JSON Patch) would
// be accepted. It saves nothing. An invalid proposal is a 200 with problems.
func (s *server) validateConfig(w http.ResponseWriter, r *http.Request) {
	v, base, assistant := s.evaluateProposal(w, r)
	if v == nil {
		return
	}
	if assistant {
		v = v.ForAssistant()
	} else {
		v = v.ForGUI()
	}
	writeJSON(w, http.StatusOK, validateResponse{Valid: v.Valid, Problems: v.Problems, Warnings: v.Warnings, BaseETag: base})
}

// diffConfig is validateConfig plus what the proposal would change: an RFC 6902
// patch, the same in human terms, and the resulting document. The document is
// what the GUI PUTs (Verdict.ForGUI: exact, but for keys that are not
// references); the assistant view omits it and redacts the rest
// (Verdict.ForAssistant).
func (s *server) diffConfig(w http.ResponseWriter, r *http.Request) {
	v, base, assistant := s.evaluateProposal(w, r)
	if v == nil {
		return
	}
	if assistant {
		v = v.ForAssistant()
	} else {
		v = v.ForGUI()
	}
	writeJSON(w, http.StatusOK, diffResponse{
		validateResponse: validateResponse{Valid: v.Valid, Problems: v.Problems, Warnings: v.Warnings, BaseETag: base},
		Patch:            v.Patch, Changes: v.Changes, Config: v.Doc,
	})
}
