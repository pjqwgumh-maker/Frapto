// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/zalando/go-keyring"

	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

func TestKeyAddUsesTheAPIValidation(t *testing.T) {
	keyring.MockInit()
	home(t)
	long := strings.Repeat("x", 2049)
	for name, c := range map[string]struct{ key, value string }{
		"bad name":        {"-bad name", "sk-value-123456"},
		"control char":    {"ok", "abc\x01def"},
		"too long value":  {"ok", long},
		"credential name": {"sk-abcdefghijklmnopqrstuvwxyz0123456789", "sk-value-123456"},
	} {
		t.Run(name, func(t *testing.T) {
			out, err := run(t, c.value+"\n", "key", "add", c.key)
			require.Error(t, err)
			require.NotContains(t, out+err.Error(), c.value, "the message must not repeat the value")
		})
	}
	out, err := run(t, "  sk-value-123456  \n", "key", "add", "ok")
	require.NoError(t, err, out)
	out, err = run(t, "", "key", "list")
	require.NoError(t, err)
	require.Contains(t, out, "…3456")
}

func TestKeyListShortValuesAreFullyMasked(t *testing.T) {
	keyring.MockInit()
	home(t)
	_, err := run(t, "short123\n", "key", "add", "short")
	require.NoError(t, err)
	out, err := run(t, "", "key", "list")
	require.NoError(t, err)
	require.Contains(t, out, "****")
	require.NotContains(t, out, "t123")
}

func TestKeyRmRefusesWhileAProviderUsesItAndForceOverrides(t *testing.T) {
	keyring.MockInit()
	d := home(t)
	_, err := run(t, "sk-value-123456\n", "key", "add", "used")
	require.NoError(t, err)
	_, err = run(t, "", "provider", "add", "openai-compat", "--id", "p1", "--base-url", "http://127.0.0.1:1/v1", "--key", "used")
	require.NoError(t, err)

	out, err := run(t, "", "key", "rm", "used")
	require.Error(t, err)
	require.Contains(t, err.Error(), "p1")
	require.Contains(t, err.Error(), "--force")
	_ = out
	list, err := run(t, "", "key", "list")
	require.NoError(t, err)
	require.Contains(t, list, "used", "a refused rm leaves the key")

	_, err = run(t, "", "key", "rm", "--force", "used")
	require.NoError(t, err)
	list, err = run(t, "", "key", "list")
	require.NoError(t, err)
	require.NotContains(t, list, "used")
	_ = d
}

func TestKeyRmClearsTheDisabledFlag(t *testing.T) {
	keyring.MockInit()
	d := home(t)
	_, err := run(t, "sk-value-123456\n", "key", "add", "flagged")
	require.NoError(t, err)
	dbPath := filepath.Join(d.Data, "relay.db")
	st, err := store.Open(dbPath)
	require.NoError(t, err)
	require.NoError(t, st.SetKeyDisabled(context.Background(), "keychain:flagged", true))
	require.NoError(t, st.Close())

	_, err = run(t, "", "key", "rm", "flagged")
	require.NoError(t, err)
	left, err := store.ReadDisabledKeys(context.Background(), dbPath)
	require.NoError(t, err)
	require.Empty(t, left, "a stale row would come back disabled when the name is added again")
}

func TestKeyRmDoesNotCreateTheDatabase(t *testing.T) {
	keyring.MockInit()
	d := home(t)
	_, err := run(t, "sk-value-123456\n", "key", "add", "nodb")
	require.NoError(t, err)
	_, err = run(t, "", "key", "rm", "nodb")
	require.NoError(t, err)
	_, err = os.Stat(filepath.Join(d.Data, "relay.db"))
	require.True(t, os.IsNotExist(err))
}
