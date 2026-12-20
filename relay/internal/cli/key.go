// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"
	"golang.org/x/term"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
	"github.com/pjqwgumh-maker/frapto/relay/internal/store"
)

func resolver() (*secrets.Resolver, error) {
	d, err := paths.Resolve()
	if err != nil {
		return nil, err
	}
	if err := d.Ensure(); err != nil {
		return nil, err
	}
	return &secrets.Resolver{SecretsFile: d.SecretsFile()}, nil
}

func newKeyCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "key", Short: "Manage API keys in the OS keychain"}
	cmd.AddCommand(newKeyAddCmd(), newKeyListCmd(), newKeyRmCmd())
	return cmd
}

func newKeyAddCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "add <name>",
		Short: "Store an API key (hidden prompt on a terminal, else the first line of stdin)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			value, err := readSecret(cmd)
			if err != nil {
				return err
			}
			// The same rules as POST /admin/v1/keys; the message never repeats the value.
			value, problem := config.CheckKeyInput(args[0], value)
			if problem != "" {
				return errors.New(problem)
			}
			r, err := resolver()
			if err != nil {
				return err
			}
			ref, err := r.Store(args[0], value)
			if err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]string{"ref": ref.String()})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "保存しました: %s\n", ref)
			return err
		},
	}
}

// readSecret reads the key without echo from a terminal, or the first line
// of a piped stdin.
func readSecret(cmd *cobra.Command) (string, error) {
	in := cmd.InOrStdin()
	if f, ok := in.(*os.File); ok && term.IsTerminal(int(f.Fd())) {
		_, _ = fmt.Fprint(cmd.ErrOrStderr(), "API key: ")
		b, err := term.ReadPassword(int(f.Fd()))
		_, _ = fmt.Fprintln(cmd.ErrOrStderr())
		if err != nil {
			return "", fmt.Errorf("read key: %w", err)
		}
		return nonEmpty(string(b))
	}
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", fmt.Errorf("read key: %w", err)
	}
	return nonEmpty(line)
}

func nonEmpty(s string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", errors.New("empty key")
	}
	return s, nil
}

func newKeyListCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List stored keys (masked)",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			r, err := resolver()
			if err != nil {
				return err
			}
			names, err := r.List()
			if err != nil {
				return err
			}
			type row struct {
				Name   string `json:"name"`
				Ref    string `json:"ref"`
				Masked string `json:"masked"`
			}
			rows := make([]row, 0, len(names))
			for _, n := range names {
				ref := secrets.Ref{Scheme: "keychain", Name: n}
				masked := "(unavailable)"
				if s, err := r.Resolve(ref); err == nil {
					masked = s.APIMask() // the same last-4 mask as GET /admin/v1/keys
				}
				rows = append(rows, row{Name: n, Ref: ref.String(), Masked: masked})
			}
			if jsonOut(cmd) {
				return printJSON(cmd, rows)
			}
			for _, x := range rows {
				_, _ = fmt.Fprintf(cmd.OutOrStdout(), "%s  %s\n", x.Name, x.Masked)
			}
			return nil
		},
	}
}

func newKeyRmCmd() *cobra.Command {
	var force bool
	cmd := &cobra.Command{
		Use:   "rm <name>",
		Short: "Delete a stored key",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			ref := "keychain:" + args[0]
			// Like DELETE /admin/v1/keys/{id}: refuse while a provider uses the key.
			if users := providersUsing(d, ref); len(users) > 0 && !force {
				return fmt.Errorf("providers use %s: %s; change them first, or pass --force to delete the key anyway",
					ref, strings.Join(users, ", "))
			}
			r, err := resolver()
			if err != nil {
				return err
			}
			if err := r.Delete(args[0]); err != nil {
				return err
			}
			// A leftover "disabled" row would come back if the name is added again.
			if err := clearKeyState(cmd.Context(), d, ref); err != nil {
				return fmt.Errorf("deleted %s, but its disabled flag in relay.db could not be cleared: %w", ref, err)
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]string{"deleted": args[0]})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "削除しました: keychain:%s\n", args[0])
			return err
		},
	}
	cmd.Flags().BoolVar(&force, "force", false, "delete even if a provider in the config uses the key")
	return cmd
}

// providersUsing lists the providers whose keys or header secrets name ref. An
// unreadable config reports none (the command must still work to remove a
// key from a broken setup).
func providersUsing(d paths.Dirs, ref string) []string {
	doc, _, err := config.DecodeDocument(mustRead(d.ConfigFile()))
	if err != nil {
		return nil
	}
	var out []string
	for _, p := range doc.Providers {
		used := false
		for _, k := range p.Keys {
			used = used || k == ref
		}
		for _, v := range p.Headers {
			used = used || v == ref
		}
		if used {
			out = append(out, p.ID)
		}
	}
	return out
}

func mustRead(path string) []byte {
	b, _ := os.ReadFile(path)
	return b
}

// clearKeyState deletes the key_state row of ref. It opens relay.db read-write
// only if it exists (the CLI must not create a database), through the store.
func clearKeyState(ctx context.Context, d paths.Dirs, ref string) error {
	path := filepath.Join(d.Data, "relay.db")
	if _, err := os.Stat(path); err != nil {
		return nil
	}
	st, err := store.Open(path)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()
	return st.SetKeyDisabled(ctx, ref, false)
}
