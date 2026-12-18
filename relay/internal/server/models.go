// SPDX-License-Identifier: Apache-2.0
package server

import (
	"net/http"
	"strings"
)

type modelEntry struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	OwnedBy string `json:"owned_by"`
}

// models lists routes as route:<name> and every provider/model they reference,
// plus the scripted models of fake providers and the models synced from
// providers that are still configured.
func (s *server) models(w http.ResponseWriter, r *http.Request) {
	c := s.Store.Current()
	data := []modelEntry{}
	seen := map[string]bool{}
	add := func(id, owner string) {
		if !seen[id] {
			seen[id] = true
			data = append(data, modelEntry{ID: id, Object: "model", OwnedBy: owner})
		}
	}
	for _, rt := range c.Routes {
		add("route:"+rt.Name, "frapto")
	}
	for _, rt := range c.Routes {
		for _, t := range rt.Targets {
			if pid, _, ok := strings.Cut(t.Model, "/"); ok {
				add(t.Model, pid)
			}
		}
	}
	for _, p := range c.Providers {
		if p.Type == "fake" && p.Fake != nil {
			for _, m := range p.Fake.Models {
				add(p.ID+"/"+m, p.ID)
			}
		}
	}
	if s.Models != nil {
		synced, err := s.Models.Models(r.Context())
		if err != nil {
			s.Log.Warn("list synced models failed", "error", err)
		}
		for _, m := range synced {
			if _, ok := c.Provider(m.Provider); ok {
				add(m.Provider+"/"+m.Model, m.Provider)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": data})
}
