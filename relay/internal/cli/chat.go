// SPDX-License-Identifier: Apache-2.0

package cli

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/spf13/cobra"

	"github.com/pjqwgumh-maker/frapto/relay/internal/discovery"
	"github.com/pjqwgumh-maker/frapto/relay/internal/paths"
	"github.com/pjqwgumh-maker/frapto/relay/internal/router"
)

func newChatCmd() *cobra.Command {
	var model string
	var noStream bool
	cmd := &cobra.Command{
		Use:   "chat <message>",
		Short: "Send one message to the running relay",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			d, err := paths.Resolve()
			if err != nil {
				return err
			}
			info, err := discovery.Discover(cmd.Context(), d.DiscoveryFile(), nil)
			if err != nil {
				return err
			}
			stream := !noStream && !jsonOut(cmd)
			body, err := json.Marshal(map[string]any{
				"model":    model,
				"messages": []map[string]string{{"role": "user", "content": strings.Join(args, " ")}},
				"stream":   stream,
			})
			if err != nil {
				return err
			}
			req, err := http.NewRequestWithContext(cmd.Context(), http.MethodPost,
				strings.TrimRight(info.BaseURL, "/")+"/v1/chat/completions", bytes.NewReader(body))
			if err != nil {
				return err
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+info.Token)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return fmt.Errorf("send request: %w", err)
			}
			defer func() { _ = resp.Body.Close() }()
			out := cmd.OutOrStdout()
			if resp.StatusCode != http.StatusOK {
				return chatHTTPError(resp)
			}
			if jsonOut(cmd) {
				_, err = io.Copy(out, resp.Body)
				return err
			}
			if stream {
				err = printStream(out, resp.Body)
			} else {
				err = printMessage(out, resp.Body)
			}
			if err != nil {
				return err
			}
			_, err = fmt.Fprintf(out, "\nvia %s (attempts: %s)\n",
				resp.Header.Get("X-Frapto-Target"), resp.Header.Get("X-Frapto-Attempts"))
			return err
		},
	}
	cmd.Flags().StringVar(&model, "model", router.AutoModel, "model or route name")
	cmd.Flags().BoolVar(&noStream, "no-stream", false, "disable streaming")
	return cmd
}

func chatHTTPError(resp *http.Response) error {
	var e struct {
		Error struct{ Type, Message string } `json:"error"`
	}
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if json.Unmarshal(b, &e) == nil && e.Error.Type != "" {
		if e.Error.Message != "" {
			return fmt.Errorf("relay returned %d %s: %s", resp.StatusCode, e.Error.Type, e.Error.Message)
		}
		return fmt.Errorf("relay returned %d %s", resp.StatusCode, e.Error.Type)
	}
	return fmt.Errorf("relay returned %s", resp.Status)
}

func printMessage(w io.Writer, r io.Reader) error {
	var b struct {
		Choices []struct {
			Message struct{ Content string } `json:"message"`
		} `json:"choices"`
	}
	if err := json.NewDecoder(r).Decode(&b); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	if len(b.Choices) > 0 {
		_, err := io.WriteString(w, b.Choices[0].Message.Content)
		return err
	}
	return nil
}

// printStream prints the content deltas of an SSE chat stream.
func printStream(w io.Writer, r io.Reader) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 32<<20)
	for sc.Scan() {
		data, ok := strings.CutPrefix(sc.Text(), "data:")
		if !ok {
			continue
		}
		data = strings.TrimSpace(data)
		if data == "[DONE]" {
			return nil
		}
		var c struct {
			Choices []struct {
				Delta struct{ Content string } `json:"delta"`
			} `json:"choices"`
			Error *struct{ Message string } `json:"error"`
		}
		if err := json.Unmarshal([]byte(data), &c); err != nil {
			continue
		}
		if c.Error != nil {
			return fmt.Errorf("stream error: %s", c.Error.Message)
		}
		for _, ch := range c.Choices {
			if _, err := io.WriteString(w, ch.Delta.Content); err != nil {
				return err
			}
		}
	}
	return sc.Err()
}
