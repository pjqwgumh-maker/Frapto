// SPDX-License-Identifier: Apache-2.0

// Package stability implements the Stability AI image adapter
// (POST /v2beta/stable-image/generate/<sd3|core|ultra>).
package stability

import (
	"bytes"
	"context"
	"log/slog"
	"mime/multipart"
	"net/http"
	"strings"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/image/internal/imageutil"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ProviderType is the config type name of this adapter.
const ProviderType = "stability"

// defaultModel is used when the target names no model.
const defaultModel = "sd3.5-large"

// generatePath is the endpoint prefix; the model picks the suffix.
const generatePath = "/v2beta/stable-image/generate/"

// aspects are the aspect ratios the API accepts, with the approximate pixel
// size produced for each (about one megapixel). Unverified against the live
// API: see the manual acceptance checklist.
var aspects = []imageutil.Entry{
	{W: 1536, H: 640, Label: "21:9"},
	{W: 1344, H: 768, Label: "16:9"},
	{W: 1216, H: 832, Label: "3:2"},
	{W: 1152, H: 896, Label: "5:4"},
	{W: 1024, H: 1024, Label: "1:1"},
	{W: 896, H: 1152, Label: "4:5"},
	{W: 832, H: 1216, Label: "2:3"},
	{W: 768, H: 1344, Label: "9:16"},
	{W: 640, H: 1536, Label: "9:21"},
}

// Adapter is the Stability adapter.
type Adapter struct {
	client *http.Client
	log    *slog.Logger
}

// New returns an adapter whose dial timeout is p.ConnectTimeout.
func New(p config.Policy) *Adapter {
	return &Adapter{client: imageutil.NewClient(p), log: slog.Default()}
}

var moderationKeys = map[string]bool{"name": true}

func classify(r *http.Response, body []byte) *chat.UpstreamError {
	return imageutil.Classify(r.StatusCode, body, func(b []byte) bool {
		return imageutil.FieldEquals(b, moderationKeys, "content_moderation")
	})
}

// endpoint maps a model to its URL suffix and the "model" form field (empty
// when the endpoint implies the model).
func endpoint(model string) (suffix, field string, ok bool) {
	switch model {
	case "core", "stable-image-core":
		return "core", "", true
	case "ultra", "stable-image-ultra":
		return "ultra", "", true
	}
	if strings.HasPrefix(model, "sd3") && imageutil.ValidModel(model) {
		return "sd3", model, true
	}
	return "", "", false
}

// Generate implements tool.ImageAdapter. The API returns one image per call,
// so N images are N sequential calls under the one request context
// (image_wait): a large N can hit that deadline after earlier calls were
// billed; their images are discarded and a warning is logged. The size is rounded to the nearest
// supported aspect ratio (reported as its pixel size in Adjusted["size"]).
func (a *Adapter) Generate(ctx context.Context, t chat.Target, key secrets.Secret, req tool.ImageRequest) (*tool.ImageResponse, error) {
	model := t.Model
	if model == "" {
		model = defaultModel
	}
	suffix, field, ok := endpoint(model)
	if !ok {
		return nil, &chat.UpstreamError{Class: chat.ClassBadRequest, NotSent: true, Message: "unsupported image model"}
	}
	res := &tool.ImageResponse{}
	aspect := ""
	if e, adjusted, ok := imageutil.Round(aspects, req.Size); ok {
		aspect = e.Label
		if adjusted {
			res.Adjusted = map[string]string{"size": e.String()}
		}
	}
	imgs, err := imageutil.Sequential(ctx, a.log, t.Provider.ID, imageutil.Batches(req.N, 1), func(ctx context.Context, _ int) ([]tool.Image, error) {
		img, err := a.one(ctx, t, key, suffix, field, aspect, req.Prompt)
		if err != nil {
			return nil, err
		}
		return []tool.Image{img}, nil
	})
	if err != nil {
		return nil, err
	}
	res.Images = imgs
	return res, nil
}

func (a *Adapter) one(ctx context.Context, t chat.Target, key secrets.Secret, suffix, field, aspect, prompt string) (tool.Image, error) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fields := [][2]string{{"prompt", prompt}, {"output_format", "png"}}
	if aspect != "" {
		fields = append(fields, [2]string{"aspect_ratio", aspect})
	}
	if field != "" {
		fields = append(fields, [2]string{"model", field})
	}
	for _, f := range fields {
		if err := mw.WriteField(f[0], f[1]); err != nil {
			return tool.Image{}, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid image request"}
		}
	}
	if err := mw.Close(); err != nil {
		return tool.Image{}, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid image request"}
	}
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(t.Provider.BaseURL, "/")+generatePath+suffix, &buf)
	if err != nil {
		return tool.Image{}, &chat.UpstreamError{Class: chat.ClassBadRequest, Message: "invalid provider base_url"}
	}
	for k, v := range t.Provider.Headers {
		hr.Header.Set(k, v)
	}
	hr.Header.Set("Content-Type", mw.FormDataContentType())
	hr.Header.Set("Accept", "image/*")
	if key.Value != "" {
		hr.Header.Set("Authorization", "Bearer "+key.Value)
	}
	body, hdr, err := tool.DoBytes(ctx, a.client, hr, key, tool.MaxImageBytes, classify)
	if err != nil {
		return tool.Image{}, err
	}
	if strings.EqualFold(strings.TrimSpace(hdr.Get("Finish-Reason")), "CONTENT_FILTERED") {
		return tool.Image{}, &chat.UpstreamError{Class: chat.ClassContentFilter, Message: "image provider filtered the result (content policy)"}
	}
	img, err := imageutil.MakeImage(body)
	if err != nil {
		return tool.Image{}, &chat.UpstreamError{Class: chat.ClassServer, Message: "invalid upstream response"}
	}
	return img, nil
}
