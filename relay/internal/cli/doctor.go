// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/zalando/go-keyring"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/probe"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

const (
	checkOK   = "ok"
	checkWarn = "warn"
	checkFail = "fail"

	maxClockSkew = 30 * time.Second
	defaultPort  = "127.0.0.1:4141"
)

type check struct {
	Name   string `json:"name"`
	Status string `json:"status"`
	Detail string `json:"detail,omitempty"`
}

var checkMark = map[string]string{checkOK: "✔", checkWarn: "!", checkFail: "✖"}

// runDoctor runs every check in order. Details never include key values,
// key references' values or upstream URLs.
func runDoctor(ctx context.Context, d paths.Dirs) []check {
	var out []check
	add := func(name, status, detail string) { out = append(out, check{name, status, detail}) }

	cfg, err := config.Load(d.ConfigFile())
	if err != nil {
		add("config", checkFail, strings.ReplaceAll(err.Error(), "\n", "; "))
	} else {
		add("config", checkOK, d.ConfigFile())
	}

	for _, dir := range []string{d.Config, d.Data, d.Run} {
		fi, err := os.Stat(dir)
		switch {
		case errors.Is(err, os.ErrNotExist):
			add("directory "+dir, checkWarn, "missing (created on first start)")
		case err != nil:
			add("directory "+dir, checkFail, err.Error())
		case !fi.IsDir():
			add("directory "+dir, checkFail, "not a directory")
		case runtime.GOOS != "windows" && fi.Mode().Perm()&0o077 != 0:
			add("directory "+dir, checkFail, fmt.Sprintf("permissions %o, want 700", fi.Mode().Perm()))
		default:
			add("directory "+dir, checkOK, "")
		}
	}

	if _, err := keyring.Get(secrets.KeychainService, "frapto-doctor-probe"); err == nil || errors.Is(err, keyring.ErrNotFound) {
		add("keychain", checkOK, "available")
	} else {
		add("keychain", checkWarn, "unavailable; keys fall back to secrets.toml")
	}

	info, running, err := runningRelay(ctx, d)
	switch {
	case err != nil:
		add("relay", checkFail, err.Error())
	case running:
		add("relay", checkOK, fmt.Sprintf("running at %s (pid %d)", info.BaseURL, info.PID))
	default:
		add("relay", checkWarn, "not running")
	}

	if !running {
		if ln, err := net.Listen("tcp", defaultPort); err != nil {
			add("port 4141", checkWarn, "in use; the relay will pick the next free port")
		} else {
			_ = ln.Close()
			add("port 4141", checkOK, "free")
		}
	}

	if cfg != nil {
		out = append(out, checkProviderKeys(ctx, d, cfg)...)
		out = append(out, checkChatDailyCaps(cfg)...)
	}

	if running {
		out = append(out, checkClock(ctx, info))
	}
	return out
}

// checkProviderKeys checks every provider through the shared probe
// (internal/probe), the same one the Admin API's :test endpoints use. A chat
// provider is asked for its models with each of its keys; a search, image or
// video provider only has its keys resolved, because tool APIs bill per call
// and have no free "list models" probe.
func checkProviderKeys(ctx context.Context, d paths.Dirs, cfg *config.Config) []check {
	res := &secrets.Resolver{SecretsFile: d.SecretsFile()}
	pr := probe.NewProber(builtin.NewRegistry(cfg.Policy), res)
	// A key the operator disabled is skipped, as the Relay itself would skip it.
	var out []check
	disabled, err := disabledKeys(ctx, d)
	if err != nil {
		out = append(out, check{"disabled keys", checkWarn, "cannot read relay.db; keys the operator disabled may be probed"})
	}
	if len(disabled) > 0 {
		pr.Disabled = func(ref string) bool { return disabled[ref] }
	}
	for i := range cfg.Providers {
		out = append(out, checkProvider(ctx, pr, &cfg.Providers[i]))
	}
	return out
}

// disabledKeys reads the references of the disabled keys from the database,
// read-only (doctor must not migrate a database a running relay owns). A
// database that does not exist has none; one that cannot be read is an error.
func disabledKeys(ctx context.Context, d paths.Dirs) (map[string]bool, error) {
	path := filepath.Join(d.Data, "relay.db")
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	refs, err := store.ReadDisabledKeys(ctx, path)
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(refs))
	for _, r := range refs {
		out[r] = true
	}
	return out, nil
}

// checkProvider turns one provider's probe into a doctor check. Details name a
// class and a status, never a message, URL or value.
func checkProvider(ctx context.Context, pr *probe.Prober, p *config.Provider) check {
	name := "provider " + p.ID
	tool := p.Category != "" && p.Category != "chat"
	if tool && len(p.Keys) == 0 {
		if p.Type == "fake" {
			return check{name, checkOK, "no key needed"}
		}
		return check{name, checkWarn, "no key configured"}
	}
	r, err := pr.Provider(ctx, p)
	if err != nil {
		return check{name, checkFail, "unreachable"}
	}
	if !tool && r.Kind == probe.KindResolveOnly {
		return check{name, checkWarn, "cannot check (adapter does not list models)"}
	}
	if r.Class == probe.ClassKeyDisabled {
		return check{name, checkWarn, "every key is disabled (skipped)"}
	}
	disabled := 0
	for _, k := range r.Keys {
		if k.Disabled {
			disabled++
		}
	}
	for i, k := range r.Keys {
		if k.Disabled {
			continue
		}
		switch k.Class {
		case probe.ClassKeyInvalid:
			return check{name, checkFail, "invalid key reference"}
		case probe.ClassKeyUnavailable:
			// The probe names a file reference by its file name only; doctor runs
			// on the user's own machine and has always shown the whole name.
			kn := k.Name
			if len(r.Keys) == len(p.Keys) {
				if ref, err := secrets.ParseRef(p.Keys[i]); err == nil {
					kn = ref.Name
				}
			}
			return check{name, checkFail, "key " + kn + " not found"}
		}
	}
	if r.Class == probe.ClassHeaderUnavailable {
		return check{name, checkFail, "a header secret could not be resolved"}
	}
	for _, k := range r.Keys {
		if !k.OK && !k.Disabled {
			detail := k.Class
			if k.Status != 0 {
				detail += fmt.Sprintf(" (HTTP %d)", k.Status)
			}
			return check{name, checkFail, detail}
		}
	}
	skipped := ""
	if disabled > 0 {
		skipped = fmt.Sprintf("; %d disabled key(s) skipped", disabled)
	}
	if tool {
		return check{name, checkOK, fmt.Sprintf("%d key(s) resolve (the provider is not contacted)", len(p.Keys)-disabled) + skipped}
	}
	return check{name, checkOK, fmt.Sprintf("%d models", r.Models) + skipped}
}

// checkChatDailyCaps warns for each chat route target that sets max_daily_usd:
// only search, image and video requests are held to it. It reads the config
// only and never contacts a provider. The wording is shared with the Admin
// API's lint warnings (config.ChatDailyCapWarning).
func checkChatDailyCaps(cfg *config.Config) []check {
	var out []check
	for _, c := range config.ChatDailyCaps(cfg) {
		out = append(out, check{"route " + c.Route + " target " + c.Target, checkWarn, config.ChatDailyCapWarning})
	}
	return out
}

// checkClock compares the relay's Date header from deep health with local time.
// Best-effort: a local relay shares this machine's clock, so the check is only
// meaningful for a remote relay (FRAPTO_RELAY_URL).
func checkClock(ctx context.Context, info discovery.Info) check {
	resp, err := adminDo(ctx, info, http.MethodGet, "/admin/v1/health?deep=true", nil)
	if err != nil || resp == nil {
		return check{"clock", checkWarn, "could not reach deep health"}
	}
	t, err := http.ParseTime(resp.Header.Get("Date"))
	if err != nil {
		return check{"clock", checkWarn, "relay sent no Date header"}
	}
	skew := time.Since(t)
	if skew < 0 {
		skew = -skew
	}
	if skew > maxClockSkew {
		return check{"clock", checkWarn, fmt.Sprintf("relay clock differs by %s", skew.Round(time.Second))}
	}
	return check{"clock", checkOK, ""}
}

func newDoctorCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "doctor",
		Short: "Check config, directories, keychain, relay, port, provider keys and clock",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			checks := runDoctor(cmd.Context(), d)
			failed := false
			for _, c := range checks {
				failed = failed || c.Status == checkFail
			}
			if jsonOut(cmd) {
				_ = printJSON(cmd, map[string]any{"ok": !failed, "checks": checks})
			} else {
				for _, c := range checks {
					line := checkMark[c.Status] + " " + c.Name
					if c.Detail != "" {
						line += ": " + c.Detail
					}
					_, _ = fmt.Fprintln(cmd.OutOrStdout(), line)
				}
			}
			if failed {
				return errSilent
			}
			return nil
		},
	}
}
