// SPDX-License-Identifier: Apache-2.0

package fake

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"

	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	"github.com/pjqwgumh-maker/frapto/relay/internal/secrets"
)

// ImageAdapter is the scripted fake image adapter.
type ImageAdapter struct{ c *counter }

// NewImage returns a fake image adapter.
func NewImage() *ImageAdapter { return &ImageAdapter{c: newCounter()} }

// Calls returns how many generations the provider with the given ID received.
func (a *ImageAdapter) Calls(providerID string) int { return a.c.count(providerID) }

var palette = [8]color.RGBA{
	{255, 0, 0, 255}, {0, 255, 0, 255}, {0, 0, 255, 255}, {255, 255, 0, 255},
	{255, 0, 255, 255}, {0, 255, 255, 255}, {255, 255, 255, 255}, {0, 0, 0, 255},
}

// Generate returns N 1x1 PNGs (one request is at least one image).
func (a *ImageAdapter) Generate(ctx context.Context, t chat.Target, _ secrets.Secret, req tool.ImageRequest) (*tool.ImageResponse, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := run(ctx, a.c.next(t.Provider.ID, script(t.Provider), "ok")); err != nil {
		return nil, err
	}
	n := req.N
	if n < 1 {
		n = 1
	}
	resp := &tool.ImageResponse{}
	for i := 0; i < n; i++ {
		img := image.NewRGBA(image.Rect(0, 0, 1, 1))
		img.Set(0, 0, palette[i%len(palette)])
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			return nil, err
		}
		resp.Images = append(resp.Images, tool.Image{Data: buf.Bytes(), MIME: "image/png"})
	}
	return resp, nil
}
