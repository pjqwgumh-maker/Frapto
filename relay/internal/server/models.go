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
// plus the scripted models of fake providers.
func (s *server) models(w http.ResponseWriter, _ *http.Request) {
	c := s.Store.Current()
	data := []modelEntry{}
	seen := map[string]bool{}
	add := func(id, owner string) {
		if !seen[id] {
			seen[id] = true
			data = append(data, modelEntry{ID: id, Object: "model", OwnedBy: owner})
		}
	}
	for _, r := range c.Routes {
		add("route:"+r.Name, "frapto")
	}
	for _, r := range c.Routes {
		for _, t := range r.Targets {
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
	writeJSON(w, http.StatusOK, map[string]any{"object": "list", "data": data})
}
