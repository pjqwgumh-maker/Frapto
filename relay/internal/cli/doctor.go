// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/spf13/cobra"
	"github.com/zalando/go-keyring"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/builtin"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

const (
	checkOK   = "ok"
	checkWarn = "warn"
	checkFail = "fail"

	doctorKeyTimeout = 10 * time.Second
	maxClockSkew     = 30 * time.Second
	defaultPort      = "127.0.0.1:4141"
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

func checkProviderKeys(ctx context.Context, d paths.Dirs, cfg *config.Config) []check {
	reg := builtin.NewRegistry(cfg.Policy)
	res := &secrets.Resolver{SecretsFile: d.SecretsFile()}
	var out []check
	for i := range cfg.Providers {
		p := &cfg.Providers[i]
		name := "provider " + p.ID
		if p.Category != "" && p.Category != "chat" {
			out = append(out, checkToolProviderKeys(res, p))
			continue
		}
		a, ok := reg.For(p.Type)
		lister, canList := a.(chat.ModelLister)
		if !ok || !canList {
			out = append(out, check{name, checkWarn, "cannot check (adapter does not list models)"})
			continue
		}
		var key secrets.Secret
		if len(p.Keys) > 0 {
			ref, err := secrets.ParseRef(p.Keys[0])
			if err != nil {
				out = append(out, check{name, checkFail, "invalid key reference"})
				continue
			}
			if key, err = res.Resolve(ref); err != nil {
				out = append(out, check{name, checkFail, "key " + ref.Name + " not found"})
				continue
			}
		}
		rp, err := chat.ResolveHeaders(res, p)
		if err != nil {
			out = append(out, check{name, checkFail, "a header secret could not be resolved"})
			continue
		}
		cctx, cancel := context.WithTimeout(ctx, doctorKeyTimeout)
		models, err := lister.ListModels(cctx, rp, key)
		cancel()
		if err != nil {
			detail := "unreachable"
			var ue *chat.UpstreamError
			if errors.As(err, &ue) {
				detail = string(ue.Class)
				if ue.Status != 0 {
					detail += fmt.Sprintf(" (HTTP %d)", ue.Status)
				}
			}
			out = append(out, check{name, checkFail, detail})
			continue
		}
		out = append(out, check{name, checkOK, fmt.Sprintf("%d models", len(models))})
	}
	return out
}

// checkChatDailyCaps warns for each chat route target that sets max_daily_usd:
// only search, image and video requests are held to it. It reads the config
// only and never contacts a provider.
func checkChatDailyCaps(cfg *config.Config) []check {
	var out []check
	for _, r := range cfg.Routes {
		if r.Category != "" && r.Category != "chat" {
			continue
		}
		for _, t := range r.Targets {
			if t.MaxDailyUSD <= 0 {
				continue
			}
			name := t.Model
			if name == "" {
				name = t.Provider
			}
			out = append(out, check{"route " + r.Name + " target " + name, checkWarn,
				"max_daily_usd is not enforced for chat routes (only search, image and video); it has no effect here"})
		}
	}
	return out
}

// checkToolProviderKeys checks that a search, image or video provider's keys
// resolve. It never contacts the upstream: tool APIs bill per call and have no
// free "list models" probe.
func checkToolProviderKeys(res *secrets.Resolver, p *config.Provider) check {
	name := "provider " + p.ID
	if len(p.Keys) == 0 {
		if p.Type == "fake" {
			return check{name, checkOK, "no key needed"}
		}
		return check{name, checkWarn, "no key configured"}
	}
	for _, k := range p.Keys {
		ref, err := secrets.ParseRef(k)
		if err != nil {
			return check{name, checkFail, "invalid key reference"}
		}
		if _, err := res.Resolve(ref); err != nil {
			return check{name, checkFail, "key " + ref.Name + " not found"}
		}
	}
	return check{name, checkOK, fmt.Sprintf("%d key(s) resolve (the provider is not contacted)", len(p.Keys))}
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
