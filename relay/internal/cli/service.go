// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bytes"
	"errors"
	"fmt"
	"html"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"text/template"

	"github.com/spf13/cobra"
)

// Replaced in tests.
var (
	serviceGOOS = runtime.GOOS
	runService  = func(name string, args ...string) error {
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
		}
		return nil
	}
)

const systemdUnitName = "frapto-relay.service"
const launchdLabel = "dev.frapto.relay"

var systemdTmpl = template.Must(template.New("unit").Funcs(template.FuncMap{"q": systemdQuote, "qe": systemdEnvQuote}).Parse(`[Unit]
Description=Frapto Relay (local LLM gateway)
After=network-online.target

[Service]
{{if .Home}}Environment={{qe (print "FRAPTO_HOME=" .Home)}}
{{end}}ExecStart={{q .Exe}} serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`))

var launchdTmpl = template.Must(template.New("plist").Funcs(template.FuncMap{"x": html.EscapeString}).Parse(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{{x .Label}}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{{x .Exe}}</string>
    <string>serve</string>
  </array>
{{if .Home}}  <key>EnvironmentVariables</key>
  <dict>
    <key>FRAPTO_HOME</key>
    <string>{{x .Home}}</string>
  </dict>
{{end}}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
</dict>
</plist>
`))

// systemdQuote quotes a value for ExecStart (\, ", % and $ are special there).
func systemdQuote(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, `%`, `%%`, `$`, `$$`)
	return `"` + r.Replace(s) + `"`
}

// systemdEnvQuote quotes a value for Environment= ($ is not expanded there).
func systemdEnvQuote(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, `%`, `%%`)
	return `"` + r.Replace(s) + `"`
}

type serviceSpec struct {
	Path    string // unit file path
	Content string // rendered unit file
	Load    [][]string
	Unload  [][]string
}

func buildService(goos string) (serviceSpec, error) {
	exe, err := os.Executable()
	if err != nil {
		return serviceSpec{}, fmt.Errorf("find executable: %w", err)
	}
	if p, err := filepath.EvalSymlinks(exe); err == nil {
		exe = p
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return serviceSpec{}, err
	}
	// FRAPTO_HOME is forwarded. Other variables are not: keys referenced as
	// env:VAR must also be set in the service manager's environment.
	if strings.ContainsAny(exe+os.Getenv("FRAPTO_HOME"), "\r\n") {
		return serviceSpec{}, errors.New("the executable path or FRAPTO_HOME contains a newline; cannot write a service unit")
	}
	data := map[string]string{"Exe": exe, "Label": launchdLabel, "Home": os.Getenv("FRAPTO_HOME")}
	var buf bytes.Buffer
	switch goos {
	case "linux":
		if err := systemdTmpl.Execute(&buf, data); err != nil {
			return serviceSpec{}, err
		}
		return serviceSpec{
			Path:    filepath.Join(home, ".config", "systemd", "user", systemdUnitName),
			Content: buf.String(),
			Load:    [][]string{{"systemctl", "--user", "daemon-reload"}, {"systemctl", "--user", "enable", "--now", systemdUnitName}},
			Unload:  [][]string{{"systemctl", "--user", "disable", "--now", systemdUnitName}},
		}, nil
	case "darwin":
		if err := launchdTmpl.Execute(&buf, data); err != nil {
			return serviceSpec{}, err
		}
		path := filepath.Join(home, "Library", "LaunchAgents", launchdLabel+".plist")
		return serviceSpec{
			Path:    path,
			Content: buf.String(),
			Load:    [][]string{{"launchctl", "load", path}},
			Unload:  [][]string{{"launchctl", "unload", path}},
		}, nil
	}
	return serviceSpec{}, errUnsupportedService
}

var errUnsupportedService = errors.New("service install is not supported on this OS")

func unsupportedService(cmd *cobra.Command) error {
	msg := "service install is not supported on this OS yet; use `frapto-relay start` instead"
	if jsonOut(cmd) {
		_ = printJSON(cmd, map[string]any{"supported": false, "message": msg})
	} else {
		_, _ = fmt.Fprintln(cmd.OutOrStdout(), msg)
	}
	return errSilent
}

func runAll(cmds [][]string) error {
	for _, c := range cmds {
		if err := runService(c[0], c[1:]...); err != nil {
			return err
		}
	}
	return nil
}

func newServiceCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "service", Short: "Run the relay as a per-user OS service"}
	var dryRun bool
	install := &cobra.Command{
		Use:   "install",
		Short: "Install and start a systemd user unit (Linux) or LaunchAgent (macOS)",
		Long: "Install and start a per-user service. FRAPTO_HOME is forwarded to the unit when set.\n" +
			"Keys referenced as env:VAR need VAR set in the service manager's environment too\n" +
			"(systemctl --user set-environment, or launchctl setenv); prefer keychain: keys.",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			spec, err := buildService(serviceGOOS)
			if errors.Is(err, errUnsupportedService) {
				return unsupportedService(cmd)
			}
			if err != nil {
				return err
			}
			if dryRun {
				if jsonOut(cmd) {
					return printJSON(cmd, map[string]any{"path": spec.Path, "content": spec.Content, "dry_run": true})
				}
				_, err := fmt.Fprintf(cmd.OutOrStdout(), "# %s\n%s", spec.Path, spec.Content)
				return err
			}
			if err := os.MkdirAll(filepath.Dir(spec.Path), 0o700); err != nil {
				return err
			}
			if err := writeFileAtomic(spec.Path, []byte(spec.Content)); err != nil {
				return err
			}
			if err := runAll(spec.Load); err != nil {
				return err
			}
			return report(cmd, map[string]any{"installed": spec.Path}, "installed "+spec.Path)
		},
	}
	install.Flags().BoolVar(&dryRun, "dry-run", false, "print the unit file without writing it")
	uninstall := &cobra.Command{
		Use:   "uninstall",
		Short: "Stop and remove the OS service",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			spec, err := buildService(serviceGOOS)
			if errors.Is(err, errUnsupportedService) {
				return unsupportedService(cmd)
			}
			if err != nil {
				return err
			}
			if _, err := os.Stat(spec.Path); err == nil {
				if err := runAll(spec.Unload); err != nil {
					return err
				}
			}
			if err := os.Remove(spec.Path); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			if serviceGOOS == "linux" {
				_ = runService("systemctl", "--user", "daemon-reload")
			}
			return report(cmd, map[string]any{"removed": spec.Path}, "removed "+spec.Path)
		},
	}
	cmd.AddCommand(install, uninstall)
	return cmd
}
