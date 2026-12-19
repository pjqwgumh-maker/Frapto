// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
	"github.com/gofrs/flock"
	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
)

const configLockTimeout = 5 * time.Second

// editConfig applies fn to the config file under config.lock. The file is
// decoded without defaults, re-encoded, written via a temp file and rename,
// and validated with config.Load; if validation fails the original bytes
// are restored. A running relay picks the change up through hot reload.
// Re-encoding drops comments and reorders keys, so the original is kept
// as config.toml.bak (0600) and a notice is printed to notice.
func editConfig(ctx context.Context, d paths.Dirs, notice io.Writer, fn func(c *config.Config) error) error {
	if err := d.Ensure(); err != nil {
		return err
	}
	path := d.ConfigFile()
	lockCtx, cancel := context.WithTimeout(ctx, configLockTimeout)
	defer cancel()
	fl := flock.New(filepath.Join(d.Config, "config.lock"))
	ok, err := fl.TryLockContext(lockCtx, 50*time.Millisecond)
	if err != nil || !ok {
		return fmt.Errorf("lock config: another process holds config.lock")
	}
	defer func() { _ = fl.Unlock() }()

	orig, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		orig = nil
	} else if err != nil {
		return fmt.Errorf("read config: %w", err)
	}
	var c config.Config
	if _, err := toml.Decode(string(orig), &c); err != nil {
		return fmt.Errorf("parse config: %w", err)
	}
	if c.Version == 0 {
		c.Version = 1
	}
	if err := fn(&c); err != nil {
		return err
	}
	if orig != nil {
		if err := writeFileAtomic(path+".bak", orig); err != nil {
			return fmt.Errorf("back up config: %w", err)
		}
		_, _ = fmt.Fprintf(notice, "note: comments in config.toml are not preserved; the previous file is saved as %s.bak\n", path)
	}
	var buf bytes.Buffer
	if err := toml.NewEncoder(&buf).Encode(c); err != nil {
		return fmt.Errorf("encode config: %w", err)
	}
	if err := writeFileAtomic(path, buf.Bytes()); err != nil {
		return err
	}
	if _, verr := config.Load(path); verr != nil {
		if orig == nil {
			_ = os.Remove(path)
		} else if err := writeFileAtomic(path, orig); err != nil {
			return fmt.Errorf("config invalid (%v) and restoring it failed: %w", verr, err)
		}
		return fmt.Errorf("change rejected, config left unchanged:\n%w", verr)
	}
	return nil
}

// writeFileAtomic writes data to path (mode 0600) via a temp file and rename.
func writeFileAtomic(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".config-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	name := tmp.Name()
	fail := func(e error) error { _ = tmp.Close(); _ = os.Remove(name); return e }
	if err := tmp.Chmod(0o600); err != nil {
		return fail(fmt.Errorf("chmod temp file: %w", err))
	}
	if _, err := tmp.Write(data); err != nil {
		return fail(fmt.Errorf("write temp file: %w", err))
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(name)
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(name, path); err != nil {
		_ = os.Remove(name)
		return fmt.Errorf("replace config: %w", err)
	}
	return nil
}

// loadConfig loads and validates the config file.
func loadConfig() (paths.Dirs, *config.Config, error) {
	d, err := paths.Resolve()
	if err != nil {
		return d, nil, err
	}
	c, err := config.Load(d.ConfigFile())
	return d, c, err
}

func newProviderCmd() *cobra.Command {
	cmd := &cobra.Command{Use: "provider", Short: "Manage providers in the config file"}
	cmd.AddCommand(newProviderAddCmd(), newProviderListCmd(), newProviderRmCmd())
	return cmd
}

func newProviderAddCmd() *cobra.Command {
	var id, baseURL, key, category string
	cmd := &cobra.Command{
		Use:   "add <type>",
		Short: "Add a provider",
		Long: `Add a provider to the config file.

Chat types:   openai-compat, anthropic, gemini
Search types: tavily, brave, serper
Image types:  openai-image, bfl, stability, imagen
Video types:  luma, veo

A tool type fixes its category and has a default base URL, so
"provider add tavily --key tavily-main" is enough. --category is only for the
fake type (category search, image or video).`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			p := config.Provider{ID: id, Type: args[0], BaseURL: baseURL, Category: category}
			if p.ID == "" {
				p.ID = p.Type
			}
			if key != "" {
				p.Keys = []string{"keychain:" + key}
			}
			if err := editConfig(cmd.Context(), d, cmd.ErrOrStderr(), func(c *config.Config) error {
				c.Providers = append(c.Providers, p)
				return nil
			}); err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]string{"added": p.ID})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "added provider %s (%s)\n", p.ID, p.Type)
			return err
		},
	}
	cmd.Flags().StringVar(&id, "id", "", "provider id (default: the type)")
	cmd.Flags().StringVar(&baseURL, "base-url", "", "API base URL")
	cmd.Flags().StringVar(&key, "key", "", "keychain key name (see `key add`)")
	cmd.Flags().StringVar(&category, "category", "", "category (fake type only: chat, search, image or video; other types decide it themselves)")
	return cmd
}

func newProviderListCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: "List configured providers",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			_, c, err := loadConfig()
			if err != nil {
				return err
			}
			type row struct {
				ID       string   `json:"id"`
				Type     string   `json:"type"`
				Category string   `json:"category"`
				Keys     []string `json:"keys"` // references (keychain:NAME …), never values
			}
			rows := make([]row, 0, len(c.Providers))
			for _, p := range c.Providers {
				keys := p.Keys
				if keys == nil {
					keys = []string{}
				}
				rows = append(rows, row{ID: p.ID, Type: p.Type, Category: p.Category, Keys: keys})
			}
			if jsonOut(cmd) {
				return printJSON(cmd, rows)
			}
			for _, r := range rows {
				_, _ = fmt.Fprintf(cmd.OutOrStdout(), "%s  %s  keys: %s\n", r.ID, r.Type, strings.Join(r.Keys, ", "))
			}
			return nil
		},
	}
}

func newProviderRmCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "rm <id>",
		Short: "Remove a provider",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			if err := editConfig(cmd.Context(), d, cmd.ErrOrStderr(), func(c *config.Config) error {
				for i, p := range c.Providers {
					if p.ID == args[0] {
						c.Providers = append(c.Providers[:i], c.Providers[i+1:]...)
						return nil
					}
				}
				return fmt.Errorf("no provider %q", args[0])
			}); err != nil {
				return err
			}
			if jsonOut(cmd) {
				return printJSON(cmd, map[string]string{"removed": args[0]})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "removed provider %s\n", args[0])
			return err
		},
	}
}
