// SPDX-License-Identifier: Apache-2.0

// Package openai implements the OpenAI image generation adapter
// (POST /v1/images/generations).
package openai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/image/internal/imageutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "openai-image"

// defaultModel is used when the target names no model.
const defaultModel = "gpt-image-1"

// maxPerCall is how many images one request asks for. The API allows more, but
// b64 responses are large and one that passes the JSON cap (32 MiB) would be
// rejected after it was billed: more images are separate sequential calls.
// dall-e-3 only accepts n=1.
const maxPerCall = 4

// Supported sizes. Unverified against the live API: see the manual
// acceptance checklist.
var (
	gptImageSizes = []imageutil.Entry{{W: 1024, H: 1024}, {W: 1536, H: 1024}, {W: 1024, H: 1536}}
	dalle3Sizes   = []imageutil.Entry{{W: 1024, H: 1024}, {W: 1792, H: 1024}, {W: 1024, H: 1792}}
)

// Adapter is the OpenAI image adapter.
type Adapter struct {
	client *http.Client
	log    *slog.Logger
}

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter {
	return &Adapter{client: imageutil.NewClient(p), log: slog.Default()}
}

type request struct {
	Model          string `json:"model"`
	Prompt         string `json:"prompt"`
	N              int    `json:"n"`
	Size           string `json:"size,omitempty"`
	Quality        string `json:"quality,omitempty"`
	ResponseFormat string `json:"response_format,omitempty"`
}

type response struct {
	Data []json.RawMessage `json:"data"`
}

type item struct {
	B64 json.RawMessage `json:"b64_json"`
}

// moderationKeys are the error-body fields that carry OpenAI's refusal codes.
var moderationKeys = map[string]bool{"code": true, "type": true, "error": true}

func moderated(body []byte) bool {
	return imageutil.FieldEquals(body, moderationKeys, "content_policy_violation", "moderation_blocked")
}

func classify(r *http.Response, body []byte) *chat.UpstreamError {
	return imageutil.Classify(r.StatusCode, body, moderated)
}

// Generate implements tool.ImageAdapter. The size is rounded to the nearest
// size the model supports (reported in Adjusted["size"]); a request for more
// than four images (dall-e-3: one) is split into sequential calls under the one
// request deadline, so a large n can hit it after billed partial work.
func (a *Adapter) Generate(ctx context.Context, t chat.Target, key secrets.Secret, req tool.ImageRequest) (*tool.ImageResponse, error) {
	model := t.Model
	if model == "" {
		model = defaultModel
	}
	table := gptImageSizes
	if strings.HasPrefix(model, "dall-e-3") {
		table = dalle3Sizes
	}
	res := &tool.ImageResponse{}
	size := ""
	if e, adjusted, ok := imageutil.Round(table, req.Size); ok {
		size = e.String()
		if adjusted {
			res.Adjusted = map[string]string{"size": size}
		}
	}
	perCall := maxPerCall
	if strings.HasPrefix(model, "dall-e-3") {
		perCall = 1
	}
	base := request{Model: model, Prompt: req.Prompt, Size: size, Quality: req.Quality}
	if strings.HasPrefix(model, "dall-e") {
		base.ResponseFormat = "b64_json" // gpt-image models always return b64_json and reject the field
	}
	imgs, err := imageutil.Sequential(ctx, a.log, t.Provider.ID, imageutil.Batches(req.N, perCall), func(ctx context.Context, n int) ([]tool.Image, error) {
		body := base
		body.N = n
		return a.call(ctx, t, key, body)
	})
	if err != nil {
		return nil, err
	}
	res.Images = imgs
	return res, nil
}

func (a *Adapter) call(ctx context.Context, t chat.Target, key secrets.Secret, body request) ([]tool.Image, error) {
	b, err := json.Marshal(body)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid image request"}
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(t.Provider.BaseURL, "/")+"/v1/images/generations", bytes.NewReader(b))
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid provider base_url"}
	}
	hr.Header.Set("Content-Type", "application/json")
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("Authorization", "Bearer "+key.Value)
	}
	var out response
	if err := tool.DoJSON(ctx, a.client, hr, key, &out, classify); err != nil {
		return nil, err
	}
	var imgs []tool.Image
	for _, raw := range out.Data {
		var it item
		if len(raw) == 0 || raw[0] != '{' || json.Unmarshal(raw, &it) != nil {
			continue
		}
		img, err := imageutil.DecodeB64(it.B64)
		if errors.Is(err, tool.ErrTooLarge) {
			return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: tool.ErrTooLarge.Error()}
		}
		if err != nil {
			continue
		}
		imgs = append(imgs, img)
	}
	if len(imgs) == 0 {
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid upstream response"}
	}
	return imgs, nil
}
