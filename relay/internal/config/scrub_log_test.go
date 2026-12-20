// SPDX-License-Identifier: Apache-2.0

package config

import (
	"bytes"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

const credInBadTOML = "sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

func TestParseErrorIsScrubbedBeforeItIsLogged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.toml")
	bad := "version = 1\n" + credInBadTOML + " = 1\n"
	require.NoError(t, os.WriteFile(path, []byte("version = 1\n"), 0o600))
	base, perr := Parse([]byte("version = 1\n"))
	require.NoError(t, perr)
	var logs bytes.Buffer
	m := NewManager(path, NewStore(base), ETagOf([]byte("version = 1\n")), slog.New(slog.NewTextHandler(&logs, nil)))
	var got ReloadEvent
	m.OnReload(func(ev ReloadEvent) { got = ev })
	require.NoError(t, os.WriteFile(path, []byte(bad), 0o600))
	_, _, err := m.Reload()
	require.Error(t, err)
	require.NotContains(t, logs.String(), credInBadTOML, "the raw parse error was logged")
	require.NotContains(t, ScrubError(got.Err), credInBadTOML)
	for _, p := range ScrubbedProblems(got.Err) {
		require.NotContains(t, p.Message, credInBadTOML)
	}
}

func TestScrubErrorKeepsPlainMessages(t *testing.T) {
	require.Equal(t, "providers[0].id: required", ScrubError(errors.New("providers[0].id: required")))
	require.Equal(t, "", ScrubError(nil))
}
