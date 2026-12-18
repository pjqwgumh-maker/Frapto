// SPDX-License-Identifier: Apache-2.0

// Package paths resolves per-OS Frapto directories.
package paths

import (
	"os"
	"path/filepath"
	"runtime"
)

// Dirs holds the resolved Frapto directories.
type Dirs struct {
	Config, Data, Run string
	sep               string
}

// Resolve decides the directories from the running OS and environment.
func Resolve() (Dirs, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return Dirs{}, err
	}
	return ResolveFor(runtime.GOOS, os.Getenv, home), nil
}

// ResolveFor resolves directories for the given OS; used by tests.
func ResolveFor(goos string, env func(string) string, home string) Dirs {
	sep := "/"
	if goos == "windows" {
		sep = `\`
	}
	j := func(parts ...string) string {
		out := parts[0]
		for _, p := range parts[1:] {
			out += sep + p
		}
		return out
	}
	d := Dirs{sep: sep}
	if h := env("FRAPTO_HOME"); h != "" {
		d.Config, d.Data, d.Run = j(h, "config"), j(h, "data"), j(h, "run")
		return d
	}
	switch goos {
	case "windows":
		appData, local := env("APPDATA"), env("LOCALAPPDATA")
		if appData == "" {
			appData = j(home, "AppData", "Roaming")
		}
		if local == "" {
			local = j(home, "AppData", "Local")
		}
		d.Config, d.Data = j(appData, "Frapto"), j(local, "Frapto")
		d.Run = j(d.Data, "run")
	case "darwin":
		d.Config = j(home, "Library", "Application Support", "Frapto")
		d.Data = d.Config
		d.Run = j(d.Data, "run")
	default:
		cfg, data := env("XDG_CONFIG_HOME"), env("XDG_DATA_HOME")
		if cfg == "" {
			cfg = j(home, ".config")
		}
		if data == "" {
			data = j(home, ".local", "share")
		}
		d.Config, d.Data = j(cfg, "frapto"), j(data, "frapto")
		if rt := env("XDG_RUNTIME_DIR"); rt != "" {
			d.Run = j(rt, "frapto")
		} else {
			d.Run = j(d.Data, "run")
		}
	}
	return d
}

func (d Dirs) join(dir, name string) string {
	sep := d.sep
	if sep == "" {
		sep = string(filepath.Separator)
	}
	return dir + sep + name
}

func (d Dirs) ConfigFile() string    { return d.join(d.Config, "config.toml") }
func (d Dirs) SecretsFile() string   { return d.join(d.Config, "secrets.toml") }
func (d Dirs) DiscoveryFile() string { return d.join(d.Run, "relay.json") }
func (d Dirs) LockFile() string      { return d.join(d.Run, "relay.lock") }

// Ensure creates the three directories with mode 0700.
func (d Dirs) Ensure() error {
	for _, p := range []string{d.Config, d.Data, d.Run} {
		if err := os.MkdirAll(p, 0o700); err != nil {
			return err
		}
	}
	return nil
}
