// SPDX-License-Identifier: Apache-2.0

// Package jsonpatch implements RFC 6902 (JSON Patch) and RFC 6901 (JSON
// Pointer) for Relay's configuration proposals.
//
// It is meant for documents that may carry secret references and for patches
// written by an AI assistant, so it is strict and quiet: Apply is atomic and
// never touches its inputs, every size and depth is bounded, and no error
// text ever repeats a value from the document or from the patch (a patch that
// fails to apply says which operation failed and why, not what it held).
package jsonpatch

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"sort"
	"strconv"
	"strings"
)

const (
	// MaxOps is the most operations one patch may hold.
	MaxOps = 200
	// MaxDocBytes bounds a document, a patch, and the document a patch builds.
	MaxDocBytes = 1 << 20
	// MaxDepth bounds the nesting of every document and operation value.
	MaxDepth = 64
)

// Op is one RFC 6902 operation. Value is raw JSON so that "null" (a real
// value) differs from an absent member.
type Op struct {
	Op    string          `json:"op"`
	Path  string          `json:"path"`
	From  string          `json:"from,omitempty"`
	Value json.RawMessage `json:"value,omitempty"`
}

// Error describes why a patch or one of its operations was refused. Index is
// the position of the operation (-1 when the problem is not one operation's).
// Error() names the operation and the reason only: it never includes the path,
// let alone a value, because a careless patch can put a secret in either.
type Error struct {
	Index    int
	Op, Path string
	Reason   string
}

func (e *Error) Error() string {
	var b strings.Builder
	b.WriteString("json patch")
	if e.Index >= 0 {
		fmt.Fprintf(&b, ": op %d", e.Index)
		if knownOps[e.Op] {
			b.WriteString(" (" + e.Op + ")")
		}
	}
	b.WriteString(": " + e.Reason)
	return b.String()
}

var knownOps = map[string]bool{"add": true, "remove": true, "replace": true, "move": true, "copy": true, "test": true}

func docError(reason string) *Error { return &Error{Index: -1, Reason: reason} }

// UnmarshalJSON decodes one operation strictly: members must not repeat, the
// ones this implementation reads must have the right type, and the members the
// operation needs must be present. Unrecognized members are ignored (RFC 6902
// section 4). Decoding a Proposal therefore gets the same checks as Parse.
func (o *Op) UnmarshalJSON(b []byte) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return docError("operation must be a JSON object")
	}
	var got Op
	var hasPath, hasValue, hasOp, hasFrom bool
	seen := map[string]bool{}
	for dec.More() {
		kt, err := dec.Token()
		key, ok := kt.(string)
		if err != nil || !ok {
			return docError("operation is not valid JSON")
		}
		if seen[key] {
			return docError("operation repeats a member")
		}
		seen[key] = true
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return docError("operation is not valid JSON")
		}
		str := func() (string, bool) {
			var s string
			if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
				return "", false
			}
			return s, true
		}
		switch key {
		case "op":
			if got.Op, ok = str(); !ok {
				return docError(`member "op" must be a string`)
			}
			hasOp = true
		case "path":
			if got.Path, ok = str(); !ok {
				return docError(`member "path" must be a string`)
			}
			hasPath = true
		case "from":
			if got.From, ok = str(); !ok {
				return docError(`member "from" must be a string`)
			}
			hasFrom = true
		case "value":
			if err := checkDepth(raw); err != nil {
				return err
			}
			got.Value = bytes.Clone(raw)
			hasValue = true
		}
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') {
		return docError("operation is not valid JSON")
	}
	switch {
	case !hasOp || !knownOps[got.Op]:
		return docError(`member "op" must be one of add, remove, replace, move, copy, test`)
	case !hasPath:
		return docError(`member "path" is required`)
	case (got.Op == "move" || got.Op == "copy") && !hasFrom:
		return docError(`member "from" is required`)
	case (got.Op == "add" || got.Op == "replace" || got.Op == "test") && !hasValue:
		return docError(`member "value" is required`)
	}
	*o = got
	return nil
}

// Parse decodes a JSON Patch document (a JSON array of operations). It refuses
// documents over MaxDocBytes and patches of more than MaxOps operations.
func Parse(b []byte) ([]Op, error) {
	if len(b) > MaxDocBytes {
		return nil, docError("patch is too large")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('[') {
		return nil, docError("patch must be a JSON array of operations")
	}
	ops := []Op{} // an empty patch is non-nil, so it differs from no patch
	for dec.More() {
		if len(ops) >= MaxOps {
			return nil, docError(fmt.Sprintf("patch has more than %d operations", MaxOps))
		}
		var op Op
		if err := dec.Decode(&op); err != nil {
			reason := "operation is not valid JSON"
			var pe *Error
			if errors.As(err, &pe) {
				reason = pe.Reason
			}
			return nil, &Error{Index: len(ops), Reason: reason}
		}
		if reason := shape(op); reason != "" { // a JSON null element decodes to the zero Op
			return nil, &Error{Index: len(ops), Reason: reason}
		}
		ops = append(ops, op)
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim(']') {
		return nil, docError("patch is not valid JSON")
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, docError("patch has content after the array")
	}
	return ops, nil
}

// shape returns why op cannot be applied whatever the document holds.
func shape(op Op) string {
	switch {
	case !knownOps[op.Op]:
		return "unknown operation"
	case (op.Op == "move" || op.Op == "copy") && op.From == "":
		return `"from" is required (and cannot be the document root)`
	case (op.Op == "add" || op.Op == "replace" || op.Op == "test") && len(op.Value) == 0:
		return `"value" is required`
	}
	return ""
}

// Apply applies ops to doc in order and returns the new document. It is
// atomic: if any operation fails the result is nil and the error says which
// one. doc and ops are never modified.
func Apply(doc []byte, ops []Op) ([]byte, error) {
	if len(ops) > MaxOps {
		return nil, docError(fmt.Sprintf("patch has more than %d operations", MaxOps))
	}
	root, err := decodeDoc(doc)
	if err != nil {
		return nil, err
	}
	st := &state{size: sizeOf(root)}
	for i, op := range ops {
		var reason error
		root, reason = st.apply(root, op)
		if reason != nil {
			return nil, &Error{Index: i, Op: op.Op, Path: op.Path, Reason: reason.Error()}
		}
		if st.size > MaxDocBytes {
			return nil, &Error{Index: i, Op: op.Op, Path: op.Path, Reason: "the document would grow beyond the size limit"}
		}
	}
	out, err := marshal(root)
	if err != nil {
		return nil, docError("result cannot be encoded")
	}
	if len(out) > MaxDocBytes {
		return nil, docError("the resulting document is too large")
	}
	return out, nil
}

// state tracks an upper bound of the document's encoded size, so that copy
// operations cannot multiply a document past the limit before it is encoded.
type state struct{ size int }

var (
	errNotFound = errors.New("path does not exist")
	errParent   = errors.New("the parent of the path does not exist or is not an object or array")
	errIndex    = errors.New("invalid array index")
	errRange    = errors.New("array index out of range")
	errDash     = errors.New(`"-" can only be the last token of the destination of add, move or copy`)
	errScalar   = errors.New("cannot descend into a value that is not an object or array")
	errRoot     = errors.New("the document root cannot be removed or moved")
	errPrefix   = errors.New(`"from" is a parent of "path": a value cannot be moved into itself`)
	errTest     = errors.New("test failed: the value differs")
	errValue    = errors.New(`"value" is missing, too deep or not valid JSON`)
	errSize     = errors.New(`"value" is too large`)
)

func (st *state) value(op Op) (any, error) {
	switch {
	case len(op.Value) == 0:
		return nil, errValue
	case len(op.Value) > MaxDocBytes:
		return nil, errSize
	}
	if checkDepth(op.Value) != nil {
		return nil, errValue
	}
	v, err := decodeDoc(op.Value)
	if err != nil {
		return nil, errValue
	}
	return v, nil
}

func (st *state) apply(root any, op Op) (any, error) {
	if !knownOps[op.Op] {
		return nil, errors.New("unknown operation")
	}
	path, err := parsePointer(op.Path)
	if err != nil {
		return nil, err
	}
	switch op.Op {
	case "add":
		v, err := st.value(op)
		if err != nil {
			return nil, err
		}
		root, err = addAt(root, path, v)
		if err != nil {
			return nil, err
		}
		st.size += sizeOf(v)
		return root, nil
	case "replace":
		v, err := st.value(op)
		if err != nil {
			return nil, err
		}
		root, old, err := replaceAt(root, path, v)
		if err != nil {
			return nil, err
		}
		st.size += sizeOf(v) - sizeOf(old)
		return root, nil
	case "remove":
		if len(path) == 0 {
			return nil, errRoot
		}
		root, old, err := removeAt(root, path)
		if err != nil {
			return nil, err
		}
		st.size -= sizeOf(old)
		return root, nil
	case "test":
		v, err := st.value(op)
		if err != nil {
			return nil, err
		}
		got, err := getAt(root, path)
		if err != nil {
			return nil, err
		}
		if !equal(got, v) {
			return nil, errTest
		}
		return root, nil
	}
	// move and copy
	if op.From == "" {
		return nil, errRoot
	}
	from, err := parsePointer(op.From)
	if err != nil {
		return nil, err
	}
	if op.Op == "copy" {
		v, err := getAt(root, from)
		if err != nil {
			return nil, err
		}
		v = clone(v)
		root, err = addAt(root, path, v)
		if err != nil {
			return nil, err
		}
		st.size += sizeOf(v)
		return root, nil
	}
	if len(path) > len(from) && equalTokens(from, path[:len(from)]) {
		return nil, errPrefix
	}
	if len(path) == len(from) && equalTokens(from, path) {
		if _, err := getAt(root, from); err != nil {
			return nil, err
		}
		return root, nil
	}
	root, v, err := removeAt(root, from)
	if err != nil {
		return nil, err
	}
	return addAt(root, path, v)
}

func equalTokens(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// parsePointer splits an RFC 6901 pointer into unescaped reference tokens.
func parsePointer(p string) ([]string, error) {
	if p == "" {
		return nil, nil
	}
	if p[0] != '/' {
		return nil, errors.New("a path must be empty or start with /")
	}
	parts := strings.Split(p[1:], "/")
	for i, s := range parts {
		if !strings.Contains(s, "~") {
			continue
		}
		var b strings.Builder
		for j := 0; j < len(s); j++ {
			if s[j] != '~' {
				b.WriteByte(s[j])
				continue
			}
			j++
			switch {
			case j < len(s) && s[j] == '0':
				b.WriteByte('~')
			case j < len(s) && s[j] == '1':
				b.WriteByte('/')
			default:
				return nil, errors.New(`invalid escape in path ("~" must be followed by 0 or 1)`)
			}
		}
		parts[i] = b.String()
	}
	return parts, nil
}

func escapeToken(s string) string {
	return strings.NewReplacer("~", "~0", "/", "~1").Replace(s)
}

// parseIndex reads an array index: no sign, no leading zero, at most 9 digits.
func parseIndex(tok string) (int, error) {
	if tok == "-" {
		return 0, errDash
	}
	if tok == "" || len(tok) > 9 || (len(tok) > 1 && tok[0] == '0') {
		return 0, errIndex
	}
	for i := 0; i < len(tok); i++ {
		if tok[i] < '0' || tok[i] > '9' {
			return 0, errIndex
		}
	}
	n, err := strconv.Atoi(tok)
	if err != nil {
		return 0, errIndex
	}
	return n, nil
}

// childOf returns the existing child of node named by tok.
func childOf(node any, tok string) (any, error) {
	switch n := node.(type) {
	case map[string]any:
		v, ok := n[tok]
		if !ok {
			return nil, errNotFound
		}
		return v, nil
	case []any:
		i, err := parseIndex(tok)
		if err != nil {
			return nil, err
		}
		if i >= len(n) {
			return nil, errRange
		}
		return n[i], nil
	}
	return nil, errScalar
}

func setChild(node any, tok string, v any) {
	switch n := node.(type) {
	case map[string]any:
		n[tok] = v
	case []any:
		i, _ := parseIndex(tok) // childOf validated it
		n[i] = v
	}
}

func getAt(node any, toks []string) (any, error) {
	for _, t := range toks {
		var err error
		if node, err = childOf(node, t); err != nil {
			return nil, err
		}
	}
	return node, nil
}

// descend runs fn on the parent container of the last token and stores the
// (possibly re-sliced) result back up the chain.
func descend(node any, toks []string, fn func(parent any, last string) (any, error)) (any, error) {
	if len(toks) == 1 {
		return fn(node, toks[0])
	}
	child, err := childOf(node, toks[0])
	if err != nil {
		if len(toks) > 1 && (errors.Is(err, errNotFound) || errors.Is(err, errRange) || errors.Is(err, errScalar)) {
			return nil, errParent
		}
		return nil, err
	}
	nc, err := descend(child, toks[1:], fn)
	if err != nil {
		return nil, err
	}
	setChild(node, toks[0], nc)
	return node, nil
}

func addAt(root any, toks []string, val any) (any, error) {
	if len(toks) == 0 {
		return val, nil
	}
	return descend(root, toks, func(parent any, last string) (any, error) {
		switch n := parent.(type) {
		case map[string]any:
			n[last] = val
			return n, nil
		case []any:
			if last == "-" {
				return append(n, val), nil
			}
			i, err := parseIndex(last)
			if err != nil {
				return nil, err
			}
			if i > len(n) {
				return nil, errRange
			}
			n = append(n, nil)
			copy(n[i+1:], n[i:])
			n[i] = val
			return n, nil
		}
		return nil, errParent
	})
}

func removeAt(root any, toks []string) (newRoot, removed any, err error) {
	newRoot, err = descend(root, toks, func(parent any, last string) (any, error) {
		switch n := parent.(type) {
		case map[string]any:
			v, ok := n[last]
			if !ok {
				return nil, errNotFound
			}
			removed = v
			delete(n, last)
			return n, nil
		case []any:
			i, err := parseIndex(last)
			if err != nil {
				return nil, err
			}
			if i >= len(n) {
				return nil, errRange
			}
			removed = n[i]
			return append(n[:i], n[i+1:]...), nil
		}
		return nil, errScalar
	})
	return newRoot, removed, err
}

func replaceAt(root any, toks []string, val any) (newRoot, old any, err error) {
	if len(toks) == 0 {
		return val, root, nil
	}
	newRoot, err = descend(root, toks, func(parent any, last string) (any, error) {
		switch n := parent.(type) {
		case map[string]any:
			v, ok := n[last]
			if !ok {
				return nil, errNotFound
			}
			old = v
			n[last] = val
			return n, nil
		case []any:
			i, err := parseIndex(last)
			if err != nil {
				return nil, err
			}
			if i >= len(n) {
				return nil, errRange
			}
			old = n[i]
			n[i] = val
			return n, nil
		}
		return nil, errScalar
	})
	return newRoot, old, err
}

// checkDepth refuses raw JSON nested deeper than MaxDepth without recursing.
func checkDepth(b []byte) error {
	depth, inStr, esc := 0, false, false
	for _, c := range b {
		if inStr {
			switch {
			case esc:
				esc = false
			case c == '\\':
				esc = true
			case c == '"':
				inStr = false
			}
			continue
		}
		switch c {
		case '"':
			inStr = true
		case '[', '{':
			if depth++; depth > MaxDepth {
				return docError(fmt.Sprintf("JSON is nested deeper than %d levels", MaxDepth))
			}
		case ']', '}':
			depth--
		}
	}
	return nil
}

// decodeDoc decodes exactly one JSON value, keeping numbers as written.
func decodeDoc(b []byte) (any, error) {
	if len(b) > MaxDocBytes {
		return nil, docError("document is too large")
	}
	if err := checkDepth(b); err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, docError("document is not valid JSON")
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, docError("document is not a single valid JSON value")
	}
	return v, nil
}

func marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func clone(v any) any {
	switch x := v.(type) {
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			m[k] = clone(e)
		}
		return m
	case []any:
		s := make([]any, len(x))
		for i, e := range x {
			s[i] = clone(e)
		}
		return s
	}
	return v
}

// sizeOf estimates the encoded size of v from above.
func sizeOf(v any) int {
	switch x := v.(type) {
	case nil:
		return 4
	case bool:
		return 5
	case string:
		return len(x) + 2
	case json.Number:
		return len(x)
	case map[string]any:
		n := 2
		for k, e := range x {
			n += len(k) + 4 + sizeOf(e)
		}
		return n
	case []any:
		n := 2
		for _, e := range x {
			n += 1 + sizeOf(e)
		}
		return n
	}
	return 0
}

// equal compares two decoded JSON values. Numbers compare by value.
func equal(a, b any) bool {
	switch x := a.(type) {
	case nil:
		return b == nil
	case bool:
		y, ok := b.(bool)
		return ok && x == y
	case string:
		y, ok := b.(string)
		return ok && x == y
	case json.Number:
		y, ok := b.(json.Number)
		return ok && numEqual(x, y)
	case map[string]any:
		y, ok := b.(map[string]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for k, e := range x {
			f, ok := y[k]
			if !ok || !equal(e, f) {
				return false
			}
		}
		return true
	case []any:
		y, ok := b.([]any)
		if !ok || len(x) != len(y) {
			return false
		}
		for i := range x {
			if !equal(x[i], y[i]) {
				return false
			}
		}
		return true
	}
	return false
}

// maxExp bounds the decimal exponent of numbers compared exactly.
const maxExp = 400

// exactRat parses a JSON number as an exact rational when its text and
// exponent are small enough not to build a huge value.
func exactRat(n string) (*big.Rat, bool) {
	if len(n) > 400 {
		return nil, false
	}
	if i := strings.IndexAny(n, "eE"); i >= 0 {
		exp, err := strconv.Atoi(n[i+1:])
		if err != nil || exp > maxExp || exp < -maxExp {
			return nil, false
		}
	}
	r, ok := new(big.Rat).SetString(n)
	return r, ok
}

// numEqual compares numbers exactly (big rationals) when both are of bounded
// length and exponent, and as float64 beyond that.
func numEqual(a, b json.Number) bool {
	if a == b {
		return true
	}
	if x, ok := exactRat(string(a)); ok {
		if y, ok := exactRat(string(b)); ok {
			return x.Cmp(y) == 0
		}
	}
	fa, err1 := strconv.ParseFloat(string(a), 64)
	fb, err2 := strconv.ParseFloat(string(b), 64)
	return err1 == nil && err2 == nil && fa == fb
}

// Diff returns a patch that turns before into after: Apply(before, Diff(before,
// after)) equals after as JSON. Objects are compared member by member and
// arrays position by position, so reordering an array yields a replace per
// changed position. When a container changes so much that replacing it is
// no bigger than the operations, it is replaced as a whole.
func Diff(before, after []byte) ([]Op, error) {
	a, err := decodeDoc(before)
	if err != nil {
		return nil, err
	}
	b, err := decodeDoc(after)
	if err != nil {
		return nil, err
	}
	d := &differ{}
	ops := d.diff("", a, b)
	if d.err != nil {
		return nil, docError("difference cannot be encoded")
	}
	if ops == nil {
		ops = []Op{} // marshals as [], a valid empty patch
	}
	return ops, nil
}

type differ struct{ err error }

func (d *differ) raw(v any) json.RawMessage {
	b, err := marshal(v)
	if err != nil && d.err == nil {
		d.err = err
	}
	return b
}

func (d *differ) diff(path string, a, b any) []Op {
	if equal(a, b) {
		return nil
	}
	switch x := a.(type) {
	case map[string]any:
		if y, ok := b.(map[string]any); ok {
			keys := make([]string, 0, len(x)+len(y))
			for k := range x {
				keys = append(keys, k)
			}
			for k := range y {
				if _, ok := x[k]; !ok {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys)
			var ops []Op
			for _, k := range keys {
				p := path + "/" + escapeToken(k)
				xv, inA := x[k]
				yv, inB := y[k]
				switch {
				case inA && inB:
					ops = append(ops, d.diff(p, xv, yv)...)
				case inA:
					ops = append(ops, Op{Op: "remove", Path: p})
				default:
					ops = append(ops, Op{Op: "add", Path: p, Value: d.raw(yv)})
				}
			}
			return d.collapse(path, ops, b)
		}
	case []any:
		if y, ok := b.([]any); ok {
			var ops []Op
			m := min(len(x), len(y))
			for i := 0; i < m; i++ {
				ops = append(ops, d.diff(path+"/"+strconv.Itoa(i), x[i], y[i])...)
			}
			for i := len(x) - 1; i >= m; i-- { // from the end, so indexes stay valid
				ops = append(ops, Op{Op: "remove", Path: path + "/" + strconv.Itoa(i)})
			}
			for i := m; i < len(y); i++ {
				ops = append(ops, Op{Op: "add", Path: path + "/" + strconv.Itoa(i), Value: d.raw(y[i])})
			}
			return d.collapse(path, ops, b)
		}
	}
	return []Op{{Op: "replace", Path: path, Value: d.raw(b)}}
}

// collapse swaps a long list of small operations for one replace when that is
// not larger.
func (d *differ) collapse(path string, ops []Op, whole any) []Op {
	if len(ops) <= 10 {
		return ops
	}
	cost := func(o Op) int { return 30 + len(o.Path) + len(o.From) + len(o.Value) }
	total := 0
	for _, o := range ops {
		total += cost(o)
	}
	rep := Op{Op: "replace", Path: path, Value: d.raw(whole)}
	if total >= cost(rep) {
		return []Op{rep}
	}
	return ops
}
