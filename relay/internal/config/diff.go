// SPDX-License-Identifier: Apache-2.0

package config

import (
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
)

// Change is one human-readable difference between two configs. Path names
// the thing that changed by identity rather than position: providers by id,
// routes by name, for example providers[id=groq].keys[0] or
// routes[name=fast].targets[1].model. Targets and keys have no identity, so
// they are addressed by index. Op is add, remove, replace or reorder (the same
// items in a different order: Before and After then hold the whole list).
// Before and After are plain JSON values (strings, numbers, bools, lists and
// objects); Before is absent for add and After for remove.
type Change struct {
	Path   string `json:"path"`
	Op     string `json:"op"`
	Before any    `json:"before,omitempty"`
	After  any    `json:"after,omitempty"`
}

// identityKeys names the field that identifies the items of the root lists.
var identityKeys = map[string]string{"providers": "id", "routes": "name"}

// expandable maps are compared entry by entry even when the whole section is
// new or gone, so adding the first alias reads as one alias, not a section.
var expandable = map[string]bool{"server": true, "defaults": true, "policy": true, "aliases": true}

// Diff lists what differs between two configs, in a stable order (keys sorted;
// within a list: removed or changed items in the old order, then added ones).
// Both are compared as their JSON documents, so unset and empty are the same.
// A nil config is an empty one.
func Diff(before, after *Config) []Change {
	var out []Change
	d := differ{out: &out}
	d.object("", tree(before), tree(after), true)
	return out
}

func tree(c *Config) map[string]any {
	m := map[string]any{}
	if c == nil {
		return m
	}
	b, err := json.Marshal(c)
	if err != nil {
		return m
	}
	_ = json.Unmarshal(b, &m) // cannot fail: b is what json just produced
	return m
}

type differ struct{ out *[]Change }

func (d differ) add(path, op string, before, after any) {
	*d.out = append(*d.out, Change{Path: path, Op: op, Before: before, After: after})
}

func join(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

func (d differ) object(path string, b, a map[string]any, root bool) {
	keys := make([]string, 0, len(a))
	for k := range b {
		keys = append(keys, k)
	}
	for k := range a {
		if _, ok := b[k]; !ok {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		p := join(path, k)
		bv, inB := b[k]
		av, inA := a[k]
		if root {
			if idKey, ok := identityKeys[k]; ok {
				bl, _ := bv.([]any)
				al, _ := av.([]any)
				d.identityList(p, k, idKey, bl, al)
				continue
			}
		}
		d.value(p, bv, av, inB, inA, root && expandable[k] || !root && k == "headers")
	}
}

// value compares one slot that may be missing on either side. expand makes a
// missing object count as an empty one.
func (d differ) value(path string, b, a any, inB, inA, expand bool) {
	bm, bIsMap := b.(map[string]any)
	am, aIsMap := a.(map[string]any)
	switch {
	case inB && inA && bIsMap && aIsMap:
		d.object(path, bm, am, false)
	case expand && !inB && aIsMap:
		d.object(path, map[string]any{}, am, false)
	case expand && !inA && bIsMap:
		d.object(path, bm, map[string]any{}, false)
	case !inB:
		d.add(path, "add", nil, a)
	case !inA:
		d.add(path, "remove", b, nil)
	default:
		bs, bIsList := b.([]any)
		as, aIsList := a.([]any)
		if bIsList && aIsList {
			d.list(path, bs, as)
			return
		}
		if !reflect.DeepEqual(b, a) {
			d.add(path, "replace", b, a)
		}
	}
}

// list compares two lists position by position, unless they hold the same
// items in a different order.
func (d differ) list(path string, b, a []any) {
	if reflect.DeepEqual(b, a) {
		return
	}
	if sameItems(b, a) {
		d.add(path, "reorder", b, a)
		return
	}
	for i := 0; i < len(b) || i < len(a); i++ {
		p := fmt.Sprintf("%s[%d]", path, i)
		switch {
		case i >= len(a):
			d.add(p, "remove", b[i], nil)
		case i >= len(b):
			d.add(p, "add", nil, a[i])
		default:
			d.value(p, b[i], a[i], true, true, false)
		}
	}
}

// sameItems reports whether two lists hold the same items (as multisets).
func sameItems(b, a []any) bool {
	if len(b) != len(a) || len(b) < 2 {
		return false
	}
	count := map[string]int{}
	for _, x := range b {
		count[canon(x)]++
	}
	for _, x := range a {
		count[canon(x)]--
	}
	for _, n := range count {
		if n != 0 {
			return false
		}
	}
	return true
}

func canon(v any) string {
	b, _ := json.Marshal(v) // maps marshal with sorted keys
	return string(b)
}

// identityList compares a root list whose items have an identity (providers by
// id, routes by name). If any item lacks one, or two share one, the list is
// compared by position instead.
func (d differ) identityList(path, name, idKey string, b, a []any) {
	idsOf := func(l []any) ([]string, map[string]map[string]any, bool) {
		ids := make([]string, len(l))
		byID := make(map[string]map[string]any, len(l))
		for i, x := range l {
			m, ok := x.(map[string]any)
			if !ok {
				return nil, nil, false
			}
			id, ok := m[idKey].(string)
			if !ok || id == "" {
				return nil, nil, false
			}
			if _, dup := byID[id]; dup {
				return nil, nil, false
			}
			ids[i], byID[id] = id, m
		}
		return ids, byID, true
	}
	bIDs, bBy, okB := idsOf(b)
	aIDs, aBy, okA := idsOf(a)
	if !okB || !okA {
		d.list(path, b, a)
		return
	}
	for _, id := range bIDs {
		p := fmt.Sprintf("%s[%s=%s]", path, idKey, id)
		if am, ok := aBy[id]; ok {
			d.object(p, bBy[id], am, false)
		} else {
			d.add(p, "remove", bBy[id], nil)
		}
	}
	for _, id := range aIDs {
		if _, ok := bBy[id]; !ok {
			d.add(fmt.Sprintf("%s[%s=%s]", path, idKey, id), "add", nil, aBy[id])
		}
	}
	// Same items in a different order is its own change. Items only on one
	// side do not take part.
	var bc, ac []any
	for _, id := range bIDs {
		if _, ok := aBy[id]; ok {
			bc = append(bc, id)
		}
	}
	for _, id := range aIDs {
		if _, ok := bBy[id]; ok {
			ac = append(ac, id)
		}
	}
	if len(bc) > 1 && !reflect.DeepEqual(bc, ac) {
		d.add(path, "reorder", bc, ac)
	}
}
