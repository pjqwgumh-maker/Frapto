// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/spf13/cobra"
	"golang.org/x/term"

	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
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
					masked = s.Masked()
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
	return &cobra.Command{
		Use:   "rm <name>",
		Short: "Delete a stored key",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			r, err := resolver()
			if err != nil {
				return err
			}
			if err := r.Delete(args[0]); err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]string{"deleted": args[0]})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "削除しました: keychain:%s\n", args[0])
			return err
		},
	}
}
