// SPDX-License-Identifier: Apache-2.0

// Package builtin wires the relay's own chat adapters into a registry.
package builtin

import (
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/anthropic"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/gemini"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/chat/openaicompat"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool"
	toolfake "github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/fake"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/image/bfl"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/image/imagen"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/image/openai"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/image/stability"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/search/brave"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/search/serper"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/search/tavily"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/video/luma"
	"github.com/pjqwgumh-maker/frapto/relay/internal/adapters/tool/video/veo"
	"github.com/pjqwgumh-maker/frapto/relay/internal/config"
)

// NewRegistry returns a registry holding every builtin adapter.
func NewRegistry(p config.Policy) *chat.Registry {
	r := chat.NewRegistry()
	r.Register(openaicompat.ProviderType, openaicompat.New(p))
	r.Register(anthropic.ProviderType, anthropic.New(p))
	r.Register(gemini.ProviderType, gemini.New(p))
	r.Register(fake.ProviderType, fake.New(p))
	return r
}

// NewToolRegistry returns a registry holding every builtin search, image and
// video adapter. The policy supplies the connect timeout.
func NewToolRegistry(p config.Policy) *tool.Registry {
	r := tool.NewRegistry()
	r.RegisterSearch(toolfake.ProviderType, toolfake.NewSearch())
	r.RegisterSearch(tavily.ProviderType, tavily.New(p))
	r.RegisterSearch(brave.ProviderType, brave.New(p))
	r.RegisterSearch(serper.ProviderType, serper.New(p))
	r.RegisterImage(toolfake.ProviderType, toolfake.NewImage())
	r.RegisterImage(openai.ProviderType, openai.New(p))
	r.RegisterImage(bfl.ProviderType, bfl.New(p))
	r.RegisterImage(stability.ProviderType, stability.New(p))
	r.RegisterImage(imagen.ProviderType, imagen.New(p))
	r.RegisterVideo(toolfake.ProviderType, toolfake.NewVideo())
	r.RegisterVideo(luma.ProviderType, luma.New(p))
	r.RegisterVideo(veo.ProviderType, veo.New(p))
	return r
}
