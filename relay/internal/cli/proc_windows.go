// SPDX-License-Identifier: Apache-2.0

//go:build windows

package cli

import (
	"context"
	"errors"
	"os"
	"os/exec"
)

// notifyReload: Windows has no SIGHUP; the token is reloaded on restart.
func notifyReload(context.Context) <-chan struct{} { return nil }

func detach(*exec.Cmd) {}

func terminate(pid int) error {
	p, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return p.Kill()
}

func sendReload(int) error {
	return errors.New("live token reload is not supported on Windows; run `frapto-relay restart`")
}
