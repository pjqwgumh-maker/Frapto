// SPDX-License-Identifier: Apache-2.0

// Package imagen implements the Google Imagen adapter
// (POST /v1beta/models/<model>:predict on the Generative Language API).
package imagen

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
const ProviderType = "imagen"

// defaultModel is used when the target names no model.
const defaultModel = "imagen-4.0-generate-001"

// maxSampleCount is the most images Imagen returns for one request.
const maxSampleCount = 4

// aspects are the aspect ratios Imagen accepts, with the pixel size it
// produces for each. Unverified against the live API: see the manual
// acceptance checklist.
var aspects = []imageutil.Entry{
	{W: 1024, H: 1024, Label: "1:1"},
	{W: 896, H: 1280, Label: "3:4"},
	{W: 1280, H: 896, Label: "4:3"},
	{W: 768, H: 1408, Label: "9:16"},
	{W: 1408, H: 768, Label: "16:9"},
}

// Adapter is the Imagen adapter.
type Adapter struct {
	client *http.Client
	log    *slog.Logger
}

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter {
	return &Adapter{client: imageutil.NewClient(p), log: slog.Default()}
}

type request struct {
	Instances  []instance `json:"instances"`
	Parameters parameters `json:"parameters"`
}

type instance struct {
	Prompt string `json:"prompt"`
}

type parameters struct {
	SampleCount int    `json:"sampleCount"`
	AspectRatio string `json:"aspectRatio,omitempty"`
}

type response struct {
	Predictions []json.RawMessage `json:"predictions"`
}

type prediction struct {
	B64      json.RawMessage `json:"bytesBase64Encoded"`
	Filtered json.RawMessage `json:"raiFilteredReason"`
}

// reasonKeys holds the structured field that carries Google's error reason
// (error.details[].reason).
var reasonKeys = map[string]bool{"reason": true}

func classify(r *http.Response, body []byte) *chat.UpstreamError {
	if r.StatusCode == http.StatusBadRequest && imageutil.FieldEquals(body, reasonKeys, "API_KEY_INVALID") {
		// Google reports a bad key as 400, not 401.
		return &chat.UpstreamError{Class: chat.ClassAuth, Status: r.StatusCode, Message: "image provider rejected the credentials"}
	}
	// Prompt blocks arrive as a 200 without images (handled in call); the
	// 4xx messages are free text and are not used to decide anything.
	return imageutil.Classify(r.StatusCode, body, nil)
}

// Generate implements tool.ImageAdapter. The size is rounded to the nearest
// supported aspect ratio (reported as its pixel size in Adjusted["size"]);
// more than four images are split into sequential calls. A response without
// any image is a content-policy block.
func (a *Adapter) Generate(ctx context.Context, t chat.Target, key secrets.Secret, req tool.ImageRequest) (*tool.ImageResponse, error) {
	model := t.Model
	if model == "" {
		model = defaultModel
	}
	if !imageutil.ValidModel(model) {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, NotSent: true, Message: "invalid image model name"}
	}
	res := &tool.ImageResponse{}
	var aspect string
	if e, adjusted, ok := imageutil.Round(aspects, req.Size); ok {
		aspect = e.Label
		if adjusted {
			res.Adjusted = map[string]string{"size": e.String()}
		}
	}
	imgs, err := imageutil.Sequential(ctx, a.log, t.Provider.ID, imageutil.Batches(req.N, maxSampleCount), func(ctx context.Context, n int) ([]tool.Image, error) {
		return a.call(ctx, t, key, model, request{
			Instances:  []instance{{Prompt: req.Prompt}},
			Parameters: parameters{SampleCount: n, AspectRatio: aspect},
		})
	})
	if err != nil {
		return nil, err
	}
	res.Images = imgs
	return res, nil
}

func (a *Adapter) call(ctx context.Context, t chat.Target, key secrets.Secret, model string, body request) ([]tool.Image, error) {
	b, err := json.Marshal(body)
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid image request"}
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(t.Provider.BaseURL, "/")+"/v1beta/models/"+model+":predict", bytes.NewReader(b))
	if err != nil {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid provider base_url"}
	}
	hr.Header.Set("Content-Type", "application/json")
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	if key.Value != "" {
		hr.Header.Set("x-goog-api-key", key.Value)
	}
	var out response
	if err := tool.DoJSON(ctx, a.client, hr, key, &out, classify); err != nil {
		return nil, err
	}
	var imgs []tool.Image
	filtered := false
	for _, raw := range out.Predictions {
		var p prediction
		if len(raw) == 0 || raw[0] != '{' || json.Unmarshal(raw, &p) != nil {
			continue
		}
		if len(p.Filtered) > 0 && string(p.Filtered) != "null" {
			filtered = true
		}
		if len(p.B64) == 0 {
			continue
		}
		img, err := imageutil.DecodeB64(p.B64)
		if errors.Is(err, tool.ErrTooLarge) {
			return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: tool.ErrTooLarge.Error()}
		}
		if err != nil {
			continue
		}
		imgs = append(imgs, img)
	}
	if len(imgs) == 0 {
		// A block returns no image: an empty list, or entries that only say
		// why they were filtered. Anything else is a malformed response.
		if len(out.Predictions) == 0 || filtered || onlyMissingBytes(out.Predictions) {
			return nil, &chat.UpstreamError{Class: chat.ClassContentFilter, Message: "image provider returned no image (content policy)"}
		}
		return nil, &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid upstream response"}
	}
	return imgs, nil
}

// onlyMissingBytes reports whether every prediction is an object without a
// bytesBase64Encoded field (the shape of a filtered entry).
func onlyMissingBytes(raws []json.RawMessage) bool {
	for _, raw := range raws {
		var m map[string]json.RawMessage
		if json.Unmarshal(raw, &m) != nil {
			return false
		}
		if _, has := m["bytesBase64Encoded"]; has {
			return false
		}
	}
	return true
}
