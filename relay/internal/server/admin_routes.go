// SPDX-License-Identifier: Apache-2.0
package server

import (
	"errors"
	"net/http"
	"net/url"

	"github.com/go-chi/chi/v5"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
)

// maxRouteBody bounds /routes request bodies (64 KiB).
const maxRouteBody = 64 << 10

func (s *server) routeRoutes(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(noStore)
		r.Get("/admin/v1/routes", s.listRoutes)
		r.Post("/admin/v1/routes", s.createRoute)
		r.Get("/admin/v1/routes/{name}", s.getRoute)
		r.Put("/admin/v1/routes/{name}", s.updateRoute)
		r.Delete("/admin/v1/routes/{name}", s.deleteRoute)
		// "{name}:simulate" and "{name}" are distinct patterns for chi: the
		// parameter ends at the ':' of the first, and at the end of the second.
		r.Post("/admin/v1/routes/{name}:simulate", s.adminSimulate)
	})
}

type routeResponse struct {
	Route    config.Route     `json:"route"`
	ETag     string           `json:"etag"`
	Warnings []config.Problem `json:"warnings"`
}

// routeRefsError is a route that defaults.* or an alias still points at.
type routeRefsError struct{ defaults, aliases []string }

func (e *routeRefsError) Error() string { return "in use" }

func (s *server) listRoutes(w http.ResponseWriter, _ *http.Request) {
	d, ok := s.readProviders(w)
	if !ok {
		return
	}
	routes := d.doc.Routes
	if routes == nil {
		routes = []config.Route{}
	}
	setETag(w, d.snap.ETag)
	writeJSON(w, http.StatusOK, map[string]any{"routes": routes, "etag": d.snap.ETag})
}

func (s *server) getRoute(w http.ResponseWriter, r *http.Request) {
	d, ok := s.readProviders(w)
	if !ok {
		return
	}
	rt, found := d.doc.Route(pathParam(r, "name"))
	if !found {
		notFound(w, "route")
		return
	}
	setETag(w, d.snap.ETag)
	writeJSON(w, http.StatusOK, routeResponse{Route: *rt, ETag: d.snap.ETag, Warnings: []config.Problem{}})
}

func decodeRoute(w http.ResponseWriter, r *http.Request) (config.Route, bool) {
	var rt config.Route
	if !decodeJSON(w, r, maxRouteBody, &rt) {
		return config.Route{}, false
	}
	return rt, true
}

// routeWritten answers a successful create or update.
func routeWritten(w http.ResponseWriter, status int, name string, res config.EditResult, v *config.Verdict) {
	out := routeResponse{ETag: res.ETag, Warnings: []config.Problem{}}
	if rt, ok := v.Doc.Route(name); ok {
		out.Route = *rt
	}
	out.Warnings = append(out.Warnings, v.Warnings...)
	setETag(w, res.ETag)
	if status == http.StatusCreated {
		w.Header().Set("Location", "/admin/v1/routes/"+url.PathEscape(name))
	}
	writeJSON(w, status, out)
}

func (s *server) createRoute(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	tag, ok := optionalIfMatch(w, r)
	if !ok {
		return
	}
	rt, ok := decodeRoute(w, r)
	if !ok {
		return
	}
	res, v, err := s.applyChange(r.Context(), m, tag, func(doc *config.Config) error {
		if _, exists := doc.Route(rt.Name); exists {
			return errChangeExists
		}
		doc.Routes = append(doc.Routes, rt)
		return nil
	})
	if err != nil {
		s.writeRouteChangeError(w, err)
		return
	}
	routeWritten(w, http.StatusCreated, rt.Name, res, v)
}

func (s *server) updateRoute(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	name := pathParam(r, "name")
	tag, ok := optionalIfMatch(w, r)
	if !ok {
		return
	}
	rt, ok := decodeRoute(w, r)
	if !ok {
		return
	}
	if rt.Name == "" {
		rt.Name = name
	}
	if rt.Name != name {
		badRequest(w, "a route's name cannot be changed: create another route and delete this one")
		return
	}
	res, v, err := s.applyChange(r.Context(), m, tag, func(doc *config.Config) error {
		for i := range doc.Routes {
			if doc.Routes[i].Name == name {
				doc.Routes[i] = rt
				return nil
			}
		}
		return errChangeNotFound
	})
	if err != nil {
		s.writeRouteChangeError(w, err)
		return
	}
	routeWritten(w, http.StatusOK, name, res, v)
}

func (s *server) deleteRoute(w http.ResponseWriter, r *http.Request) {
	m := s.configManager(w)
	if m == nil {
		return
	}
	name := pathParam(r, "name")
	tag, ok := optionalIfMatch(w, r)
	if !ok {
		return
	}
	res, _, err := s.applyChange(r.Context(), m, tag, func(doc *config.Config) error {
		at := -1
		for i := range doc.Routes {
			if doc.Routes[i].Name == name {
				at = i
				break
			}
		}
		if at < 0 {
			return errChangeNotFound
		}
		var defaults []string
		for _, d := range []struct{ key, route string }{
			{"chat", doc.Defaults.Chat}, {"search", doc.Defaults.Search},
			{"image", doc.Defaults.Image}, {"video", doc.Defaults.Video},
		} {
			if d.route == name {
				defaults = append(defaults, d.key)
			}
		}
		var aliases []string
		for _, a := range sortedKeys(doc.Aliases) {
			if to := doc.Aliases[a]; to == name || to == "route:"+name {
				aliases = append(aliases, a)
			}
		}
		if len(defaults) > 0 || len(aliases) > 0 {
			return &routeRefsError{defaults: defaults, aliases: aliases}
		}
		doc.Routes = append(doc.Routes[:at], doc.Routes[at+1:]...)
		return nil
	})
	if err != nil {
		s.writeRouteChangeError(w, err)
		return
	}
	setETag(w, res.ETag)
	w.WriteHeader(http.StatusNoContent)
}

// writeRouteChangeError maps the errors of applyChange for a route.
func (s *server) writeRouteChangeError(w http.ResponseWriter, err error) {
	var rr *routeRefsError
	if errors.As(err, &rr) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": map[string]any{
			"type": "in_use", "message": "the route is still referenced by defaults or aliases; change them first",
			"references": map[string]any{"defaults": nonNil(rr.defaults), "aliases": nonNil(rr.aliases)}}})
		return
	}
	s.writeChangeError(w, "route", err)
}

func (s *server) adminSimulate(w http.ResponseWriter, r *http.Request) {
	if s.Router == nil {
		notAvailable(w, "the router")
		return
	}
	name := chi.URLParam(r, "name")
	attempts, err := s.Router.Simulate(s.Store.Current(), name)
	if errors.Is(err, router.ErrUnknownModel) {
		writeError(w, http.StatusNotFound, apiError{Type: "not_found", Message: "unknown model or route"})
		return
	}
	if err != nil {
		s.Log.Debug("simulate: cannot resolve route", "route", name, "err", err)
		badQuery(w, "cannot resolve route")
		return
	}
	if attempts == nil {
		attempts = []router.PlannedAttempt{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"route": name, "attempts": attempts})
}
