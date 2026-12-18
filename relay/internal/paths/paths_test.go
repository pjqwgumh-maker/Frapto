// SPDX-License-Identifier: Apache-2.0

package paths

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func envOf(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestResolveFor(t *testing.T) {
	tests := []struct {
		name              string
		goos              string
		env               map[string]string
		home              string
		config, data, run string
	}{
		{"linux default", "linux", nil, "/h", "/h/.config/frapto", "/h/.local/share/frapto", "/h/.local/share/frapto/run"},
		{"linux runtime dir", "linux", map[string]string{"XDG_RUNTIME_DIR": "/run/user/1"}, "/h", "/h/.config/frapto", "/h/.local/share/frapto", "/run/user/1/frapto"},
		{"linux xdg", "linux", map[string]string{"XDG_CONFIG_HOME": "/c", "XDG_DATA_HOME": "/d"}, "/h", "/c/frapto", "/d/frapto", "/d/frapto/run"},
		{"darwin", "darwin", map[string]string{"XDG_CONFIG_HOME": "/c"}, "/h", "/h/Library/Application Support/Frapto", "/h/Library/Application Support/Frapto", "/h/Library/Application Support/Frapto/run"},
		{"windows", "windows", map[string]string{"APPDATA": `C:\A`, "LOCALAPPDATA": `C:\L`}, `C:\U`, `C:\A\Frapto`, `C:\L\Frapto`, `C:\L\Frapto\run`},
		{"frapto home linux", "linux", map[string]string{"FRAPTO_HOME": "/x"}, "/h", "/x/config", "/x/data", "/x/run"},
		{"frapto home darwin", "darwin", map[string]string{"FRAPTO_HOME": "/x"}, "/h", "/x/config", "/x/data", "/x/run"},
		{"frapto home windows", "windows", map[string]string{"FRAPTO_HOME": `C:\x`}, `C:\U`, `C:\x\config`, `C:\x\data`, `C:\x\run`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			d := ResolveFor(tt.goos, envOf(tt.env), tt.home)
			assert.Equal(t, tt.config, d.Config)
			assert.Equal(t, tt.data, d.Data)
			assert.Equal(t, tt.run, d.Run)
		})
	}
}

func TestFiles(t *testing.T) {
	d := ResolveFor("linux", envOf(nil), "/h")
	assert.Equal(t, "/h/.config/frapto/config.toml", d.ConfigFile())
	assert.Equal(t, "/h/.config/frapto/secrets.toml", d.SecretsFile())
	assert.Equal(t, "/h/.local/share/frapto/run/relay.json", d.DiscoveryFile())
	assert.Equal(t, "/h/.local/share/frapto/run/relay.lock", d.LockFile())
	w := ResolveFor("windows", envOf(map[string]string{"APPDATA": `C:\A`, "LOCALAPPDATA": `C:\L`}), `C:\U`)
	assert.Equal(t, `C:\A\Frapto\config.toml`, w.ConfigFile())
	assert.Equal(t, `C:\L\Frapto\run\relay.lock`, w.LockFile())
}

func TestEnsure(t *testing.T) {
	d := ResolveFor("linux", envOf(map[string]string{"FRAPTO_HOME": t.TempDir()}), "/h")
	assert.NoError(t, d.Ensure())
	assert.NoError(t, d.Ensure())
}
