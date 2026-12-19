// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/spf13/cobra"
	"golang.org/x/term"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

// toolHTTPTimeout bounds one request to the relay. Video submits and images
// can take minutes; the relay enforces its own, shorter deadlines.
const toolHTTPTimeout = 30 * time.Minute

// maxDownloadBytes caps one downloaded file. The relay stores at most 512 MiB.
const maxDownloadBytes = 1 << 30

var (
	relayFileIDRe  = regexp.MustCompile(`^file_[0-9A-HJKMNP-TV-Z]{26}$`)
	relayFileURLRe = regexp.MustCompile(`^/frapto/v1/files/(file_[0-9A-HJKMNP-TV-Z]{26})$`)
	relayJobIDRe   = regexp.MustCompile(`^job_[0-9A-HJKMNP-TV-Z]{26}$`)
)

// relayClient talks to the running relay with its Bearer token. It follows no
// redirects: the relay never redirects, so a 3xx means something other than
// the relay answered, and the token must not travel on.
type relayClient struct {
	base  string
	token string
	hc    *http.Client
}

func newRelayClient(info discovery.Info) *relayClient {
	return &relayClient{
		base:  strings.TrimRight(info.BaseURL, "/"),
		token: info.Token,
		hc: &http.Client{
			Timeout:       toolHTTPTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// connectRelay finds the running relay the same way `chat` does (discovery
// file, or FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN).
func connectRelay(cmd *cobra.Command) (*relayClient, error) {
	d, err := paths.Resolve()
	if err != nil {
		return nil, err
	}
	info, err := discovery.Discover(cmd.Context(), d.DiscoveryFile(), nil)
	if errors.Is(err, discovery.ErrNotRunning) {
		return nil, fmt.Errorf("%s needs a running relay: %w", cmd.CommandPath(), err)
	}
	if err != nil {
		return nil, err
	}
	return newRelayClient(info), nil
}

func (c *relayClient) newRequest(ctx context.Context, method, path string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	return req, nil
}

// doRaw sends body (JSON-encoded when not nil) and returns the response body
// of a 2xx answer. Any other answer becomes an error built from the relay's
// error object only: the token, the request body and a non-JSON response body
// never appear in it.
func (c *relayClient) doRaw(ctx context.Context, method, path string, body any) ([]byte, error) {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := c.newRequest(ctx, method, path, rd)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, netErr(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, toolHTTPError(resp)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, fmt.Errorf("read relay response: %w", err)
	}
	return b, nil
}

// doJSON is doRaw followed by decoding the response into out (when not nil).
func (c *relayClient) doJSON(ctx context.Context, method, path string, body, out any) error {
	b, err := c.doRaw(ctx, method, path, body)
	if err != nil {
		return err
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(b, out); err != nil {
		return fmt.Errorf("decode relay response: %w", err)
	}
	return nil
}

// netErr wraps a transport error. net/http's message names the relay address
// and path, never the token (it travels in a header) or a request body.
func netErr(err error) error { return fmt.Errorf("call relay: %w", err) }

// toolHTTPError describes a failed relay response: status, the relay's error
// type and message, and the targets it tried. A body that is not the relay's
// error object is not echoed.
func toolHTTPError(resp *http.Response) error {
	var e struct {
		Error struct {
			Type     string `json:"type"`
			Message  string `json:"message"`
			Attempts []struct {
				Target string `json:"target"`
				Class  string `json:"class"`
			} `json:"attempts"`
		} `json:"error"`
	}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if json.Unmarshal(b, &e) != nil || e.Error.Type == "" {
		return fmt.Errorf("relay returned %s", resp.Status)
	}
	msg := fmt.Sprintf("relay returned %d %s", resp.StatusCode, cleanText(e.Error.Type, 64))
	if e.Error.Message != "" {
		msg += ": " + cleanText(e.Error.Message, 300)
	}
	if len(e.Error.Attempts) > 0 {
		var parts []string
		for _, a := range e.Error.Attempts {
			parts = append(parts, cleanText(a.Target, 64)+"="+cleanText(a.Class, 32))
		}
		msg += " (tried: " + strings.Join(parts, ", ") + ")"
	}
	return errors.New(msg)
}

// cleanText makes s safe to print to a terminal: control and format
// characters (bidi overrides, zero-width characters) are dropped, so an escape
// sequence or a reordering trick in a web page title cannot drive the terminal, line breaks and tabs become one space, and the text is cut to max
// characters.
func cleanText(s string, max int) string {
	var b strings.Builder
	n := 0
	for _, r := range s {
		switch {
		case r == '\n' || r == '\r' || r == '\t':
			r = ' '
		case unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == '\u2028' || r == '\u2029':
			continue
		}
		if n >= max {
			b.WriteString("…")
			break
		}
		b.WriteRune(r)
		n++
	}
	return b.String()
}

// fileIDFromURL accepts only the relay's own relative file path, and returns
// the file ID in it. Anything else (an absolute URL, another path) is refused,
// so a file is only ever fetched from the relay we are talking to and named
// after its ID.
func fileIDFromURL(u string) (string, error) {
	m := relayFileURLRe.FindStringSubmatch(u)
	if m == nil {
		return "", errors.New("the relay returned an unexpected file location")
	}
	return m[1], nil
}

var extByMIME = map[string]string{
	"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4",
}

// savedFile is a downloaded file.
type savedFile struct {
	ID    string `json:"id"`
	Path  string `json:"path"`
	MIME  string `json:"mime"`
	Bytes int64  `json:"bytes"`
}

// prepareOutDir validates the output directory and creates it (0700) when it
// is missing. A symbolic link, or anything that is not a directory, is refused.
// An empty dir means the current directory.
func prepareOutDir(dir string) (string, error) {
	if dir == "" {
		dir = "."
	}
	fi, err := os.Lstat(dir)
	switch {
	case errors.Is(err, os.ErrNotExist):
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return "", fmt.Errorf("create output directory: %w", err)
		}
		return dir, nil
	case err != nil:
		return "", fmt.Errorf("output directory: %w", err)
	case fi.Mode()&os.ModeSymlink != 0:
		return "", fmt.Errorf("refusing to use %s: it is a symbolic link", dir)
	case !fi.IsDir():
		return "", fmt.Errorf("%s is not a directory", dir)
	}
	return dir, nil
}

// saveFile writes r (at most maxDownloadBytes) to DIR/<id><ext> and returns its
// path and size. The name is built only from the file ID (which must have the
// relay's file_<ULID> form) and an extension chosen from mimeType, never from
// anything else the server said. The file is created exclusively (0600): an
// existing file or symbolic link at that name is an error, never overwritten
// or followed. A failed or oversized download leaves nothing behind.
func saveFile(dir, id, mimeType string, r io.Reader) (string, int64, error) {
	if !relayFileIDRe.MatchString(id) {
		return "", 0, errors.New("invalid file id")
	}
	dir, err := prepareOutDir(dir)
	if err != nil {
		return "", 0, err
	}
	ext := ".bin"
	if mt, _, err := mime.ParseMediaType(mimeType); err == nil {
		if e, ok := extByMIME[mt]; ok {
			ext = e
		}
	}
	path := filepath.Join(dir, id+ext)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) {
		return "", 0, fmt.Errorf("refusing to overwrite %s: it already exists", path)
	}
	if err != nil {
		return "", 0, fmt.Errorf("create %s: %w", path, err)
	}
	n, err := io.Copy(f, io.LimitReader(r, maxDownloadBytes+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > maxDownloadBytes {
		err = errors.New("the file is too large")
	}
	if err != nil {
		_ = os.Remove(path) // created by this call (O_EXCL), so it is ours to remove
		return "", 0, fmt.Errorf("save %s: %w", path, err)
	}
	return path, n, nil
}

// download fetches /frapto/v1/files/{id} from the relay (with the token, on
// the relay's own address only) and saves it under dir.
func (c *relayClient) download(ctx context.Context, id, dir string) (savedFile, error) {
	if !relayFileIDRe.MatchString(id) {
		return savedFile{}, errors.New("invalid file id")
	}
	req, err := c.newRequest(ctx, http.MethodGet, "/frapto/v1/files/"+id, nil)
	if err != nil {
		return savedFile{}, err
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return savedFile{}, netErr(err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return savedFile{}, toolHTTPError(resp)
	}
	mt := resp.Header.Get("Content-Type")
	path, n, err := saveFile(dir, id, mt, resp.Body)
	if err != nil {
		return savedFile{}, err
	}
	if base, _, perr := mime.ParseMediaType(mt); perr == nil {
		mt = base
	}
	return savedFile{ID: id, Path: path, MIME: mt, Bytes: n}, nil
}

// stdinIsTerminal reports whether r is an interactive terminal. Tests replace it.
var stdinIsTerminal = func(r io.Reader) bool {
	f, ok := r.(*os.File)
	return ok && term.IsTerminal(int(f.Fd()))
}
